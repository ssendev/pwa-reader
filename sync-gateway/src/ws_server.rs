use std::collections::HashMap;
use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

use anyhow::{Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures_util::{SinkExt, StreamExt};
use iroh::{EndpointId, Signature};
use rand::RngCore;
use serde_json::json;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, Notify, mpsc, oneshot};
use tokio_tungstenite::accept_hdr_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tracing::{debug, info, warn};

use crate::gateway::Gateway;
use crate::wire::{MAX_BLOB_BYTES, MAX_HEADER_BYTES};

pub const FRAME_GW_HELLO: u8 = 0;
pub const FRAME_RPC_REQ: u8 = 1;
pub const FRAME_RPC_RESP: u8 = 2;
pub const FRAME_RPC_RESP_START: u8 = 3;
pub const FRAME_RPC_RESP_CHUNK: u8 = 4;
pub const FRAME_RPC_RESP_END: u8 = 5;
pub const FRAME_GW_AUTH: u8 = 6;
pub const FRAME_GW_AUTH_OK: u8 = 7;

const WS_CHUNK_SIZE: usize = 256 * 1024;
const MAX_UNPAIRED_WS_CONNS: usize = 4;
const UNPAIRED_WS_TTL_SECS: u64 = 30;
const UNPAIRED_WS_PAIRING_TTL_SECS: u64 = 5 * 60;
static NEXT_CONN_ID: AtomicU64 = AtomicU64::new(1);
static UNPAIRED_WS_COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

struct UnpairedSlotGuard;
impl Drop for UnpairedSlotGuard {
    fn drop(&mut self) {
        UNPAIRED_WS_COUNT.fetch_sub(1, Ordering::Relaxed);
    }
}

struct PendingRpc {
    tx: oneshot::Sender<Result<(String, Vec<u8>)>>,
    max_resp_bytes: usize,
    chunked_header: Option<String>,
    chunked_body: Vec<u8>,
}

pub struct WsPeerConn {
    pub conn_id: u64,
    tx: mpsc::Sender<Vec<u8>>,
    close_notify: Arc<Notify>,
    next_req_id: AtomicU32,
    pending: Mutex<HashMap<u32, PendingRpc>>,
}

impl WsPeerConn {
    fn new(tx: mpsc::Sender<Vec<u8>>) -> Self {
        Self {
            conn_id: NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed),
            tx,
            close_notify: Arc::new(Notify::new()),
            next_req_id: AtomicU32::new(1),
            pending: Mutex::new(HashMap::new()),
        }
    }

    pub fn close(&self) {
        self.close_notify.notify_waiters();
    }

    pub fn is_closed(&self) -> bool {
        self.tx.is_closed()
    }

    pub async fn send_rpc(
        &self,
        header_json: &str,
        body: &[u8],
        max_resp_bytes: usize,
    ) -> Result<(String, Vec<u8>)> {
        let req_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let frame = encode_single_frame(FRAME_RPC_REQ, req_id, header_json, body)?;

        let (resp_tx, resp_rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().await;
            pending.insert(
                req_id,
                PendingRpc {
                    tx: resp_tx,
                    max_resp_bytes,
                    chunked_header: None,
                    chunked_body: Vec::new(),
                },
            );
        }

        if self.tx.send(frame).await.is_err() {
            self.pending.lock().await.remove(&req_id);
            bail!("WebSocket peer disconnected");
        }

        match tokio::time::timeout(std::time::Duration::from_secs(120), resp_rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => bail!("WebSocket RPC channel closed"),
            Err(_) => {
                self.pending.lock().await.remove(&req_id);
                bail!("WebSocket RPC timed out");
            }
        }
    }

    async fn fail_all_pending(&self, reason: &str) {
        let mut pending = self.pending.lock().await;
        for (_, p) in pending.drain() {
            let _ = p.tx.send(Err(anyhow!("{reason}")));
        }
    }
}

pub fn encode_single_frame(kind: u8, req_id: u32, header_json: &str, body: &[u8]) -> Result<Vec<u8>> {
    let header_bytes = header_json.as_bytes();
    let header_len = u32::try_from(header_bytes.len())
        .map_err(|_| anyhow!("header too large"))?;
    let mut out = Vec::with_capacity(1 + 4 + 4 + header_bytes.len() + body.len());
    out.push(kind);
    out.extend_from_slice(&req_id.to_be_bytes());
    out.extend_from_slice(&header_len.to_be_bytes());
    out.extend_from_slice(header_bytes);
    out.extend_from_slice(body);
    Ok(out)
}

pub async fn write_ws_reply(
    tx: &mpsc::Sender<Vec<u8>>,
    req_id: u32,
    header_json: &str,
    body: &[u8],
) -> Result<()> {
    if body.len() <= WS_CHUNK_SIZE {
        let frame = encode_single_frame(FRAME_RPC_RESP, req_id, header_json, body)?;
        tx.send(frame)
            .await
            .map_err(|_| anyhow!("WebSocket send channel closed"))?;
        return Ok(());
    }

    let header_bytes = header_json.as_bytes();
    let header_len = u32::try_from(header_bytes.len())
        .map_err(|_| anyhow!("header too large"))?;
    let total_len = u64::try_from(body.len())
        .map_err(|_| anyhow!("body too large"))?;

    let mut start_frame = Vec::with_capacity(1 + 4 + 8 + 4 + header_bytes.len());
    start_frame.push(FRAME_RPC_RESP_START);
    start_frame.extend_from_slice(&req_id.to_be_bytes());
    start_frame.extend_from_slice(&total_len.to_be_bytes());
    start_frame.extend_from_slice(&header_len.to_be_bytes());
    start_frame.extend_from_slice(header_bytes);
    tx.send(start_frame)
        .await
        .map_err(|_| anyhow!("WebSocket send channel closed"))?;

    let mut offset = 0;
    while offset < body.len() {
        let end = (offset + WS_CHUNK_SIZE).min(body.len());
        let mut chunk_frame = Vec::with_capacity(1 + 4 + (end - offset));
        chunk_frame.push(FRAME_RPC_RESP_CHUNK);
        chunk_frame.extend_from_slice(&req_id.to_be_bytes());
        chunk_frame.extend_from_slice(&body[offset..end]);
        tx.send(chunk_frame)
            .await
            .map_err(|_| anyhow!("WebSocket send channel closed"))?;
        offset = end;
    }

    let mut end_frame = Vec::with_capacity(5);
    end_frame.push(FRAME_RPC_RESP_END);
    end_frame.extend_from_slice(&req_id.to_be_bytes());
    tx.send(end_frame)
        .await
        .map_err(|_| anyhow!("WebSocket send channel closed"))?;
    Ok(())
}

pub async fn start_ws_server(gw: Arc<Gateway>, bind_addr: &str) -> Result<()> {
    let listener = TcpListener::bind(bind_addr).await?;
    let local_addr = listener.local_addr()?;
    info!("  WebSocket:   ws://{local_addr}/ws");

    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, peer_addr)) => {
                    let gw = Arc::clone(&gw);
                    tokio::spawn(async move {
                        if let Err(e) = handle_ws_connection(gw, stream).await {
                            debug!("WS connection from {peer_addr} ended: {e}");
                        }
                    });
                }
                Err(e) => {
                    warn!("WS accept error: {e}");
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        }
    });

    Ok(())
}

fn extract_device_id(query: Option<&str>) -> Option<String> {
    let q = query?;
    for pair in q.split('&') {
        let (k, v) = pair.split_once('=')?;
        if k == "deviceId" && !v.is_empty() && v.len() <= 128 {
            return Some(v.to_string());
        }
    }
    None
}

async fn handle_ws_connection(gw: Arc<Gateway>, stream: TcpStream) -> Result<()> {
    let mut device_id_opt: Option<String> = None;

    let ws_stream = accept_hdr_async(stream, |req: &Request, resp: Response| {
        if let Some(id) = extract_device_id(req.uri().query()) {
            device_id_opt = Some(id);
            Ok(resp)
        } else {
            let mut err = ErrorResponse::new(Some("Missing deviceId query parameter".into()));
            *err.status_mut() = StatusCode::BAD_REQUEST;
            Err(err)
        }
    })
    .await?;

    let device_id = device_id_opt.ok_or_else(|| anyhow!("Missing deviceId"))?;
    let peer_pubkey = EndpointId::from_str(&device_id)
        .map_err(|_| anyhow!("Invalid Ed25519 deviceId"))?;

    let (mut ws_sink, mut ws_recv) = ws_stream.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(64);

    // Generate 32-byte random challenge and send GW_HELLO
    let mut challenge = [0u8; 32];
    rand::rng().fill_bytes(&mut challenge);
    let hello_json = json!({
        "endpointId": gw.endpoint_id(),
        "name": gw.device_name().await,
        "challenge": BASE64.encode(challenge),
    })
    .to_string();
    let mut hello_frame = Vec::with_capacity(1 + hello_json.len());
    hello_frame.push(FRAME_GW_HELLO);
    hello_frame.extend_from_slice(hello_json.as_bytes());
    ws_sink.send(Message::Binary(hello_frame.into())).await?;

    // Wait for Ed25519 signature over the challenge before registering peer
    let auth_msg = tokio::time::timeout(std::time::Duration::from_secs(10), ws_recv.next())
        .await
        .map_err(|_| anyhow!("WS auth timed out"))?
        .ok_or_else(|| anyhow!("WS closed before auth"))??;
    let auth_data = match auth_msg {
        Message::Binary(b) => b,
        _ => bail!("Expected binary auth frame"),
    };
    if auth_data.len() != 65 || auth_data[0] != FRAME_GW_AUTH {
        bail!("Invalid WS auth frame");
    }
    let sig_bytes: [u8; 64] = auth_data[1..65].try_into().unwrap();
    let sig = Signature::from_bytes(&sig_bytes);
    peer_pubkey
        .verify(&challenge, &sig)
        .map_err(|_| anyhow!("Ed25519 signature verification failed"))?;

    // Enforce cap on concurrent unpaired WebSocket connections to prevent connection floods
    let is_paired = gw.is_active_peer(&device_id).await;
    let _unpaired_guard = if !is_paired {
        let prev = UNPAIRED_WS_COUNT.fetch_add(1, Ordering::Relaxed);
        if prev >= MAX_UNPAIRED_WS_CONNS {
            UNPAIRED_WS_COUNT.fetch_sub(1, Ordering::Relaxed);
            bail!("Too many unpaired WebSocket connections");
        }
        Some(UnpairedSlotGuard)
    } else {
        None
    };

    // Auth succeeded
    ws_sink
        .send(Message::Binary(vec![FRAME_GW_AUTH_OK].into()))
        .await?;

    let conn = Arc::new(WsPeerConn::new(out_tx.clone()));
    gw.register_ws_peer(&device_id, Arc::clone(&conn)).await;
    debug!("WS peer authenticated: {device_id}");

    // Writer task
    let writer_handle = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if ws_sink.send(Message::Binary(frame.into())).await.is_err() {
                break;
            }
        }
        let _ = ws_sink.close().await;
    });

    // If unpaired, auto-close after UNPAIRED_WS_TTL_SECS unless paired by then
    let mut unpaired_deadline = if !is_paired {
        Some(Box::pin(tokio::time::sleep(std::time::Duration::from_secs(
            UNPAIRED_WS_TTL_SECS,
        ))))
    } else {
        None
    };

    // Reader loop
    let close_notify = Arc::clone(&conn.close_notify);
    loop {
        let msg_res = if let Some(ref mut deadline) = unpaired_deadline {
            tokio::select! {
                _ = close_notify.notified() => break,
                _ = deadline.as_mut() => {
                    if !gw.is_active_peer(&device_id).await {
                        debug!("Closing idle unpaired WS peer: {device_id}");
                        break;
                    }
                    unpaired_deadline = None;
                    continue;
                }
                next_msg = ws_recv.next() => match next_msg {
                    Some(m) => m,
                    None => break,
                }
            }
        } else {
            tokio::select! {
                _ = close_notify.notified() => break,
                next_msg = ws_recv.next() => match next_msg {
                    Some(m) => m,
                    None => break,
                }
            }
        };
        let msg = match msg_res {
            Ok(m) => m,
            Err(_) => break,
        };
        let data = match msg {
            Message::Binary(b) => b,
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) | Message::Text(_) | Message::Frame(_) => continue,
        };
        if data.len() < 5 {
            continue;
        }
        let kind = data[0];
        let req_id = u32::from_be_bytes([data[1], data[2], data[3], data[4]]);

        match kind {
            FRAME_RPC_REQ => {
                if data.len() < 9 {
                    continue;
                }
                let header_len = u32::from_be_bytes([data[5], data[6], data[7], data[8]]) as usize;
                if header_len > MAX_HEADER_BYTES || data.len() < 9 + header_len {
                    continue;
                }
                let header_json = match std::str::from_utf8(&data[9..9 + header_len]) {
                    Ok(s) => s.to_string(),
                    Err(_) => continue,
                };
                if unpaired_deadline.is_some() && header_json.contains("\"PAIR_REQUEST\"") {
                    unpaired_deadline = Some(Box::pin(tokio::time::sleep(
                        std::time::Duration::from_secs(UNPAIRED_WS_PAIRING_TTL_SECS),
                    )));
                }
                let body = data[9 + header_len..].to_vec();
                let gw_clone = Arc::clone(&gw);
                let peer_id = device_id.clone();
                let tx_clone = out_tx.clone();
                tokio::spawn(async move {
                    gw_clone
                        .handle_incoming_ws_rpc(&peer_id, &header_json, &body, req_id, tx_clone)
                        .await;
                });
            }
            FRAME_RPC_RESP => {
                if data.len() < 9 {
                    continue;
                }
                let header_len = u32::from_be_bytes([data[5], data[6], data[7], data[8]]) as usize;
                if header_len > MAX_HEADER_BYTES || data.len() < 9 + header_len {
                    continue;
                }
                let header_json = match std::str::from_utf8(&data[9..9 + header_len]) {
                    Ok(s) => s.to_string(),
                    Err(_) => continue,
                };
                if unpaired_deadline.is_some() && header_json.contains("\"PAIR_REQUEST\"") {
                    unpaired_deadline = Some(Box::pin(tokio::time::sleep(
                        std::time::Duration::from_secs(UNPAIRED_WS_PAIRING_TTL_SECS),
                    )));
                }
                let body = data[9 + header_len..].to_vec();
                if let Some(p) = conn.pending.lock().await.remove(&req_id) {
                    if body.len() > p.max_resp_bytes {
                        let _ = p.tx.send(Err(anyhow!("WS response body too large")));
                    } else {
                        let _ = p.tx.send(Ok((header_json, body)));
                    }
                }
            }
            FRAME_RPC_RESP_START => {
                if data.len() < 17 {
                    continue;
                }
                let total_len = u64::from_be_bytes([
                    data[5], data[6], data[7], data[8], data[9], data[10], data[11], data[12],
                ]) as usize;
                let header_len =
                    u32::from_be_bytes([data[13], data[14], data[15], data[16]]) as usize;
                if header_len > MAX_HEADER_BYTES
                    || total_len > MAX_BLOB_BYTES
                    || data.len() < 17 + header_len
                {
                    continue;
                }
                let header_json = match std::str::from_utf8(&data[17..17 + header_len]) {
                    Ok(s) => s.to_string(),
                    Err(_) => continue,
                };
                let mut pending = conn.pending.lock().await;
                if let Some(p) = pending.get_mut(&req_id) {
                    if total_len > p.max_resp_bytes {
                        if let Some(p) = pending.remove(&req_id) {
                            let _ = p.tx.send(Err(anyhow!("WS response body too large")));
                        }
                    } else {
                        p.chunked_header = Some(header_json);
                        p.chunked_body = Vec::with_capacity(total_len.min(1024 * 1024));
                    }
                }
            }
            FRAME_RPC_RESP_CHUNK => {
                let chunk = &data[5..];
                let mut pending = conn.pending.lock().await;
                let overflow = if let Some(p) = pending.get_mut(&req_id) {
                    if p.chunked_body.len() + chunk.len() > p.max_resp_bytes {
                        true
                    } else {
                        p.chunked_body.extend_from_slice(chunk);
                        false
                    }
                } else {
                    false
                };
                if overflow {
                    if let Some(p) = pending.remove(&req_id) {
                        let _ = p.tx.send(Err(anyhow!("WS response body exceeded limit")));
                    }
                }
            }
            FRAME_RPC_RESP_END => {
                if let Some(p) = conn.pending.lock().await.remove(&req_id) {
                    if let Some(hdr) = p.chunked_header {
                        let _ = p.tx.send(Ok((hdr, p.chunked_body)));
                    } else {
                        let _ = p.tx.send(Err(anyhow!("Missing WS response start frame")));
                    }
                }
            }
            _ => {}
        }
    }

    writer_handle.abort();
    conn.fail_all_pending("WebSocket disconnected").await;
    gw.unregister_ws_peer(&device_id, conn.conn_id).await;
    debug!("WS peer disconnected: {device_id}");
    Ok(())
}
