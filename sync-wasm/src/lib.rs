use std::{
    cell::RefCell,
    collections::HashMap,
    rc::Rc,
    str::FromStr,
};

use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMap, RelayMode, RelayUrl, SecretKey,
    endpoint::{Connection, RecvStream, SendStream, presets},
};
use js_sys::{Function, Object, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::spawn_local;

const ALPN: &[u8] = b"/ebookreader/sync/1";
const MAX_HEADER_BYTES: usize = 2 * 1024 * 1024; // 2 MiB JSON header cap
const MAX_RPC_BODY_BYTES: usize = 32 * 1024 * 1024; // 32 MiB RPC body cap
const MAX_BLOB_BYTES: usize = 512 * 1024 * 1024; // 512 MiB book file cap
const CHUNK_SIZE: usize = 64 * 1024;

fn js_err(msg: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&msg.to_string())
}

async fn write_frame(
    send: &mut SendStream,
    header_json: &str,
    body: &[u8],
    on_progress: Option<&Function>,
) -> Result<(), String> {
    let header_bytes = header_json.as_bytes();
    let header_len = u32::try_from(header_bytes.len())
        .map_err(|_| "header too large".to_string())?;
    let body_len = u64::try_from(body.len())
        .map_err(|_| "body too large".to_string())?;

    send.write_all(&header_len.to_be_bytes())
        .await
        .map_err(|e| format!("write header len failed: {e}"))?;
    send.write_all(header_bytes)
        .await
        .map_err(|e| format!("write header failed: {e}"))?;
    send.write_all(&body_len.to_be_bytes())
        .await
        .map_err(|e| format!("write body len failed: {e}"))?;

    let mut offset = 0;
    let mut last_reported = 0usize;
    while offset < body.len() {
        let end = (offset + CHUNK_SIZE).min(body.len());
        send.write_all(&body[offset..end])
            .await
            .map_err(|e| format!("write body chunk failed: {e}"))?;
        offset = end;
        if let Some(cb) = on_progress {
            if offset == body.len() || offset - last_reported >= 64 * 1024 {
                last_reported = offset;
                let _ = cb.call2(
                    &JsValue::NULL,
                    &JsValue::from_f64(offset as f64),
                    &JsValue::from_f64(body.len() as f64),
                );
            }
        }
    }

    send.finish()
        .map_err(|e| format!("finish stream failed: {e}"))?;
    Ok(())
}

async fn read_header_and_len(recv: &mut RecvStream) -> Result<(String, usize), String> {
    let mut header_len_buf = [0u8; 4];
    recv.read_exact(&mut header_len_buf)
        .await
        .map_err(|e| format!("read header len failed: {e}"))?;
    let header_len = u32::from_be_bytes(header_len_buf) as usize;
    if header_len > MAX_HEADER_BYTES {
        return Err(format!("header too large: {header_len}"));
    }

    let mut header_bytes = vec![0u8; header_len];
    if header_len > 0 {
        recv.read_exact(&mut header_bytes)
            .await
            .map_err(|e| format!("read header failed: {e}"))?;
    }
    let header_json = String::from_utf8(header_bytes)
        .map_err(|e| format!("invalid utf8 header: {e}"))?;

    let mut body_len_buf = [0u8; 8];
    recv.read_exact(&mut body_len_buf)
        .await
        .map_err(|e| format!("read body len failed: {e}"))?;
    let body_len_u64 = u64::from_be_bytes(body_len_buf);
    let body_len = usize::try_from(body_len_u64)
        .map_err(|_| "body length exceeds platform usize".to_string())?;

    Ok((header_json, body_len))
}

async fn read_body_exact(
    recv: &mut RecvStream,
    body_len: usize,
    max_bytes: usize,
    on_progress: Option<&Function>,
) -> Result<Vec<u8>, String> {
    if body_len > max_bytes {
        return Err(format!("body too large: {body_len} > {max_bytes}"));
    }
    let mut out = vec![0u8; body_len];
    let mut read_total = 0usize;
    let mut last_reported = 0usize;

    while read_total < body_len {
        let end = (read_total + CHUNK_SIZE).min(body_len);
        match recv.read(&mut out[read_total..end]).await {
            Ok(Some(0)) => continue,
            Ok(Some(n)) => {
                read_total += n;
                if let Some(cb) = on_progress {
                    if read_total == body_len || read_total - last_reported >= 64 * 1024 {
                        last_reported = read_total;
                        let _ = cb.call2(
                            &JsValue::NULL,
                            &JsValue::from_f64(read_total as f64),
                            &JsValue::from_f64(body_len as f64),
                        );
                    }
                }
            }
            Ok(None) => {
                return Err(format!(
                    "unexpected EOF after {read_total} of {body_len} bytes"
                ));
            }
            Err(e) => return Err(format!("read body failed: {e}")),
        }
    }
    Ok(out)
}

async fn read_body_partial(
    recv: &mut RecvStream,
    body_len: usize,
    max_bytes: usize,
    on_progress: Option<&Function>,
) -> Result<(Vec<u8>, bool, Option<String>), String> {
    if body_len > max_bytes {
        return Err(format!("body too large: {body_len} > {max_bytes}"));
    }
    let mut out = vec![0u8; body_len];
    let mut read_total = 0usize;
    let mut last_reported = 0usize;

    while read_total < body_len {
        let end = (read_total + CHUNK_SIZE).min(body_len);
        match recv.read(&mut out[read_total..end]).await {
            Ok(Some(0)) => continue,
            Ok(Some(n)) => {
                read_total += n;
                if let Some(cb) = on_progress {
                    if read_total == body_len || read_total - last_reported >= 64 * 1024 {
                        last_reported = read_total;
                        let _ = cb.call2(
                            &JsValue::NULL,
                            &JsValue::from_f64(read_total as f64),
                            &JsValue::from_f64(body_len as f64),
                        );
                    }
                }
            }
            Ok(None) => {
                out.truncate(read_total);
                return Ok((
                    out,
                    false,
                    Some(format!(
                        "unexpected EOF after {read_total} of {body_len} bytes"
                    )),
                ));
            }
            Err(e) => {
                out.truncate(read_total);
                return Ok((out, false, Some(format!("read body failed: {e}"))));
            }
        }
    }
    Ok((out, true, None))
}

#[wasm_bindgen]
pub struct StreamResponder {
    send: Rc<RefCell<Option<SendStream>>>,
}

#[wasm_bindgen]
impl StreamResponder {
    /// Reply to an incoming stream with a JSON header and optional binary payload.
    pub async fn reply(
        &self,
        header_json: String,
        body: Option<Uint8Array>,
        on_progress: Option<Function>,
    ) -> Result<(), JsValue> {
        let mut send = self
            .send
            .borrow_mut()
            .take()
            .ok_or_else(|| js_err("stream already replied to"))?;
        let body_vec = body.map(|b| b.to_vec()).unwrap_or_default();
        write_frame(&mut send, &header_json, &body_vec, on_progress.as_ref())
            .await
            .map_err(js_err)?;
        // Let QUIC flush the FIN frame gracefully.
        let _ = send.stopped().await;
        Ok(())
    }
}

struct SharedState {
    connections: HashMap<EndpointId, Connection>,
    on_incoming: Option<Function>,
    on_peer_status: Option<Function>,
}

fn emit_peer_status(state: &Rc<RefCell<SharedState>>, peer_id: EndpointId, online: bool) {
    let cb = state.borrow().on_peer_status.clone();
    if let Some(cb) = cb {
        let _ = cb.call2(
            &JsValue::NULL,
            &JsValue::from_str(&peer_id.to_string()),
            &JsValue::from_bool(online),
        );
    }
}

fn register_connection(state: Rc<RefCell<SharedState>>, conn: Connection) {
    let peer_id = conn.remote_id();
    let stable_id = conn.stable_id();
    {
        let mut st = state.borrow_mut();
        st.connections.insert(peer_id, conn.clone());
    }
    emit_peer_status(&state, peer_id, true);

    // Spawn accept_bi loop so either side can initiate RPCs over this connection.
    let state_accept = state.clone();
    let conn_accept = conn.clone();
    spawn_local(async move {
        loop {
            match conn_accept.accept_bi().await {
                Ok((send, mut recv)) => {
                    let st = state_accept.clone();
                    spawn_local(async move {
                        let Ok((header_json, body_len)) = read_header_and_len(&mut recv).await else {
                            return;
                        };
                        let Ok(body) = read_body_exact(&mut recv, body_len, MAX_RPC_BODY_BYTES, None).await else {
                            return;
                        };
                        let cb = st.borrow().on_incoming.clone();
                        if let Some(cb) = cb {
                            let responder = StreamResponder {
                                send: Rc::new(RefCell::new(Some(send))),
                            };
                            let body_js = Uint8Array::from(body.as_slice());
                            let _ = cb.call4(
                                &JsValue::NULL,
                                &JsValue::from_str(&peer_id.to_string()),
                                &JsValue::from_str(&header_json),
                                &body_js.into(),
                                &JsValue::from(responder),
                            );
                        }
                    });
                }
                Err(_) => break,
            }
        }
    });

    // Watch connection close to clean up map and notify JS.
    let state_close = state;
    spawn_local(async move {
        let _ = conn.closed().await;
        let removed = {
            let mut st = state_close.borrow_mut();
            if st
                .connections
                .get(&peer_id)
                .is_some_and(|c| c.stable_id() == stable_id)
            {
                st.connections.remove(&peer_id);
                true
            } else {
                false
            }
        };
        if removed {
            emit_peer_status(&state_close, peer_id, false);
        }
    });
}

#[wasm_bindgen]
pub struct SyncNode {
    endpoint: Endpoint,
    state: Rc<RefCell<SharedState>>,
    custom_relay: Option<RelayUrl>,
}

#[wasm_bindgen]
impl SyncNode {
    /// Create and bind an Iroh Endpoint in the browser.
    /// `secret_key_bytes` must be a 32-byte Uint8Array (persisted in IndexedDB).
    /// `custom_relay_url` is optional; if empty/null, n0's default relays and
    /// discovery are used. If set, n0 discovery is disabled and only the custom
    /// relay is used.
    pub async fn create(
        secret_key_bytes: Uint8Array,
        custom_relay_url: Option<String>,
    ) -> Result<SyncNode, JsValue> {
        let raw = secret_key_bytes.to_vec();
        let key_arr: [u8; 32] = raw
            .try_into()
            .map_err(|_| js_err("secret_key_bytes must be exactly 32 bytes"))?;
        let secret_key = SecretKey::from_bytes(&key_arr);

        let custom_relay = match custom_relay_url.as_deref().map(str::trim) {
            Some(trimmed) if !trimmed.is_empty() => Some(
                RelayUrl::from_str(trimmed)
                    .map_err(|e| js_err(format!("invalid relay URL: {e}")))?,
            ),
            _ => None,
        };

        let builder = if let Some(ref relay_url) = custom_relay {
            Endpoint::builder(presets::Minimal)
                .relay_mode(RelayMode::Custom(RelayMap::from(relay_url.clone())))
        } else {
            Endpoint::builder(presets::N0)
        }
        .secret_key(secret_key)
        .alpns(vec![ALPN.to_vec()]);

        let endpoint = builder
            .bind()
            .await
            .map_err(|e| js_err(format!("iroh bind failed: {e}")))?;

        let state = Rc::new(RefCell::new(SharedState {
            connections: HashMap::new(),
            on_incoming: None,
            on_peer_status: None,
        }));

        // Background accept loop for incoming peer connections.
        let accept_ep = endpoint.clone();
        let accept_state = state.clone();
        spawn_local(async move {
            while let Some(incoming) = accept_ep.accept().await {
                let st = accept_state.clone();
                spawn_local(async move {
                    if let Ok(conn) = incoming.await {
                        register_connection(st, conn);
                    }
                });
            }
        });

        Ok(SyncNode {
            endpoint,
            state,
            custom_relay,
        })
    }

    pub fn endpoint_id(&self) -> String {
        self.endpoint.id().to_string()
    }

    /// Wait until the endpoint has connected to its home relay and return the relay URL.
    pub async fn wait_online(&self) -> Option<String> {
        self.endpoint.online().await;
        self.relay_url()
    }

    /// Current home relay URL if available.
    pub fn relay_url(&self) -> Option<String> {
        self.endpoint
            .addr()
            .relay_urls()
            .next()
            .map(|u| u.to_string())
    }

    /// Callback signature: (peerId: string, headerJson: string, body: Uint8Array, responder: StreamResponder) => void
    pub fn set_on_incoming_stream(&self, cb: Option<Function>) {
        self.state.borrow_mut().on_incoming = cb;
    }

    /// Callback signature: (peerId: string, online: boolean) => void
    pub fn set_on_peer_status(&self, cb: Option<Function>) {
        self.state.borrow_mut().on_peer_status = cb;
    }

    /// Ensure a connection to `peer_id` exists (optionally using `relay_url` hint).
    pub async fn connect_peer(
        &self,
        peer_id_str: String,
        relay_url_str: Option<String>,
    ) -> Result<(), JsValue> {
        let _ = self.get_or_connect(&peer_id_str, relay_url_str.as_deref()).await?;
        Ok(())
    }

    /// Check if we currently hold a live connection to `peer_id`.
    pub fn is_peer_connected(&self, peer_id_str: String) -> bool {
        let Ok(peer_id) = EndpointId::from_str(&peer_id_str) else {
            return false;
        };
        let st = self.state.borrow();
        st.connections
            .get(&peer_id)
            .is_some_and(|c| c.close_reason().is_none())
    }

    /// Close and drop any live connection to `peer_id`.
    pub fn disconnect_peer(&self, peer_id_str: String) {
        let Ok(peer_id) = EndpointId::from_str(&peer_id_str) else {
            return;
        };
        let conn = self.state.borrow_mut().connections.remove(&peer_id);
        if let Some(c) = conn {
            c.close(0u32.into(), b"unpaired");
            emit_peer_status(&self.state, peer_id, false);
        }
    }

    /// Send an RPC request (JSON header + optional binary body) and await the response.
    /// Returns JS object `{ headerJson: string, body: Uint8Array }`.
    pub async fn send_rpc(
        &self,
        peer_id_str: String,
        relay_url_str: Option<String>,
        header_json: String,
        body: Option<Uint8Array>,
    ) -> Result<JsValue, JsValue> {
        let conn = self
            .get_or_connect(&peer_id_str, relay_url_str.as_deref())
            .await?;
        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .map_err(|e| js_err(format!("open_bi failed: {e}")))?;

        let body_vec = body.map(|b| b.to_vec()).unwrap_or_default();
        write_frame(&mut send, &header_json, &body_vec, None)
            .await
            .map_err(js_err)?;

        let (resp_header, resp_len) = read_header_and_len(&mut recv).await.map_err(js_err)?;
        let resp_body = read_body_exact(&mut recv, resp_len, MAX_RPC_BODY_BYTES, None)
            .await
            .map_err(js_err)?;

        let obj = Object::new();
        Reflect::set(&obj, &"headerJson".into(), &JsValue::from_str(&resp_header))?;
        Reflect::set(&obj, &"body".into(), &Uint8Array::from(resp_body.as_slice()).into())?;
        Ok(obj.into())
    }

    /// Request a large binary blob (e.g. a book file) with chunked progress callbacks.
    /// `on_progress` signature: (receivedBytes: number, totalBytes: number) => void
    /// Returns JS object `{ headerJson: string, body: Uint8Array }`.
    pub async fn download_blob(
        &self,
        peer_id_str: String,
        relay_url_str: Option<String>,
        header_json: String,
        on_progress: Option<Function>,
    ) -> Result<JsValue, JsValue> {
        let conn = self
            .get_or_connect(&peer_id_str, relay_url_str.as_deref())
            .await?;
        let (mut send, mut recv) = conn
            .open_bi()
            .await
            .map_err(|e| js_err(format!("open_bi failed: {e}")))?;

        write_frame(&mut send, &header_json, &[], None)
            .await
            .map_err(js_err)?;

        let (resp_header, resp_len) = read_header_and_len(&mut recv).await.map_err(js_err)?;
        let (resp_body, complete, error) = read_body_partial(
            &mut recv,
            resp_len,
            MAX_BLOB_BYTES,
            on_progress.as_ref(),
        )
        .await
        .map_err(js_err)?;

        let obj = Object::new();
        Reflect::set(&obj, &"headerJson".into(), &JsValue::from_str(&resp_header))?;
        Reflect::set(&obj, &"body".into(), &Uint8Array::from(resp_body.as_slice()).into())?;
        Reflect::set(&obj, &"complete".into(), &JsValue::from_bool(complete))?;
        if let Some(err_str) = error {
            Reflect::set(&obj, &"error".into(), &JsValue::from_str(&err_str))?;
        }
        Ok(obj.into())
    }

    pub async fn close(&self) {
        let conns: Vec<Connection> = {
            let mut st = self.state.borrow_mut();
            st.on_incoming = None;
            st.on_peer_status = None;
            st.connections.drain().map(|(_, c)| c).collect()
        };
        for c in conns {
            c.close(0u32.into(), b"shutdown");
        }
        self.endpoint.close().await;
    }
}

impl SyncNode {
    async fn get_or_connect(
        &self,
        peer_id_str: &str,
        relay_url_str: Option<&str>,
    ) -> Result<Connection, JsValue> {
        let peer_id = EndpointId::from_str(peer_id_str)
            .map_err(|e| js_err(format!("invalid peer id: {e}")))?;

        if let Some(existing) = self.state.borrow().connections.get(&peer_id).cloned() {
            if existing.close_reason().is_none() {
                return Ok(existing);
            }
        }

        let mut addr = EndpointAddr::new(peer_id);
        if let Some(ref custom_relay) = self.custom_relay {
            addr = addr.with_relay_url(custom_relay.clone());
        } else if let Some(r) = relay_url_str {
            let trimmed = r.trim();
            if !trimmed.is_empty() {
                if let Ok(relay_url) = RelayUrl::from_str(trimmed) {
                    addr = addr.with_relay_url(relay_url);
                }
            }
        }

        let conn = self
            .endpoint
            .connect(addr, ALPN)
            .await
            .map_err(|e| js_err(format!("connect failed: {e}")))?;

        register_connection(self.state.clone(), conn.clone());
        Ok(conn)
    }
}
