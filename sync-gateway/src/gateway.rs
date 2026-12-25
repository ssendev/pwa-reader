use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use iroh::endpoint::{Connection, SendStream, presets};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMap, RelayMode, RelayUrl};
use rand::RngCore;
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc};
use tracing::{debug, info, warn};

use crate::ws_server::{WsPeerConn, write_ws_reply};

use crate::model::{
    CollectionHashes, DeleteState, DeviceRecord, FontRecord, Hlc, PROTOCOL_VERSION, StateHashes,
    SyncPatch, ThemeRecord, WireBookMeta, WireDevice, are_all_devices_delete_acked,
    can_purge_deleted_book, compute_local_files_hash, compute_state_hashes, constant_time_eq,
    encode_pairing_code, hlc_compare, merge_bookmark_record, merge_device_record,
    merge_device_settings_record, merge_font_record, merge_group_config, merge_position_record,
    merge_remote_book_meta, merge_theme_record, normalize_delete_state, now_ms,
    parse_pairing_code, sha256_hex,
};
use crate::storage::Store;
use crate::wire::{
    ALPN, MAX_BLOB_BYTES, MAX_RPC_BODY_BYTES, read_body_exact, read_header_and_len, write_frame,
};

const PAIRING_TTL_MS: u64 = 10 * 60 * 1000; // 10 minutes

fn fmt_bytes(n: usize) -> String {
    let s = n.to_string();
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (i, ch) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

struct PairingSession {
    secret: String,
    expires_at: u64,
}

pub enum ReplySink {
    Iroh(SendStream),
    Ws {
        req_id: u32,
        tx: mpsc::Sender<Vec<u8>>,
    },
}

pub struct Gateway {
    endpoint: Endpoint,
    endpoint_id: String,
    store: Mutex<Store>,
    connections: Mutex<HashMap<EndpointId, Connection>>,
    ws_peers: Mutex<HashMap<String, Arc<WsPeerConn>>>,
    peer_available_files: Mutex<HashMap<String, HashSet<String>>>,
    peer_local_files_hash: Mutex<HashMap<String, String>>,
    peer_last_remote_seq: Mutex<HashMap<String, u64>>,
    change_log: Mutex<(u64, u64, HashMap<String, (u64, SyncPatch)>)>,
    syncing_peers: Mutex<HashSet<String>>,
    downloading_books: Mutex<HashSet<String>>,
    active_pairing: Mutex<Option<PairingSession>>,
    custom_relay_url: Option<String>,
    custom_relay: Option<RelayUrl>,
    stun_servers_override: Option<String>,
    local_gateway_url: Option<String>,
}

impl Gateway {
    pub async fn start(
        store: Store,
        custom_relay_url: Option<String>,
        stun_servers_override: Option<String>,
        local_gateway_url: Option<String>,
    ) -> Result<Arc<Self>> {
        let secret_key = store.load_or_create_secret_key()?;

        let custom_relay = match custom_relay_url.as_deref().map(str::trim) {
            Some(trimmed) if !trimmed.is_empty() => Some(
                RelayUrl::from_str(trimmed)
                    .with_context(|| format!("Invalid relay URL: {trimmed}"))?,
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

        let endpoint = builder.bind().await.context("Failed to bind Iroh endpoint")?;
        let endpoint_id = endpoint.id().to_string();

        let init_peer_files = store.state().peer_available_files.clone();
        let init_peer_files_hash = store.state().peer_local_files_hash.clone();
        let init_peer_seq = store.state().peer_last_remote_seq.clone();

        let gw = Arc::new(Self {
            endpoint,
            endpoint_id,
            store: Mutex::new(store),
            connections: Mutex::new(HashMap::new()),
            ws_peers: Mutex::new(HashMap::new()),
            peer_available_files: Mutex::new(init_peer_files),
            peer_local_files_hash: Mutex::new(init_peer_files_hash),
            peer_last_remote_seq: Mutex::new(init_peer_seq),
            change_log: Mutex::new((0, 0, HashMap::new())),
            syncing_peers: Mutex::new(HashSet::new()),
            downloading_books: Mutex::new(HashSet::new()),
            active_pairing: Mutex::new(None),
            custom_relay_url,
            custom_relay,
            stun_servers_override: stun_servers_override
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            local_gateway_url: local_gateway_url
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
        });

        // Wait up to 10s for relay connection
        let _ = tokio::time::timeout(Duration::from_secs(10), gw.endpoint.online()).await;
        gw.ensure_self_device_record(false).await;

        // Spawn accept loop
        let gw_accept = Arc::clone(&gw);
        tokio::spawn(async move {
            while let Some(incoming) = gw_accept.endpoint.accept().await {
                let gw_conn = Arc::clone(&gw_accept);
                tokio::spawn(async move {
                    match incoming.await {
                        Ok(conn) => gw_conn.register_connection(conn).await,
                        Err(e) => debug!("Incoming connection failed: {e}"),
                    }
                });
            }
        });

        Ok(gw)
    }

    pub fn endpoint_id(&self) -> &str {
        &self.endpoint_id
    }

    pub async fn device_name(&self) -> String {
        self.store.lock().await.device_name().to_string()
    }

    pub async fn is_active_peer(&self, peer_id: &str) -> bool {
        self.store
            .lock()
            .await
            .state()
            .devices
            .get(peer_id)
            .is_some_and(|d| d.is_active())
    }

    pub async fn register_ws_peer(&self, peer_id: &str, conn: Arc<WsPeerConn>) {
        self.ws_peers
            .lock()
            .await
            .insert(peer_id.to_string(), conn);
    }

    pub async fn unregister_ws_peer(&self, peer_id: &str, conn_id: u64) {
        let mut map = self.ws_peers.lock().await;
        if map.get(peer_id).is_some_and(|c| c.conn_id == conn_id) {
            map.remove(peer_id);
        }
    }

    pub async fn handle_incoming_ws_rpc(
        self: &Arc<Self>,
        peer_id: &str,
        header_json: &str,
        body: &[u8],
        req_id: u32,
        tx: mpsc::Sender<Vec<u8>>,
    ) {
        self.handle_incoming_stream(peer_id, header_json, body, ReplySink::Ws { req_id, tx })
            .await;
    }

    pub fn relay_url(&self) -> String {
        self.endpoint
            .addr()
            .relay_urls()
            .next()
            .map(|u| u.to_string())
            .or_else(|| self.custom_relay_url.clone())
            .unwrap_or_default()
    }

    async fn ensure_self_device_record(&self, reactivate: bool) -> DeviceRecord {
        let relay = self.relay_url();
        let now = now_ms();
        let mut store = self.store.lock().await;
        let fallback_name = store.device_name().to_string();
        let entry = store
            .state_mut()
            .devices
            .entry(self.endpoint_id.clone())
            .or_insert_with(|| DeviceRecord {
                device_id: self.endpoint_id.clone(),
                added_at: now,
                removed_at: 0,
                name: fallback_name.clone(),
                color: String::new(),
                profile_hlc: Hlc {
                    wall: now,
                    counter: 0,
                    node: self.endpoint_id.clone(),
                },
                relay_url: relay.clone(),
                relay_updated_at: if relay.is_empty() { 0 } else { now },
                is_gateway: true,
                last_seen_at: now,
            });
        if reactivate && !entry.is_active() {
            entry.added_at = now.max(entry.removed_at + 1);
        }
        entry.is_gateway = true;
        if !relay.is_empty() && entry.relay_url != relay {
            entry.relay_url = relay;
            entry.relay_updated_at = now.max(entry.relay_updated_at + 1);
        }
        let cloned = entry.clone();
        store.state_mut().device_name = cloned.name.clone();
        let _ = store.save_state();
        cloned
    }

    pub async fn active_peer_count(&self) -> usize {
        let store = self.store.lock().await;
        store
            .state()
            .devices
            .values()
            .filter(|d| d.device_id != self.endpoint_id && d.is_active())
            .count()
    }

    pub async fn start_pairing_session(&self) -> String {
        let mut buf = [0u8; 16];
        rand::rng().fill_bytes(&mut buf);
        let secret = URL_SAFE_NO_PAD.encode(buf);
        let expires_at = now_ms() + PAIRING_TTL_MS;

        let self_dev = self.ensure_self_device_record(true).await;
        let relay = self.relay_url();
        let (gw_url, gw_shared) = if let Some(ref local_gw) = self.local_gateway_url {
            (local_gw.clone(), false)
        } else {
            let shared = self
                .store
                .lock()
                .await
                .state()
                .group_config
                .as_ref()
                .map(|gc| gc.gateway_url.trim().to_string())
                .unwrap_or_default();
            if shared.is_empty() {
                (String::new(), false)
            } else {
                (shared, true)
            }
        };
        let code = encode_pairing_code(
            &self.endpoint_id,
            &relay,
            &secret,
            &self_dev.name,
            true,
            self.custom_relay.is_some(),
            &gw_url,
            gw_shared,
        );

        *self.active_pairing.lock().await = Some(PairingSession { secret, expires_at });
        code
    }

    pub async fn pair_with_code(self: &Arc<Self>, raw_code: &str) -> Result<DeviceRecord> {
        let ticket = parse_pairing_code(raw_code)?;
        if ticket.endpoint_id == self.endpoint_id {
            bail!("Cannot pair gateway with itself");
        }

        let self_dev = self.ensure_self_device_record(true).await;
        let (resp_header, _) = self
            .send_rpc(
                &ticket.endpoint_id,
                if ticket.relay_url.is_empty() {
                    None
                } else {
                    Some(ticket.relay_url.as_str())
                },
                &json!({
                    "type": "PAIR_REQUEST",
                    "v": PROTOCOL_VERSION,
                    "secret": ticket.secret,
                    "device": WireDevice::from(&self_dev),
                })
                .to_string(),
                &[],
                MAX_RPC_BODY_BYTES,
            )
            .await?;

        let header: Value = serde_json::from_str(&resp_header)?;
        if !header.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            let err = header
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Pairing rejected");
            bail!("{err}");
        }

        let now = now_ms();
        let remote_dev = header
            .get("device")
            .and_then(|v| serde_json::from_value::<WireDevice>(v.clone()).ok());
        let (peer, devices_to_broadcast): (DeviceRecord, Vec<WireDevice>) = {
            let mut store = self.store.lock().await;
            let existing = store.state().devices.get(&ticket.endpoint_id).cloned();
            let removed_at = existing.as_ref().map(|d| d.removed_at).unwrap_or(0);
            let relay_url = remote_dev
                .as_ref()
                .map(|d| d.relay_url.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| ticket.relay_url.clone());
            let relay_updated_at = if relay_url.is_empty() {
                0
            } else {
                remote_dev
                    .as_ref()
                    .map(|d| d.relay_updated_at)
                    .unwrap_or(0)
                    .max(existing.as_ref().map(|d| d.relay_updated_at).unwrap_or(0))
                    .max(now)
            };
            let peer = DeviceRecord {
                device_id: ticket.endpoint_id.clone(),
                added_at: now
                    .max(remote_dev.as_ref().map(|d| d.added_at).unwrap_or(0))
                    .max(existing.as_ref().map(|d| d.added_at).unwrap_or(0))
                    .max(removed_at + 1),
                removed_at,
                name: remote_dev
                    .as_ref()
                    .map(|d| d.name.clone())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| ticket.device_name.clone()),
                color: remote_dev
                    .as_ref()
                    .map(|d| d.color.clone())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| ticket.device_color.clone()),
                profile_hlc: remote_dev
                    .as_ref()
                    .map(|d| d.profile_hlc.clone())
                    .filter(|h| h.wall > 0 || h.counter > 0 || !h.node.is_empty())
                    .unwrap_or(Hlc {
                        wall: now,
                        counter: 0,
                        node: ticket.endpoint_id.clone(),
                    }),
                relay_url,
                relay_updated_at,
                is_gateway: remote_dev
                    .as_ref()
                    .map(|d| d.is_gateway)
                    .unwrap_or(ticket.is_gateway),
                last_seen_at: now,
            };
            store
                .state_mut()
                .devices
                .insert(peer.device_id.clone(), peer.clone());
            store.save_state()?;
            let devs = store.state().devices.values().map(WireDevice::from).collect();
            (peer, devs)
        };

        info!("Paired with {} ({})", peer.name, peer.device_id);
        self.forward_patch_to_other_peers(
            &peer.device_id,
            &SyncPatch {
                devices: devices_to_broadcast,
                ..Default::default()
            },
        )
        .await;

        let gw = Arc::clone(self);
        let peer_id = peer.device_id.clone();
        tokio::spawn(async move {
            gw.sync_with_peer(&peer_id).await;
        });

        Ok(peer)
    }

    pub async fn close(&self) {
        let conns: Vec<Connection> = self.connections.lock().await.drain().map(|(_, c)| c).collect();
        for c in conns {
            c.close(0u32.into(), b"shutdown");
        }
        self.endpoint.close().await;
    }

    // -------------------------------------------------------------------------
    // Connection Management
    // -------------------------------------------------------------------------

    fn register_connection<'a>(
        self: &'a Arc<Self>,
        conn: Connection,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            let peer_id = conn.remote_id();
            let peer_id_str = peer_id.to_string();
            let stable_id = conn.stable_id();

            self.connections.lock().await.insert(peer_id, conn.clone());
            debug!("Peer connected: {peer_id_str}");

            let gw_accept = Arc::clone(self);
            let conn_accept = conn.clone();
            let peer_str_accept = peer_id_str.clone();
            tokio::spawn(async move {
                loop {
                    match conn_accept.accept_bi().await {
                        Ok((send, mut recv)) => {
                            let gw_stream = Arc::clone(&gw_accept);
                            let p_str = peer_str_accept.clone();
                            tokio::spawn(async move {
                                let Ok((header_json, body_len)) =
                                    read_header_and_len(&mut recv).await
                                else {
                                    return;
                                };
                                let Ok(body) =
                                    read_body_exact(&mut recv, body_len, MAX_RPC_BODY_BYTES).await
                                else {
                                    return;
                                };
                                gw_stream
                                    .handle_incoming_stream(
                                        &p_str,
                                        &header_json,
                                        &body,
                                        ReplySink::Iroh(send),
                                    )
                                    .await;
                            });
                        }
                        Err(_) => break,
                    }
                }
            });

            let gw_close = Arc::clone(self);
            tokio::spawn(async move {
                let _ = conn.closed().await;
                let mut conns = gw_close.connections.lock().await;
                if conns
                    .get(&peer_id)
                    .is_some_and(|c| c.stable_id() == stable_id)
                {
                    conns.remove(&peer_id);
                    debug!("Peer disconnected: {peer_id_str}");
                }
            });
        })
    }

    async fn get_or_connect(
        self: &Arc<Self>,
        peer_id_str: &str,
        relay_url_str: Option<&str>,
    ) -> Result<Connection> {
        let peer_id = EndpointId::from_str(peer_id_str)
            .with_context(|| format!("Invalid peer EndpointId: {peer_id_str}"))?;

        if let Some(existing) = self.connections.lock().await.get(&peer_id).cloned() {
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
            .with_context(|| format!("Failed to connect to {peer_id_str}"))?;

        self.register_connection(conn.clone()).await;
        Ok(conn)
    }

    async fn disconnect_peer(&self, peer_id_str: &str) {
        if let Some(ws) = self.ws_peers.lock().await.remove(peer_id_str) {
            ws.close();
        }
        let Ok(peer_id) = EndpointId::from_str(peer_id_str) else {
            return;
        };
        if let Some(conn) = self.connections.lock().await.remove(&peer_id) {
            conn.close(0u32.into(), b"unpaired");
        }
    }

    async fn is_peer_connected(&self, peer_id_str: &str) -> bool {
        if self
            .ws_peers
            .lock()
            .await
            .get(peer_id_str)
            .is_some_and(|c| !c.is_closed())
        {
            return true;
        }
        let Ok(peer_id) = EndpointId::from_str(peer_id_str) else {
            return false;
        };
        self.connections
            .lock()
            .await
            .get(&peer_id)
            .is_some_and(|c| c.close_reason().is_none())
    }

    async fn send_rpc(
        self: &Arc<Self>,
        peer_id_str: &str,
        relay_url_str: Option<&str>,
        header_json: &str,
        body: &[u8],
        max_resp_bytes: usize,
    ) -> Result<(String, Vec<u8>)> {
        let ws_conn = self.ws_peers.lock().await.get(peer_id_str).cloned();
        if let Some(ws) = ws_conn {
            if !ws.is_closed() {
                return ws.send_rpc(header_json, body, max_resp_bytes).await;
            }
        }
        let conn = self.get_or_connect(peer_id_str, relay_url_str).await?;
        let (mut send, mut recv) = conn.open_bi().await?;
        write_frame(&mut send, header_json, body).await?;
        let (resp_header, resp_len) = read_header_and_len(&mut recv).await?;
        let resp_body = read_body_exact(&mut recv, resp_len, max_resp_bytes).await?;
        Ok((resp_header, resp_body))
    }

    async fn reply(send: ReplySink, header: &Value, body: &[u8]) {
        let header_str = header.to_string();
        match send {
            ReplySink::Iroh(mut s) => {
                if let Err(e) = write_frame(&mut s, &header_str, body).await {
                    debug!("Failed to write reply frame: {e}");
                    return;
                }
                let _ = s.stopped().await;
            }
            ReplySink::Ws { req_id, tx } => {
                if let Err(e) = write_ws_reply(&tx, req_id, &header_str, body).await {
                    debug!("Failed to write WS reply frame: {e}");
                }
            }
        }
    }

    fn compute_hashes_locked(store: &Store) -> StateHashes {
        let s = store.state();
        compute_state_hashes(
            &s.devices,
            &s.books,
            &s.positions,
            &s.bookmarks,
            &s.themes,
            &s.fonts,
            &s.device_settings,
            s.group_config.as_ref(),
        )
    }

    // -------------------------------------------------------------------------
    // Incoming Stream Dispatch (Protocol v2)
    // -------------------------------------------------------------------------

    async fn handle_incoming_stream(
        self: &Arc<Self>,
        peer_id: &str,
        header_json: &str,
        _body: &[u8],
        send: ReplySink,
    ) {
        let msg: Value = match serde_json::from_str(header_json) {
            Ok(v) => v,
            Err(_) => {
                Self::reply(send, &json!({ "ok": false, "error": "Malformed JSON" }), &[]).await;
                return;
            }
        };

        let version = msg.get("v").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        if version != PROTOCOL_VERSION {
            let err_msg = if version < PROTOCOL_VERSION {
                format!(
                    "Protocol v{PROTOCOL_VERSION} required (yours is v{version}) — please update this device"
                )
            } else {
                format!(
                    "Peer is on protocol v{PROTOCOL_VERSION} (yours is v{version}) — please update peer"
                )
            };
            Self::reply(
                send,
                &json!({
                    "ok": false,
                    "error": err_msg,
                }),
                &[],
            )
            .await;
            return;
        }

        let msg_type = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if msg_type == "PAIR_REQUEST" {
            self.handle_pair_request(peer_id, &msg, send).await;
            return;
        }

        // Authenticate peer (NEVER blindly overwrite peer.name from RPC headers!)
        {
            let mut store = self.store.lock().await;
            let Some(peer) = store.state_mut().devices.get_mut(peer_id) else {
                drop(store);
                Self::reply(send, &json!({ "ok": false, "error": "Untrusted peer" }), &[]).await;
                self.disconnect_peer(peer_id).await;
                return;
            };
            if !peer.is_active() {
                drop(store);
                Self::reply(send, &json!({ "ok": false, "error": "Untrusted peer" }), &[]).await;
                self.disconnect_peer(peer_id).await;
                return;
            }
            let now = now_ms();
            peer.last_seen_at = now;
            if let Some(relay) = msg.get("relayUrl").and_then(|v| v.as_str()) {
                if !relay.is_empty() && relay != peer.relay_url {
                    peer.relay_url = relay.to_string();
                    peer.relay_updated_at = now.max(peer.relay_updated_at + 1);
                }
            }
            if msg
                .get("isGateway")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                peer.is_gateway = true;
            }
            let _ = store.save_state();
        }

        match msg_type {
            "PAIR_WITH_CODE" => self.handle_pair_with_code(&msg, send).await,
            "SYNC_HELLO" => self.handle_sync_hello(peer_id, &msg, send).await,
            "SYNC_RECONCILE" => self.handle_sync_reconcile(peer_id, &msg, send).await,
            "SYNC_PATCH" => self.handle_sync_patch(peer_id, &msg, send).await,
            "GET_LOCAL_FILES" => self.handle_get_local_files(send).await,
            "GET_COVER" => self.handle_get_cover(&msg, send).await,
            "GET_FONT" => self.handle_get_font(&msg, send).await,
            "GET_BOOK" => self.handle_get_book(&msg, send).await,
            "WEBRTC_GET_BOOK" => self.handle_webrtc_get_book(&msg, send).await,
            other => {
                Self::reply(
                    send,
                    &json!({ "ok": false, "error": format!("Unknown message type: {other}") }),
                    &[],
                )
                .await;
                self.disconnect_peer(peer_id).await;
            }
        }
    }

    async fn handle_pair_with_code(self: &Arc<Self>, msg: &Value, send: ReplySink) {
        let Some(code) = msg.get("code").and_then(|v| v.as_str()) else {
            Self::reply(
                send,
                &json!({ "ok": false, "error": "Missing pairing code" }),
                &[],
            )
            .await;
            return;
        };
        match self.pair_with_code(code).await {
            Ok(dev) => {
                let wire = WireDevice::from(&dev);
                Self::reply(
                    send,
                    &json!({
                        "ok": true,
                        "v": PROTOCOL_VERSION,
                        "device": wire,
                    }),
                    &[],
                )
                .await;
            }
            Err(e) => {
                Self::reply(
                    send,
                    &json!({
                        "ok": false,
                        "error": format!("Gateway pairing failed: {e}"),
                    }),
                    &[],
                )
                .await;
            }
        }
    }

    async fn handle_pair_request(
        self: &Arc<Self>,
        peer_id: &str,
        msg: &Value,
        send: ReplySink,
    ) {
        // If an unpaired device is trying to pair with one of our paired devices via this gateway,
        // forward PAIR_REQUEST to that target device (which verifies the 128-bit pairing secret).
        if let Some(target_id) = msg
            .get("targetId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty() && *s != self.endpoint_id)
        {
            let target_relay = {
                let store = self.store.lock().await;
                match store.state().devices.get(target_id) {
                    Some(d) if d.is_active() => {
                        if d.relay_url.is_empty() {
                            None
                        } else {
                            Some(d.relay_url.clone())
                        }
                    }
                    _ => {
                        drop(store);
                        Self::reply(
                            send,
                            &json!({ "ok": false, "error": "Target device is not paired with this gateway" }),
                            &[],
                        )
                        .await;
                        self.disconnect_peer(peer_id).await;
                        return;
                    }
                }
            };
            let fwd = json!({
                "type": "PAIR_REQUEST",
                "v": PROTOCOL_VERSION,
                "secret": msg.get("secret").and_then(|v| v.as_str()).unwrap_or(""),
                "device": msg.get("device").cloned().unwrap_or(Value::Null),
                "forDeviceId": peer_id,
            });
            match self
                .send_rpc(
                    target_id,
                    target_relay.as_deref(),
                    &fwd.to_string(),
                    &[],
                    MAX_RPC_BODY_BYTES,
                )
                .await
            {
                Ok((resp_str, _)) => {
                    if let Ok(mut resp_val) = serde_json::from_str::<Value>(&resp_str) {
                        let ok = resp_val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                        if ok {
                            let mut paired_wire: Option<WireDevice> = None;
                            if let Some(dev_val) = msg.get("device") {
                                if let Ok(mut wire_dev) = serde_json::from_value::<WireDevice>(dev_val.clone()) {
                                    wire_dev.device_id = peer_id.to_string();
                                    let now = now_ms();
                                    let mut store = self.store.lock().await;
                                    let existing = store.state().devices.get(peer_id).cloned();
                                    let (mut merged, _) = merge_device_record(existing.as_ref(), &wire_dev);
                                    merged.added_at = merged.added_at.max(now).max(merged.removed_at + 1);
                                    merged.last_seen_at = now;
                                    paired_wire = Some(WireDevice::from(&merged));
                                    store.state_mut().devices.insert(peer_id.to_string(), merged);
                                    let _ = store.save_state();
                                }
                            }
                            let self_dev = self.ensure_self_device_record(false).await;
                            if let Some(map) = resp_val.as_object_mut() {
                                map.insert("gateway".to_string(), json!(WireDevice::from(&self_dev)));
                            }
                            Self::reply(send, &resp_val, &[]).await;
                            if let Some(pw) = paired_wire {
                                self.forward_patch_to_other_peers(
                                    peer_id,
                                    &SyncPatch {
                                        devices: vec![pw],
                                        ..Default::default()
                                    },
                                )
                                .await;
                            }
                        } else {
                            Self::reply(send, &resp_val, &[]).await;
                            self.disconnect_peer(peer_id).await;
                        }
                    } else {
                        Self::reply(
                            send,
                            &json!({ "ok": false, "error": "Malformed response from target device" }),
                            &[],
                        )
                        .await;
                    }
                }
                Err(e) => {
                    Self::reply(
                        send,
                        &json!({ "ok": false, "error": format!("Could not reach target device: {e}") }),
                        &[],
                    )
                    .await;
                }
            }
            return;
        }

        let mut pairing_guard = self.active_pairing.lock().await;
        let Some(session) = pairing_guard.as_ref() else {
            drop(pairing_guard);
            Self::reply(
                send,
                &json!({
                    "type": "PAIR_ACCEPT",
                    "v": PROTOCOL_VERSION,
                    "ok": false,
                    "error": "No active pairing session on gateway",
                }),
                &[],
            )
            .await;
            return;
        };

        if now_ms() > session.expires_at {
            *pairing_guard = None;
            drop(pairing_guard);
            Self::reply(
                send,
                &json!({
                    "type": "PAIR_ACCEPT",
                    "v": PROTOCOL_VERSION,
                    "ok": false,
                    "error": "Pairing code expired",
                }),
                &[],
            )
            .await;
            return;
        }

        let incoming_secret = msg.get("secret").and_then(|v| v.as_str()).unwrap_or("");
        if !constant_time_eq(incoming_secret, &session.secret) {
            drop(pairing_guard);
            Self::reply(
                send,
                &json!({
                    "type": "PAIR_ACCEPT",
                    "v": PROTOCOL_VERSION,
                    "ok": false,
                    "error": "Invalid pairing secret",
                }),
                &[],
            )
            .await;
            return;
        }

        *pairing_guard = None;
        drop(pairing_guard);

        let now = now_ms();
        let remote_dev = msg
            .get("device")
            .and_then(|v| serde_json::from_value::<WireDevice>(v.clone()).ok());
        let peer_name = remote_dev
            .as_ref()
            .map(|d| d.name.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Paired Device".to_string());

        let self_dev = self.ensure_self_device_record(true).await;
        let devices_to_broadcast: Vec<WireDevice> = {
            let mut store = self.store.lock().await;
            let existing = store.state().devices.get(peer_id).cloned();
            let removed_at = existing.as_ref().map(|d| d.removed_at).unwrap_or(0);
            let relay_url = remote_dev
                .as_ref()
                .map(|d| d.relay_url.clone())
                .unwrap_or_default();
            let relay_updated_at = if relay_url.is_empty() {
                0
            } else {
                remote_dev
                    .as_ref()
                    .map(|d| d.relay_updated_at)
                    .unwrap_or(0)
                    .max(existing.as_ref().map(|d| d.relay_updated_at).unwrap_or(0))
                    .max(now)
            };
            let peer = DeviceRecord {
                device_id: peer_id.to_string(),
                added_at: now
                    .max(remote_dev.as_ref().map(|d| d.added_at).unwrap_or(0))
                    .max(existing.as_ref().map(|d| d.added_at).unwrap_or(0))
                    .max(removed_at + 1),
                removed_at,
                name: peer_name.clone(),
                color: remote_dev
                    .as_ref()
                    .map(|d| d.color.clone())
                    .unwrap_or_default(),
                profile_hlc: remote_dev
                    .as_ref()
                    .map(|d| d.profile_hlc.clone())
                    .filter(|h| h.wall > 0 || h.counter > 0 || !h.node.is_empty())
                    .unwrap_or(Hlc {
                        wall: now,
                        counter: 0,
                        node: peer_id.to_string(),
                    }),
                relay_url,
                relay_updated_at,
                is_gateway: remote_dev.as_ref().map(|d| d.is_gateway).unwrap_or(false),
                last_seen_at: now,
            };
            store
                .state_mut()
                .devices
                .insert(peer_id.to_string(), peer);
            let _ = store.save_state();
            store.state().devices.values().map(WireDevice::from).collect()
        };

        Self::reply(
            send,
            &json!({
                "type": "PAIR_ACCEPT",
                "v": PROTOCOL_VERSION,
                "ok": true,
                "device": WireDevice::from(&self_dev),
            }),
            &[],
        )
        .await;

        info!("Accepted pairing from {peer_name} ({peer_id})");
        self.forward_patch_to_other_peers(
            peer_id,
            &SyncPatch {
                devices: devices_to_broadcast,
                ..Default::default()
            },
        )
        .await;

        let gw = Arc::clone(self);
        let pid = peer_id.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            gw.sync_with_peer(&pid).await;
        });
    }

    async fn handle_get_local_files(&self, send: ReplySink) {
        let local_file_hashes = self.store.lock().await.local_file_hashes();
        let local_files_hash = compute_local_files_hash(&local_file_hashes);
        Self::reply(
            send,
            &json!({
                "ok": true,
                "v": PROTOCOL_VERSION,
                "localFilesHash": local_files_hash,
                "localFileHashes": local_file_hashes,
            }),
            &[],
        )
        .await;
    }

    async fn sync_peer_local_files(
        self: &Arc<Self>,
        peer_id: &str,
        relay_hint: Option<&str>,
        remote_hash: &str,
    ) {
        if remote_hash.is_empty() {
            self.peer_available_files
                .lock()
                .await
                .insert(peer_id.to_string(), HashSet::new());
            self.peer_local_files_hash
                .lock()
                .await
                .insert(peer_id.to_string(), String::new());
            let mut store = self.store.lock().await;
            store
                .state_mut()
                .peer_available_files
                .insert(peer_id.to_string(), HashSet::new());
            store
                .state_mut()
                .peer_local_files_hash
                .insert(peer_id.to_string(), String::new());
            let _ = store.save_state();
            return;
        }
        {
            let cached = self.peer_local_files_hash.lock().await;
            if cached.get(peer_id).is_some_and(|h| h == remote_hash) {
                return;
            }
        }
        let Ok((resp_str, _)) = self
            .send_rpc(
                peer_id,
                relay_hint,
                &json!({ "type": "GET_LOCAL_FILES", "v": PROTOCOL_VERSION }).to_string(),
                &[],
                MAX_RPC_BODY_BYTES,
            )
            .await
        else {
            return;
        };
        let Ok(resp) = serde_json::from_str::<Value>(&resp_str) else {
            return;
        };
        if !resp.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            return;
        }
        let Some(arr) = resp.get("localFileHashes").and_then(|v| v.as_array()) else {
            return;
        };
        let mut peer_hashes = HashSet::new();
        for item in arr {
            if let Some(h) = item.as_str() {
                peer_hashes.insert(h.to_string());
            }
        }
        let final_hash = resp
            .get("localFilesHash")
            .and_then(|v| v.as_str())
            .unwrap_or(remote_hash)
            .to_string();
        self.peer_available_files
            .lock()
            .await
            .insert(peer_id.to_string(), peer_hashes.clone());
        self.peer_local_files_hash
            .lock()
            .await
            .insert(peer_id.to_string(), final_hash.clone());
        {
            let mut store = self.store.lock().await;
            store
                .state_mut()
                .peer_available_files
                .insert(peer_id.to_string(), peer_hashes.clone());
            store
                .state_mut()
                .peer_local_files_hash
                .insert(peer_id.to_string(), final_hash);
            let _ = store.save_state();
        }

        let (missing_known, has_unknown) = {
            let store = self.store.lock().await;
            let missing: Vec<String> = peer_hashes
                .iter()
                .filter(|h| {
                    store
                        .state()
                        .books
                        .get(*h)
                        .is_some_and(|b| !b.has_file && !b.hidden_locally)
                })
                .cloned()
                .collect();
            let unknown = peer_hashes
                .iter()
                .any(|h| !store.state().books.contains_key(h));
            (missing, unknown)
        };
        for hash in missing_known {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                gw.download_book_if_needed(Some(&pid), &hash).await;
            });
        }
        if has_unknown {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                gw.sync_with_peer(&pid).await;
            });
        }
    }

    async fn record_change_log(&self, patch: &SyncPatch) {
        if patch.is_empty() {
            return;
        }
        let mut guard = self.change_log.lock().await;
        guard.0 += 1;
        let seq = guard.0;
        for d in &patch.devices {
            let mut p = SyncPatch::default();
            p.devices.push(d.clone());
            guard.2.insert(format!("dev:{}", d.device_id), (seq, p));
        }
        for b in &patch.books {
            let mut p = SyncPatch::default();
            p.books.push(b.clone());
            guard.2.insert(format!("book:{}", b.content_hash), (seq, p));
        }
        for pos in &patch.positions {
            let mut p = SyncPatch::default();
            p.positions.push(pos.clone());
            guard.2.insert(
                format!("pos:{}:{}", pos.content_hash, pos.device_id),
                (seq, p),
            );
        }
        for bm in &patch.bookmarks {
            let mut p = SyncPatch::default();
            p.bookmarks.push(bm.clone());
            guard.2.insert(
                format!("bm:{}:{}", bm.content_hash, bm.cfi),
                (seq, p),
            );
        }
        for t in &patch.themes {
            let mut p = SyncPatch::default();
            p.themes.push(t.clone());
            guard.2.insert(format!("theme:{}", t.id), (seq, p));
        }
        for f in &patch.fonts {
            let mut p = SyncPatch::default();
            p.fonts.push(f.clone());
            guard.2.insert(format!("font:{}", f.id), (seq, p));
        }
        for ds in &patch.device_settings {
            let mut p = SyncPatch::default();
            p.device_settings.push(ds.clone());
            guard
                .2
                .insert(format!("settings:{}", ds.device_id), (seq, p));
        }
        if let Some(ref gc) = patch.group_config {
            let mut p = SyncPatch::default();
            p.group_config = Some(gc.clone());
            guard.2.insert("groupConfig".to_string(), (seq, p));
        }
        while guard.2.len() > 500 {
            if let Some((oldest_key, oldest_seq)) = guard
                .2
                .iter()
                .min_by_key(|(_, (s, _))| *s)
                .map(|(k, (s, _))| (k.clone(), *s))
            {
                guard.2.remove(&oldest_key);
                if oldest_seq > guard.1 {
                    guard.1 = oldest_seq;
                }
            } else {
                break;
            }
        }
    }

    async fn build_delta_patch_since(&self, since_seq: Option<u64>) -> (u64, Option<SyncPatch>) {
        let guard = self.change_log.lock().await;
        let current_seq = guard.0;
        let base_seq = guard.1;
        let Some(since) = since_seq else {
            return (current_seq, None);
        };
        if since < base_seq || since >= current_seq {
            return (current_seq, None);
        }
        let mut merged = SyncPatch::default();
        for (seq, p) in guard.2.values() {
            if *seq <= since {
                continue;
            }
            merged.devices.extend(p.devices.iter().cloned());
            merged.books.extend(p.books.iter().cloned());
            merged.positions.extend(p.positions.iter().cloned());
            merged.bookmarks.extend(p.bookmarks.iter().cloned());
            merged.themes.extend(p.themes.iter().cloned());
            merged.fonts.extend(p.fonts.iter().cloned());
            merged
                .device_settings
                .extend(p.device_settings.iter().cloned());
            if let Some(ref gc) = p.group_config {
                merged.group_config = Some(gc.clone());
            }
        }
        if merged.is_empty() {
            (current_seq, None)
        } else {
            (current_seq, Some(merged))
        }
    }

    async fn handle_sync_hello(self: &Arc<Self>, peer_id: &str, msg: &Value, send: ReplySink) {
        let remote_files_hash = msg
            .get("localFilesHash")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let relay_hint = msg
            .get("relayUrl")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let since_seq = msg.get("sinceSeq").and_then(|v| v.as_u64());

        let (local_files_hash, state_hashes) = {
            let store = self.store.lock().await;
            let hashes = store.local_file_hashes();
            let fh = compute_local_files_hash(&hashes);
            let sh = Self::compute_hashes_locked(&store);
            (fh, sh)
        };
        let (seq, delta_patch) = self.build_delta_patch_since(since_seq).await;

        let mut reply_obj = json!({
            "type": "SYNC_HELLO_ACK",
            "v": PROTOCOL_VERSION,
            "ok": true,
            "relayUrl": self.relay_url(),
            "isGateway": true,
            "rootHash": state_hashes.root_hash,
            "hashes": state_hashes.hashes,
            "localFilesHash": local_files_hash,
            "seq": seq,
        });
        if let Some(dp) = delta_patch {
            if let Some(map) = reply_obj.as_object_mut() {
                map.insert("deltaPatch".to_string(), json!(dp));
            }
        }

        let books_matched = msg
            .get("rootHash")
            .and_then(|v| v.as_str())
            .is_some_and(|h| h == state_hashes.root_hash)
            || msg
                .get("hashes")
                .and_then(|h| h.get("books"))
                .and_then(|v| v.as_str())
                .is_some_and(|h| h == state_hashes.hashes.books);

        Self::reply(send, &reply_obj, &[]).await;

        if books_matched {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                gw.record_peer_converged_books(&pid, None).await;
                gw.purge_fully_acked_deletions(Some(&pid)).await;
            });
        }

        if let Some(rfh) = remote_files_hash {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                gw.sync_peer_local_files(&pid, relay_hint.as_deref(), &rfh)
                    .await;
            });
        }
    }

    async fn handle_sync_reconcile(
        self: &Arc<Self>,
        peer_id: &str,
        msg: &Value,
        send: ReplySink,
    ) {
        // Apply any incoming small collections first (devices, themes, fonts)
        let incoming_small = SyncPatch {
            devices: msg
                .get("devices")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default(),
            themes: msg
                .get("themes")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default(),
            fonts: msg
                .get("fonts")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default(),
            group_config: msg
                .get("groupConfig")
                .and_then(|v| serde_json::from_value(v.clone()).ok()),
            ..Default::default()
        };
        if !incoming_small.is_empty() {
            self.apply_incoming_patch(peer_id, &incoming_small).await;
        }

        let mut reply_patch = SyncPatch::default();
        let mut need_books = Vec::new();
        let mut need_settings = Vec::new();
        let mut matched_book_hashes = Vec::new();
        let mut gw_purged_book_hashes = Vec::new();

        {
            let store = self.store.lock().await;
            let state = store.state();
            let sh = Self::compute_hashes_locked(&store);
            let peer_is_active_gateway = state
                .devices
                .get(peer_id)
                .is_some_and(|d| d.is_active() && d.is_gateway);
            let mut active_ids: Vec<String> = state
                .devices
                .values()
                .filter(|d| d.is_active())
                .map(|d| d.device_id.clone())
                .collect();
            if !active_ids.iter().any(|id| id == &self.endpoint_id) {
                active_ids.push(self.endpoint_id.clone());
            }

            if msg.get("devices").is_some() {
                reply_patch.devices = state.devices.values().map(WireDevice::from).collect();
            }
            if msg.get("themes").is_some() {
                reply_patch.themes = state.themes.values().cloned().collect();
            }
            if msg.get("fonts").is_some() {
                reply_patch.fonts = state.fonts.values().cloned().collect();
            }
            if msg.get("groupConfig").is_some() {
                reply_patch.group_config = state.group_config.clone();
            }

            if let Some(peer_settings_hlcs) = msg
                .get("settingsHlcs")
                .and_then(|v| serde_json::from_value::<HashMap<String, Hlc>>(v.clone()).ok())
            {
                let mut all_ids: HashSet<&String> = state.device_settings.keys().collect();
                all_ids.extend(peer_settings_hlcs.keys());
                for dev_id in all_ids {
                    let ours = state.device_settings.get(dev_id);
                    let peer_hlc = peer_settings_hlcs.get(dev_id);
                    let cmp = hlc_compare(ours.map(|s| &s.hlc), peer_hlc);
                    if let Some(o) = ours {
                        if peer_hlc.is_none() || cmp == Ordering::Greater {
                            reply_patch.device_settings.push(o.clone());
                        }
                    }
                    if peer_hlc.is_some() && (ours.is_none() || cmp == Ordering::Less) {
                        need_settings.push(dev_id.clone());
                    }
                }
            }

            if let Some(peer_book_hashes) = msg
                .get("bookHashes")
                .and_then(|v| serde_json::from_value::<HashMap<String, String>>(v.clone()).ok())
            {
                let mut all_hashes: HashSet<&String> = sh.per_book_hashes.keys().collect();
                all_hashes.extend(peer_book_hashes.keys());
                for ch in all_hashes {
                    let our_h = sh.per_book_hashes.get(ch);
                    let peer_h = peer_book_hashes.get(ch);
                    if our_h == peer_h {
                        if our_h.is_some() {
                            matched_book_hashes.push(ch.clone());
                        }
                        continue;
                    }
                    if peer_h.is_some() {
                        need_books.push(ch.clone());
                    }
                    if our_h.is_some() {
                        if let Some(b) = state.books.get(ch) {
                            if peer_is_active_gateway
                                && peer_h.is_none()
                                && can_purge_deleted_book(b, &active_ids)
                            {
                                gw_purged_book_hashes.push(ch.clone());
                            }
                            reply_patch.books.push(WireBookMeta::from(b));
                        }
                        for p in state.positions.values().filter(|p| &p.content_hash == ch) {
                            reply_patch.positions.push(p.clone());
                        }
                        for bm in state.bookmarks.values().filter(|bm| &bm.content_hash == ch) {
                            reply_patch.bookmarks.push(bm.clone());
                        }
                    }
                }
            }
        }

        let sent_books: Vec<WireBookMeta> = reply_patch.books.clone();

        Self::reply(
            send,
            &json!({
                "type": "SYNC_RECONCILE_ACK",
                "v": PROTOCOL_VERSION,
                "ok": true,
                "patch": reply_patch,
                "needBooks": need_books,
                "needSettings": need_settings,
            }),
            &[],
        )
        .await;

        let mut should_purge = false;
        if !sent_books.is_empty() {
            self.record_full_ack_delivered_to_peer(peer_id, &sent_books)
                .await;
            should_purge = true;
        }
        if !matched_book_hashes.is_empty() {
            self.record_peer_converged_books(peer_id, Some(&matched_book_hashes))
                .await;
            should_purge = true;
        }
        if !gw_purged_book_hashes.is_empty() {
            self.record_unreachable_gw_peers_delivered(&gw_purged_book_hashes)
                .await;
            should_purge = true;
        }
        if should_purge {
            self.purge_fully_acked_deletions(Some(peer_id)).await;
        }
    }

    async fn handle_sync_patch(self: &Arc<Self>, peer_id: &str, msg: &Value, send: ReplySink) {
        let patch: SyncPatch = serde_json::from_value(msg.clone()).unwrap_or_default();
        self.apply_incoming_patch_inner(peer_id, &patch, false, Some(send))
            .await;
    }

    async fn handle_get_cover(&self, msg: &Value, send: ReplySink) {
        let content_hash = msg.get("contentHash").and_then(|v| v.as_str()).unwrap_or("");
        let (meta, bytes) = {
            let store = self.store.lock().await;
            let Some(book) = store.state().books.get(content_hash) else {
                drop(store);
                Self::reply(send, &json!({ "ok": false, "error": "Cover not found" }), &[]).await;
                return;
            };
            let Ok(bytes) = store.read_cover_file(content_hash) else {
                drop(store);
                Self::reply(send, &json!({ "ok": false, "error": "Cover not found" }), &[]).await;
                return;
            };
            let meta = json!({
                "ok": true,
                "v": PROTOCOL_VERSION,
                "contentHash": book.content_hash,
                "mimeType": book.cover_mime_type.as_deref().unwrap_or("image/jpeg"),
                "coverHash": book.cover_hash,
                "coverHlc": book.cover_hlc,
            });
            (meta, bytes)
        };
        Self::reply(send, &meta, &bytes).await;
    }

    async fn handle_get_font(&self, msg: &Value, send: ReplySink) {
        let blob_hash = msg.get("blobHash").and_then(|v| v.as_str()).unwrap_or("");
        let (meta, bytes) = {
            let store = self.store.lock().await;
            let Ok(bytes) = store.read_font_file(blob_hash) else {
                drop(store);
                Self::reply(send, &json!({ "ok": false, "error": "Font blob not found" }), &[])
                    .await;
                return;
            };
            let meta = json!({
                "ok": true,
                "v": PROTOCOL_VERSION,
                "blobHash": blob_hash,
                "blobSize": bytes.len(),
            });
            (meta, bytes)
        };
        Self::reply(send, &meta, &bytes).await;
    }

    async fn handle_get_book(&self, msg: &Value, send: ReplySink) {
        let content_hash = msg.get("contentHash").and_then(|v| v.as_str()).unwrap_or("");
        let req_offset = msg.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let (meta, slice_bytes) = {
            let store = self.store.lock().await;
            let Some(book) = store.state().books.get(content_hash) else {
                drop(store);
                Self::reply(
                    send,
                    &json!({ "ok": false, "error": "Not downloaded on gateway" }),
                    &[],
                )
                .await;
                return;
            };
            if !book.has_file {
                drop(store);
                Self::reply(
                    send,
                    &json!({ "ok": false, "error": "Not downloaded on gateway" }),
                    &[],
                )
                .await;
                return;
            }
            let Ok(bytes) = store.read_book_file(content_hash) else {
                drop(store);
                Self::reply(
                    send,
                    &json!({ "ok": false, "error": "Book file missing on disk" }),
                    &[],
                )
                .await;
                return;
            };
            let offset = if req_offset <= bytes.len() { req_offset } else { 0 };
            let meta = json!({
                "ok": true,
                "v": PROTOCOL_VERSION,
                "contentHash": book.content_hash,
                "fileName": book.file_name,
                "fileSize": bytes.len(),
                "offset": offset,
                "mimeType": book.mime_type,
            });
            (meta, bytes[offset..].to_vec())
        };
        Self::reply(send, &meta, &slice_bytes).await;
    }

    async fn handle_webrtc_get_book(&self, msg: &Value, send: ReplySink) {
        let Some(offer_sdp) = msg.get("sdp").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
            Self::reply(
                send,
                &json!({ "ok": false, "fallback": true, "error": "Missing SDP offer" }),
                &[],
            )
            .await;
            return;
        };
        let content_hash = msg.get("contentHash").and_then(|v| v.as_str()).unwrap_or("");
        let req_offset = msg.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let (meta_base, slice_bytes) = {
            let store = self.store.lock().await;
            let Some(book) = store.state().books.get(content_hash) else {
                drop(store);
                Self::reply(
                    send,
                    &json!({ "ok": false, "error": "Not downloaded on gateway" }),
                    &[],
                )
                .await;
                return;
            };
            if !book.has_file {
                drop(store);
                Self::reply(
                    send,
                    &json!({ "ok": false, "error": "Not downloaded on gateway" }),
                    &[],
                )
                .await;
                return;
            }
            let Ok(bytes) = store.read_book_file(content_hash) else {
                drop(store);
                Self::reply(
                    send,
                    &json!({ "ok": false, "error": "Book file missing on disk" }),
                    &[],
                )
                .await;
                return;
            };
            let offset = if req_offset <= bytes.len() { req_offset } else { 0 };
            let meta = (
                book.content_hash.clone(),
                book.file_name.clone(),
                bytes.len(),
                offset,
                book.mime_type.clone(),
            );
            (meta, bytes[offset..].to_vec())
        };

        let effective_stun = if let Some(ref local_override) = self.stun_servers_override {
            Some(local_override.clone())
        } else {
            let store = self.store.lock().await;
            store
                .state()
                .group_config
                .as_ref()
                .map(|gc| gc.stun_servers.clone())
        };

        match crate::webrtc_transfer::serve_book_over_webrtc(
            offer_sdp.to_string(),
            slice_bytes,
            effective_stun.as_deref(),
        )
        .await
        {
            Ok(answer_sdp) => {
                let (hash, file_name, file_size, offset, mime_type) = meta_base;
                Self::reply(
                    send,
                    &json!({
                        "ok": true,
                        "v": PROTOCOL_VERSION,
                        "contentHash": hash,
                        "fileName": file_name,
                        "fileSize": file_size,
                        "offset": offset,
                        "mimeType": mime_type,
                        "sdp": answer_sdp,
                    }),
                    &[],
                )
                .await;
            }
            Err(err) => {
                warn!("WebRTC book transfer setup failed: {err:#}");
                Self::reply(
                    send,
                    &json!({ "ok": false, "fallback": true, "error": format!("{err}") }),
                    &[],
                )
                .await;
            }
        }
    }

    // -------------------------------------------------------------------------
    // Outgoing Sync (1-RTT Hello + Targeted Reconcile)
    // -------------------------------------------------------------------------

    pub fn sync_with_peer<'a>(
        self: &'a Arc<Self>,
        peer_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + 'a>> {
        Box::pin(async move {
            {
                let mut syncing = self.syncing_peers.lock().await;
                if !syncing.insert(peer_id.to_string()) {
                    return false;
                }
            }

            let res = self.sync_with_peer_inner(peer_id).await;
            self.syncing_peers.lock().await.remove(peer_id);
            match res {
                Ok(()) => true,
                Err(e) => {
                    debug!("Sync with {peer_id} skipped/failed: {e}");
                    false
                }
            }
        })
    }

    async fn sync_with_peer_inner(self: &Arc<Self>, peer_id: &str) -> Result<()> {
        let (peer, local_files_hash, mut state_hashes) = {
            let store = self.store.lock().await;
            let Some(peer) = store.state().devices.get(peer_id).cloned() else {
                bail!("Unknown peer");
            };
            if !peer.is_active() {
                bail!("Peer is removed");
            }
            let hashes = store.local_file_hashes();
            let fh = compute_local_files_hash(&hashes);
            let sh = Self::compute_hashes_locked(&store);
            (peer, fh, sh)
        };

        let relay_hint = if peer.relay_url.is_empty() {
            None
        } else {
            Some(peer.relay_url.as_str())
        };
        let since_seq = self.peer_last_remote_seq.lock().await.get(peer_id).copied();

        let mut hello_req = json!({
            "type": "SYNC_HELLO",
            "v": PROTOCOL_VERSION,
            "relayUrl": self.relay_url(),
            "isGateway": true,
            "rootHash": state_hashes.root_hash,
            "hashes": state_hashes.hashes,
            "localFilesHash": local_files_hash,
        });
        if let Some(s) = since_seq {
            if let Some(map) = hello_req.as_object_mut() {
                map.insert("sinceSeq".to_string(), json!(s));
            }
        }

        // 1. 1-RTT SYNC_HELLO
        let (hello_resp, _) = self
            .send_rpc(
                peer_id,
                relay_hint,
                &hello_req.to_string(),
                &[],
                MAX_RPC_BODY_BYTES,
            )
            .await?;

        let hello_ack: Value = serde_json::from_str(&hello_resp)?;
        if !hello_ack.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            bail!(
                "SYNC_HELLO rejected: {}",
                hello_ack
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown")
            );
        }

        if let Some(seq) = hello_ack.get("seq").and_then(|v| v.as_u64()) {
            self.peer_last_remote_seq
                .lock()
                .await
                .insert(peer_id.to_string(), seq);
            let mut store = self.store.lock().await;
            store
                .state_mut()
                .peer_last_remote_seq
                .insert(peer_id.to_string(), seq);
            let _ = store.save_state();
        }
        if let Some(dp_val) = hello_ack.get("deltaPatch") {
            if let Ok(dp) = serde_json::from_value::<SyncPatch>(dp_val.clone()) {
                if !dp.is_empty() {
                    self.apply_incoming_patch(peer_id, &dp).await;
                    let store = self.store.lock().await;
                    state_hashes = Self::compute_hashes_locked(&store);
                }
            }
        }
        if let Some(rfh) = hello_ack.get("localFilesHash").and_then(|v| v.as_str()) {
            self.sync_peer_local_files(peer_id, relay_hint, rfh).await;
        }
        {
            let mut store = self.store.lock().await;
            if let Some(p) = store.state_mut().devices.get_mut(peer_id) {
                let now = now_ms();
                if let Some(r) = hello_ack.get("relayUrl").and_then(|v| v.as_str()) {
                    if !r.is_empty() && r != p.relay_url {
                        p.relay_url = r.to_string();
                        p.relay_updated_at = now.max(p.relay_updated_at + 1);
                    }
                }
                p.last_seen_at = now;
                let _ = store.save_state();
            }
        }

        // Fast path: identical root hash -> DONE in 1 RTT!
        if hello_ack
            .get("rootHash")
            .and_then(|v| v.as_str())
            .is_some_and(|h| h == state_hashes.root_hash)
        {
            self.record_peer_converged_books(peer_id, None).await;
            self.purge_fully_acked_deletions(Some(peer_id)).await;
            self.spawn_missing_assets_from_peer(peer_id).await;
            return Ok(());
        }

        // 2. Targeted SYNC_RECONCILE
        let peer_hashes: Option<CollectionHashes> = hello_ack
            .get("hashes")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        if peer_hashes
            .as_ref()
            .is_some_and(|ph| ph.books == state_hashes.hashes.books)
        {
            self.record_peer_converged_books(peer_id, None).await;
        }

        let mut req = json!({
            "type": "SYNC_RECONCILE",
            "v": PROTOCOL_VERSION,
        });
        {
            let store = self.store.lock().await;
            let s = store.state();
            if peer_hashes
                .as_ref()
                .map(|ph| ph.devices != state_hashes.hashes.devices)
                .unwrap_or(true)
            {
                let devs: Vec<WireDevice> = s.devices.values().map(WireDevice::from).collect();
                req["devices"] = serde_json::to_value(devs)?;
            }
            if peer_hashes
                .as_ref()
                .map(|ph| ph.themes != state_hashes.hashes.themes)
                .unwrap_or(true)
            {
                let th: Vec<&ThemeRecord> = s.themes.values().collect();
                req["themes"] = serde_json::to_value(th)?;
            }
            if peer_hashes
                .as_ref()
                .map(|ph| ph.fonts != state_hashes.hashes.fonts)
                .unwrap_or(true)
            {
                let fo: Vec<&FontRecord> = s.fonts.values().collect();
                req["fonts"] = serde_json::to_value(fo)?;
            }
            if peer_hashes
                .as_ref()
                .map(|ph| ph.group_config != state_hashes.hashes.group_config)
                .unwrap_or(true)
            {
                req["groupConfig"] = serde_json::to_value(&s.group_config)?;
            }
            if peer_hashes
                .as_ref()
                .map(|ph| ph.settings != state_hashes.hashes.settings)
                .unwrap_or(true)
            {
                let hlcs: HashMap<&String, &Hlc> = s
                    .device_settings
                    .iter()
                    .map(|(k, v)| (k, &v.hlc))
                    .collect();
                req["settingsHlcs"] = serde_json::to_value(hlcs)?;
            }
            if peer_hashes
                .as_ref()
                .map(|ph| ph.books != state_hashes.hashes.books)
                .unwrap_or(true)
            {
                req["bookHashes"] = serde_json::to_value(&state_hashes.per_book_hashes)?;
            }
        }

        let (rec_resp, _) = self
            .send_rpc(peer_id, relay_hint, &req.to_string(), &[], MAX_RPC_BODY_BYTES)
            .await?;
        let rec_ack: Value = serde_json::from_str(&rec_resp)?;
        if !rec_ack.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            bail!("SYNC_RECONCILE failed");
        }

        // 3. Apply incoming patch (defer purge until after step 4 push)
        let mut rec_patch_book_hashes: HashSet<String> = HashSet::new();
        if let Some(patch_val) = rec_ack.get("patch") {
            if let Ok(patch) = serde_json::from_value::<SyncPatch>(patch_val.clone()) {
                for b in &patch.books {
                    rec_patch_book_hashes.insert(b.content_hash.clone());
                }
                if !patch.is_empty() {
                    self.apply_incoming_patch_inner(peer_id, &patch, true, None)
                        .await;
                }
            }
        }

        // 4. Send back requested books & settings
        let need_books: Vec<String> = rec_ack
            .get("needBooks")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let need_settings: Vec<String> = rec_ack
            .get("needSettings")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        if !need_books.is_empty() || !need_settings.is_empty() {
            let (push_patch, gw_purged_hashes) = {
                let store = self.store.lock().await;
                let s = store.state();
                let peer_is_active_gateway = s
                    .devices
                    .get(peer_id)
                    .is_some_and(|d| d.is_active() && d.is_gateway);
                let mut active_ids: Vec<String> = s
                    .devices
                    .values()
                    .filter(|d| d.is_active())
                    .map(|d| d.device_id.clone())
                    .collect();
                if !active_ids.iter().any(|id| id == &self.endpoint_id) {
                    active_ids.push(self.endpoint_id.clone());
                }
                let mut p = SyncPatch::default();
                let mut gw_purged = Vec::new();
                for ch in &need_books {
                    if let Some(b) = s.books.get(ch) {
                        if peer_is_active_gateway
                            && !rec_patch_book_hashes.contains(ch)
                            && can_purge_deleted_book(b, &active_ids)
                        {
                            gw_purged.push(ch.clone());
                        }
                        p.books.push(WireBookMeta::from(b));
                    }
                    for pos in s.positions.values().filter(|pos| &pos.content_hash == ch) {
                        p.positions.push(pos.clone());
                    }
                    for bm in s.bookmarks.values().filter(|bm| &bm.content_hash == ch) {
                        p.bookmarks.push(bm.clone());
                    }
                }
                for dev_id in &need_settings {
                    if let Some(ds) = s.device_settings.get(dev_id) {
                        p.device_settings.push(ds.clone());
                    }
                }
                (p, gw_purged)
            };

            if !push_patch.is_empty() {
                let mut body = serde_json::to_value(&push_patch)?;
                body["type"] = json!("SYNC_PATCH");
                body["v"] = json!(PROTOCOL_VERSION);
                let _ = self
                    .send_rpc(peer_id, relay_hint, &body.to_string(), &[], MAX_RPC_BODY_BYTES)
                    .await?;
                if !push_patch.books.is_empty() {
                    self.record_full_ack_delivered_to_peer(peer_id, &push_patch.books)
                        .await;
                }
            }
            if !gw_purged_hashes.is_empty() {
                self.record_unreachable_gw_peers_delivered(&gw_purged_hashes)
                    .await;
            }
        }

        self.purge_fully_acked_deletions(Some(peer_id)).await;
        self.spawn_missing_assets_from_peer(peer_id).await;
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Universal Incoming Patch Merger & Hub Forwarder (All 7 Entities)
    // -------------------------------------------------------------------------

    async fn apply_incoming_patch(
        self: &Arc<Self>,
        source_peer_id: &str,
        patch: &SyncPatch,
    ) {
        self.apply_incoming_patch_inner(source_peer_id, patch, false, None)
            .await;
    }

    async fn apply_incoming_patch_inner(
        self: &Arc<Self>,
        source_peer_id: &str,
        patch: &SyncPatch,
        defer_purge: bool,
        reply_after_persist: Option<ReplySink>,
    ) {
        if patch.is_empty() {
            if let Some(send) = reply_after_persist {
                Self::reply(send, &json!({ "ok": true, "v": PROTOCOL_VERSION }), &[]).await;
            }
            return;
        }

        let mut forward_patch = SyncPatch::default();
        let mut acked_books_for_source: Vec<WireBookMeta> = Vec::new();
        let mut covers_to_fetch = Vec::new();
        let mut files_to_fetch = Vec::new();
        let mut fonts_to_fetch = Vec::new();
        let mut deleted_any = false;
        let mut self_was_removed = false;
        let mut newly_added_peers = Vec::new();
        let mut newly_removed_peers = Vec::new();

        {
            let mut store = self.store.lock().await;
            let now = now_ms();
            let mut state_dirty = false;

            // 1. Devices
            for remote_dev in &patch.devices {
                if remote_dev.device_id.is_empty() {
                    continue;
                }
                let local = store.state().devices.get(&remote_dev.device_id);
                let was_active = local.is_some_and(|d| d.is_active());
                let (merged, changed) = merge_device_record(local, remote_dev);
                if changed {
                    let is_active = merged.is_active();
                    if merged.device_id == self.endpoint_id {
                        store.state_mut().device_name = merged.name.clone();
                        if was_active && !is_active {
                            self_was_removed = true;
                        }
                    } else if !was_active && is_active {
                        newly_added_peers.push(merged.device_id.clone());
                    } else if was_active && !is_active {
                        newly_removed_peers.push(merged.device_id.clone());
                    }
                    forward_patch.devices.push(WireDevice::from(&merged));
                    store
                        .state_mut()
                        .devices
                        .insert(merged.device_id.clone(), merged);
                    state_dirty = true;
                }
            }

            let mut active_ids: Vec<String> = store
                .state()
                .devices
                .values()
                .filter(|d| d.is_active())
                .map(|d| d.device_id.clone())
                .collect();
            if !active_ids.iter().any(|id| id == &self.endpoint_id) {
                active_ids.push(self.endpoint_id.clone());
            }

            // 2. Book Metadata
            for remote_book in &patch.books {
                if remote_book.content_hash.is_empty() {
                    continue;
                }
                let has_cover = store.has_cover_on_disk(&remote_book.content_hash);
                let local = store.state().books.get(&remote_book.content_hash);
                let remote_ds = normalize_delete_state(remote_book.delete_state.as_ref());
                let remote_purge_ready = remote_ds.as_ref().is_some_and(|ds| {
                    ds.proposed_at > 0
                        && ds.proposed_at > ds.cancelled_at
                        && !active_ids.is_empty()
                        && active_ids
                            .iter()
                            .all(|id| id == &ds.proposed_by || ds.acked_by.iter().any(|a| a == id))
                        && active_ids
                            .iter()
                            .all(|id| ds.confirmed_by.iter().any(|c| c == id))
                });
                // Never resurrect a book already confirmed for purge by every active device
                if local.is_none() && remote_purge_ready {
                    continue;
                }

                let mut outcome = merge_remote_book_meta(
                    local,
                    remote_book,
                    &self.endpoint_id,
                    now,
                    has_cover,
                );

                if remote_purge_ready
                    && !source_peer_id.is_empty()
                    && !outcome
                        .book
                        .full_ack_delivered_to
                        .iter()
                        .any(|id| id == source_peer_id)
                {
                    outcome
                        .book
                        .full_ack_delivered_to
                        .push(source_peer_id.to_string());
                    outcome.changed = true;
                }

                if outcome.should_delete {
                    info!(
                        "Honoring delete request for \"{}\" ({})",
                        outcome.book.title, outcome.book.content_hash
                    );
                    if let Err(e) = store.delete_book_file(&outcome.book.content_hash) {
                        warn!("Failed to delete book file {}: {e}", outcome.book.content_hash);
                    }
                    if let Err(e) = store.delete_cover_file(&outcome.book.content_hash) {
                        warn!(
                            "Failed to delete cover file {}: {e}",
                            outcome.book.content_hash
                        );
                    }
                    deleted_any = true;
                }

                if outcome.needs_cover {
                    covers_to_fetch.push(outcome.book.content_hash.clone());
                }
                if outcome.needs_file {
                    files_to_fetch.push(outcome.book.content_hash.clone());
                }
                if outcome.ack_added {
                    acked_books_for_source.push(WireBookMeta::from(&outcome.book));
                }

                if outcome.changed {
                    forward_patch.books.push(WireBookMeta::from(&outcome.book));
                    store
                        .state_mut()
                        .books
                        .insert(outcome.book.content_hash.clone(), outcome.book);
                    state_dirty = true;
                }
            }

            // 3. Positions (ignore orphans for purged/non-existent books)
            for remote_pos in &patch.positions {
                if remote_pos.content_hash.is_empty()
                    || remote_pos.device_id.is_empty()
                    || remote_pos.cfi.is_empty()
                    || !store.state().books.contains_key(&remote_pos.content_hash)
                {
                    continue;
                }
                let key = remote_pos.key();
                let local = store.state().positions.get(&key);
                let (merged, changed) = merge_position_record(local, remote_pos);
                if changed {
                    forward_patch.positions.push(merged.clone());
                    store.state_mut().positions.insert(key, merged);
                    state_dirty = true;
                }
            }

            // 4. Bookmarks (ignore orphans for purged/non-existent books)
            for remote_bm in &patch.bookmarks {
                if remote_bm.content_hash.is_empty()
                    || remote_bm.cfi.is_empty()
                    || !store.state().books.contains_key(&remote_bm.content_hash)
                {
                    continue;
                }
                let key = remote_bm.key();
                let local = store.state().bookmarks.get(&key);
                let (merged, changed) = merge_bookmark_record(local, remote_bm);
                if changed {
                    forward_patch.bookmarks.push(merged.clone());
                    store.state_mut().bookmarks.insert(key, merged);
                    state_dirty = true;
                }
            }

            // 5. Shared Custom Themes
            for remote_theme in &patch.themes {
                if remote_theme.id.is_empty() {
                    continue;
                }
                let local = store.state().themes.get(&remote_theme.id);
                let (merged, changed) = merge_theme_record(local, remote_theme);
                if changed {
                    forward_patch.themes.push(merged.clone());
                    store
                        .state_mut()
                        .themes
                        .insert(merged.id.clone(), merged);
                    state_dirty = true;
                }
            }

            // 6. Shared Custom Fonts
            for remote_font in &patch.fonts {
                if remote_font.id.is_empty() {
                    continue;
                }
                let local = store.state().fonts.get(&remote_font.id);
                let (merged, changed) = merge_font_record(local, remote_font);
                let check_hash = if !merged.deleted && !merged.blob_hash.is_empty() {
                    Some(merged.blob_hash.clone())
                } else {
                    None
                };
                if changed {
                    forward_patch.fonts.push(merged.clone());
                    store
                        .state_mut()
                        .fonts
                        .insert(merged.id.clone(), merged);
                    state_dirty = true;
                }
                if let Some(bh) = check_hash {
                    if !store.has_font_on_disk(&bh) {
                        fonts_to_fetch.push(bh);
                    }
                }
            }

            // 7. Per-Device Reader Settings
            for remote_ds in &patch.device_settings {
                if remote_ds.device_id.is_empty() {
                    continue;
                }
                let local = store.state().device_settings.get(&remote_ds.device_id);
                let (merged, changed) = merge_device_settings_record(local, remote_ds);
                if changed {
                    forward_patch.device_settings.push(merged.clone());
                    store
                        .state_mut()
                        .device_settings
                        .insert(merged.device_id.clone(), merged);
                    state_dirty = true;
                }
            }

            // 8. Group Sync Config (e.g. shared STUN servers)
            if let Some(ref remote_gc) = patch.group_config {
                let local = store.state().group_config.as_ref();
                let (merged, changed) = merge_group_config(local, remote_gc);
                if changed {
                    forward_patch.group_config = Some(merged.clone());
                    store.state_mut().group_config = Some(merged);
                    state_dirty = true;
                }
            }

            if state_dirty {
                if let Err(e) = store.save_state() {
                    warn!("Failed to save gateway state: {e}");
                }
            }
        }

        if let Some(send) = reply_after_persist {
            Self::reply(send, &json!({ "ok": true, "v": PROTOCOL_VERSION }), &[]).await;
        }

        if self_was_removed {
            warn!("Gateway was removed from the sync group by another peer; disconnecting peers");
            let all_peer_ids: Vec<String> = {
                let store = self.store.lock().await;
                store
                    .state()
                    .devices
                    .keys()
                    .filter(|id| id.as_str() != self.endpoint_id)
                    .cloned()
                    .collect()
            };
            for pid in all_peer_ids {
                self.disconnect_peer(&pid).await;
            }
            return;
        }

        for peer_id in newly_removed_peers {
            self.peer_available_files.lock().await.remove(&peer_id);
            self.disconnect_peer(&peer_id).await;
            info!("Removed peer from roster: {peer_id}");
        }

        if deleted_any {
            self.broadcast_available_files().await;
        }

        covers_to_fetch.sort();
        covers_to_fetch.dedup();
        fonts_to_fetch.sort();
        fonts_to_fetch.dedup();

        // Prefetch small cover/font assets before forwarding metadata to other peers so
        // their immediate GET_COVER/GET_FONT requests succeed on the first try.
        if !forward_patch.is_empty()
            && !source_peer_id.is_empty()
            && (!covers_to_fetch.is_empty() || !fonts_to_fetch.is_empty())
        {
            let mut handles = Vec::with_capacity(covers_to_fetch.len() + fonts_to_fetch.len());
            for content_hash in covers_to_fetch.drain(..) {
                let gw = Arc::clone(self);
                let pid = source_peer_id.to_string();
                handles.push(tokio::spawn(async move {
                    gw.fetch_cover_from_peer(&pid, &content_hash).await;
                }));
            }
            for blob_hash in fonts_to_fetch.drain(..) {
                let gw = Arc::clone(self);
                let pid = source_peer_id.to_string();
                handles.push(tokio::spawn(async move {
                    gw.fetch_font_from_peer(&pid, &blob_hash).await;
                }));
            }
            let _ = tokio::time::timeout(Duration::from_secs(3), async move {
                for h in handles {
                    let _ = h.await;
                }
            })
            .await;
        }

        if !forward_patch.is_empty() {
            self.forward_patch_to_other_peers(source_peer_id, &forward_patch)
                .await;
        }

        if !acked_books_for_source.is_empty() && !source_peer_id.is_empty() {
            let ack_patch = SyncPatch {
                books: acked_books_for_source,
                ..Default::default()
            };
            self.push_patch_to_peer_and_wait(source_peer_id, &ack_patch)
                .await;
        }

        if !defer_purge {
            self.purge_fully_acked_deletions(Some(source_peer_id)).await;
        }

        for peer_id in newly_added_peers {
            info!("Discovered new peer via device sync: {peer_id}");
            let gw = Arc::clone(self);
            tokio::spawn(async move {
                gw.sync_with_peer(&peer_id).await;
            });
        }

        for content_hash in covers_to_fetch {
            let gw = Arc::clone(self);
            let pid = source_peer_id.to_string();
            tokio::spawn(async move {
                gw.fetch_cover_from_peer(&pid, &content_hash).await;
            });
        }

        for blob_hash in fonts_to_fetch {
            let gw = Arc::clone(self);
            let pid = source_peer_id.to_string();
            tokio::spawn(async move {
                gw.fetch_font_from_peer(&pid, &blob_hash).await;
            });
        }

        for content_hash in files_to_fetch {
            let gw = Arc::clone(self);
            let pid = source_peer_id.to_string();
            tokio::spawn(async move {
                gw.download_book_if_needed(Some(&pid), &content_hash).await;
            });
        }
    }

    async fn push_patch_to_peer_and_wait(
        self: &Arc<Self>,
        peer_id: &str,
        patch: &SyncPatch,
    ) -> bool {
        if patch.is_empty() || peer_id.is_empty() || peer_id == self.endpoint_id {
            return false;
        }
        if !self.is_peer_connected(peer_id).await {
            return false;
        }
        let relay = {
            let store = self.store.lock().await;
            store
                .state()
                .devices
                .get(peer_id)
                .filter(|d| d.is_active())
                .map(|d| d.relay_url.clone())
        };
        let Some(relay_url) = relay else {
            return false;
        };
        let Ok(mut body_val) = serde_json::to_value(patch) else {
            return false;
        };
        body_val["type"] = json!("SYNC_PATCH");
        body_val["v"] = json!(PROTOCOL_VERSION);
        let relay_opt = if relay_url.is_empty() {
            None
        } else {
            Some(relay_url.as_str())
        };
        self.send_rpc(peer_id, relay_opt, &body_val.to_string(), &[], MAX_RPC_BODY_BYTES)
            .await
            .is_ok()
    }

    fn is_wire_book_purge_ready(wb: &WireBookMeta, active_ids: &[String]) -> bool {
        let Some(ds) = normalize_delete_state(wb.delete_state.as_ref()) else {
            return false;
        };
        if ds.proposed_at == 0 || ds.proposed_at <= ds.cancelled_at || active_ids.is_empty() {
            return false;
        }
        active_ids
            .iter()
            .all(|id| id == &ds.proposed_by || ds.acked_by.iter().any(|a| a == id))
            && active_ids
                .iter()
                .all(|id| ds.confirmed_by.iter().any(|c| c == id))
    }

    async fn record_full_ack_delivered_to_peer(&self, peer_id: &str, sent_books: &[WireBookMeta]) {
        if peer_id.is_empty() || sent_books.is_empty() {
            return;
        }
        let mut store = self.store.lock().await;
        let mut active_ids: Vec<String> = store
            .state()
            .devices
            .values()
            .filter(|d| d.is_active())
            .map(|d| d.device_id.clone())
            .collect();
        if !active_ids.iter().any(|id| id == &self.endpoint_id) {
            active_ids.push(self.endpoint_id.clone());
        }
        let mut dirty = false;
        for wb in sent_books {
            if !Self::is_wire_book_purge_ready(wb, &active_ids) {
                continue;
            }
            let sent_key = wb
                .delete_state
                .as_ref()
                .map(|ds| (ds.proposed_by.as_str(), ds.proposed_at));
            if let Some(book) = store.state_mut().books.get_mut(&wb.content_hash) {
                let cur_key = book
                    .delete_state
                    .as_ref()
                    .map(|ds| (ds.proposed_by.as_str(), ds.proposed_at));
                if cur_key == sent_key
                    && can_purge_deleted_book(book, &active_ids)
                    && !book.full_ack_delivered_to.iter().any(|id| id == peer_id)
                {
                    book.full_ack_delivered_to.push(peer_id.to_string());
                    dirty = true;
                }
            }
        }
        if dirty {
            let _ = store.save_state();
        }
    }

    async fn record_peer_converged_books(&self, peer_id: &str, content_hashes: Option<&[String]>) {
        if peer_id.is_empty() {
            return;
        }
        let mut store = self.store.lock().await;
        let mut active_ids: Vec<String> = store
            .state()
            .devices
            .values()
            .filter(|d| d.is_active())
            .map(|d| d.device_id.clone())
            .collect();
        if !active_ids.iter().any(|id| id == &self.endpoint_id) {
            active_ids.push(self.endpoint_id.clone());
        }
        let filter: Option<HashSet<&str>> =
            content_hashes.map(|list| list.iter().map(|s| s.as_str()).collect());
        let mut dirty = false;
        for (ch, book) in store.state_mut().books.iter_mut() {
            if let Some(ref f) = filter {
                if !f.contains(ch.as_str()) {
                    continue;
                }
            }
            if can_purge_deleted_book(book, &active_ids)
                && !book.full_ack_delivered_to.iter().any(|id| id == peer_id)
            {
                book.full_ack_delivered_to.push(peer_id.to_string());
                dirty = true;
            }
        }
        if dirty {
            let _ = store.save_state();
        }
    }

    /// When another active gateway (already in `confirmed_by`) has already purged a book,
    /// mark unreachable GW-Sync-only peers (empty relay_url and not connected to this gateway via WS)
    /// as delivered, since the other gateway only purged after delivering to them.
    async fn record_unreachable_gw_peers_delivered(&self, content_hashes: &[String]) {
        if content_hashes.is_empty() {
            return;
        }
        let connected_ws: HashSet<String> = self
            .ws_peers
            .lock()
            .await
            .iter()
            .filter(|(_, c)| !c.is_closed())
            .map(|(id, _)| id.clone())
            .collect();
        let mut store = self.store.lock().await;
        let mut active_ids: Vec<String> = store
            .state()
            .devices
            .values()
            .filter(|d| d.is_active())
            .map(|d| d.device_id.clone())
            .collect();
        if !active_ids.iter().any(|id| id == &self.endpoint_id) {
            active_ids.push(self.endpoint_id.clone());
        }
        let unreachable_gw_only_peers: Vec<String> = store
            .state()
            .devices
            .values()
            .filter(|d| {
                d.is_active()
                    && !d.is_gateway
                    && d.device_id != self.endpoint_id
                    && d.relay_url.is_empty()
                    && !connected_ws.contains(&d.device_id)
            })
            .map(|d| d.device_id.clone())
            .collect();
        if unreachable_gw_only_peers.is_empty() {
            return;
        }
        let mut dirty = false;
        for ch in content_hashes {
            if let Some(book) = store.state_mut().books.get_mut(ch) {
                if !can_purge_deleted_book(book, &active_ids) {
                    continue;
                }
                for pid in &unreachable_gw_only_peers {
                    if !book.full_ack_delivered_to.iter().any(|id| id == pid) {
                        book.full_ack_delivered_to.push(pid.clone());
                        dirty = true;
                    }
                }
            }
        }
        if dirty {
            let _ = store.save_state();
        }
    }

    async fn purge_fully_acked_deletions(self: &Arc<Self>, source_peer_id: Option<&str>) {
        // Phase 1 -> Phase 2: once every active device has acked deletion, add self to confirmed_by
        let (active_ids, other_active_peers, books_to_push) = {
            let mut store = self.store.lock().await;
            let mut active_ids: Vec<String> = store
                .state()
                .devices
                .values()
                .filter(|d| d.is_active())
                .map(|d| d.device_id.clone())
                .collect();
            if !active_ids.iter().any(|id| id == &self.endpoint_id) {
                active_ids.push(self.endpoint_id.clone());
            }
            let other_active: Vec<String> = active_ids
                .iter()
                .filter(|id| id.as_str() != self.endpoint_id)
                .cloned()
                .collect();

            let mut dirty = false;
            let mut to_push: Vec<WireBookMeta> = Vec::new();
            for book in store.state_mut().books.values_mut() {
                if !are_all_devices_delete_acked(book, &active_ids) {
                    continue;
                }
                let Some(ds) = book.delete_state.clone() else {
                    continue;
                };
                if !ds.confirmed_by.iter().any(|id| id == &self.endpoint_id) {
                    let mut conf = ds.confirmed_by.clone();
                    conf.push(self.endpoint_id.clone());
                    book.delete_state = normalize_delete_state(Some(&DeleteState {
                        proposed_by: ds.proposed_by,
                        proposed_at: ds.proposed_at,
                        cancelled_at: ds.cancelled_at,
                        acked_by: ds.acked_by,
                        confirmed_by: conf,
                    }));
                    dirty = true;
                    to_push.push(WireBookMeta::from(&*book));
                } else if can_purge_deleted_book(book, &active_ids)
                    && other_active
                        .iter()
                        .any(|id| !book.full_ack_delivered_to.iter().any(|d| d == id))
                {
                    to_push.push(WireBookMeta::from(&*book));
                }
            }
            if dirty {
                let _ = store.save_state();
            }
            (active_ids, other_active, to_push)
        };

        // Push phase-2 confirmations to all connected active peers (including source_peer_id) and await delivery
        if !books_to_push.is_empty() {
            let push_patch = SyncPatch {
                books: books_to_push.clone(),
                ..Default::default()
            };
            self.record_change_log(&push_patch).await;

            let mut target_peers = other_active_peers.clone();
            if let Some(src) = source_peer_id {
                if !src.is_empty()
                    && src != self.endpoint_id
                    && !target_peers.iter().any(|id| id == src)
                {
                    target_peers.push(src.to_string());
                }
            }
            for pid in target_peers {
                if self.push_patch_to_peer_and_wait(&pid, &push_patch).await {
                    self.record_full_ack_delivered_to_peer(&pid, &books_to_push)
                        .await;
                }
            }
        }

        // Phase 2 -> Purge: delete tombstone only after every active device confirmed
        // AND every other active peer has received the fully-confirmed state.
        let mut store = self.store.lock().await;
        let to_purge: Vec<(String, String)> = store
            .state()
            .books
            .values()
            .filter(|b| {
                can_purge_deleted_book(b, &active_ids)
                    && other_active_peers
                        .iter()
                        .all(|id| b.full_ack_delivered_to.iter().any(|d| d == id))
            })
            .map(|b| (b.content_hash.clone(), b.title.clone()))
            .collect();

        if to_purge.is_empty() {
            return;
        }

        for (hash, title) in &to_purge {
            let _ = store.delete_book_file(hash);
            let _ = store.delete_cover_file(hash);
            store.state_mut().books.remove(hash);
            store
                .state_mut()
                .positions
                .retain(|_, p| p.content_hash != *hash);
            store
                .state_mut()
                .bookmarks
                .retain(|_, bm| bm.content_hash != *hash);
            info!("Purged fully-acked deleted book \"{title}\" ({hash})");
        }
        let _ = store.save_state();
    }

    async fn forward_patch_to_other_peers(
        self: &Arc<Self>,
        exclude_peer_id: &str,
        patch: &SyncPatch,
    ) {
        self.record_change_log(patch).await;
        let peers: Vec<DeviceRecord> = {
            let store = self.store.lock().await;
            store
                .state()
                .devices
                .values()
                .filter(|d| {
                    d.is_active()
                        && d.device_id != self.endpoint_id
                        && d.device_id != exclude_peer_id
                })
                .cloned()
                .collect()
        };

        let Ok(mut body_val) = serde_json::to_value(patch) else {
            return;
        };
        body_val["type"] = json!("SYNC_PATCH");
        body_val["v"] = json!(PROTOCOL_VERSION);
        let payload = body_val.to_string();

        for peer in peers {
            if !self.is_peer_connected(&peer.device_id).await {
                continue;
            }
            let gw = Arc::clone(self);
            let body_str = payload.clone();
            tokio::spawn(async move {
                let relay = if peer.relay_url.is_empty() {
                    None
                } else {
                    Some(peer.relay_url.as_str())
                };
                let _ = gw
                    .send_rpc(&peer.device_id, relay, &body_str, &[], MAX_RPC_BODY_BYTES)
                    .await;
            });
        }
    }

    // -------------------------------------------------------------------------
    // Lazy Binary Asset Fetching (Covers, Fonts, Books)
    // -------------------------------------------------------------------------

    async fn spawn_missing_assets_from_peer(self: &Arc<Self>, peer_id: &str) {
        let (missing_covers, missing_fonts) = {
            let store = self.store.lock().await;
            let mut covers = Vec::new();
            for b in store.state().books.values() {
                if b.hidden_locally {
                    continue;
                }
                if let Some(ref ch) = b.cover_hash {
                    if ch.is_empty() {
                        continue;
                    }
                    let has_disk = store.has_cover_on_disk(&b.content_hash);
                    let disk_hash = if has_disk {
                        b.cover_file_hash.as_deref().or(Some(ch.as_str()))
                    } else {
                        None
                    };
                    if !has_disk || disk_hash != Some(ch.as_str()) {
                        covers.push(b.content_hash.clone());
                    }
                }
            }
            let mut fonts = Vec::new();
            for f in store.state().fonts.values() {
                if !f.deleted && !f.blob_hash.is_empty() && !store.has_font_on_disk(&f.blob_hash) {
                    fonts.push(f.blob_hash.clone());
                }
            }
            fonts.sort();
            fonts.dedup();
            (covers, fonts)
        };

        for content_hash in missing_covers {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                gw.fetch_cover_from_peer(&pid, &content_hash).await;
            });
        }
        for blob_hash in missing_fonts {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                gw.fetch_font_from_peer(&pid, &blob_hash).await;
            });
        }
    }

    async fn fetch_cover_from_peer(self: &Arc<Self>, peer_id: &str, content_hash: &str) {
        let relay = {
            let store = self.store.lock().await;
            store
                .state()
                .devices
                .get(peer_id)
                .map(|p| p.relay_url.clone())
                .unwrap_or_default()
        };
        let relay_opt = if relay.is_empty() {
            None
        } else {
            Some(relay.as_str())
        };

        let Ok((resp_header, bytes)) = self
            .send_rpc(
                peer_id,
                relay_opt,
                &json!({
                    "type": "GET_COVER",
                    "v": PROTOCOL_VERSION,
                    "contentHash": content_hash,
                })
                .to_string(),
                &[],
                MAX_RPC_BODY_BYTES,
            )
            .await
        else {
            return;
        };

        let Ok(header) = serde_json::from_str::<Value>(&resp_header) else {
            return;
        };
        if !header.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) || bytes.is_empty() {
            return;
        }

        let mut forwarded_book: Option<WireBookMeta> = None;
        {
            let mut store = self.store.lock().await;
            let fetched_hash = header
                .get("coverHash")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            let fetched_hlc = header
                .get("coverHlc")
                .and_then(|v| serde_json::from_value::<Hlc>(v.clone()).ok());
            let is_stale_cover = store.state().books.get(content_hash).is_none_or(|book| {
                fetched_hlc
                    .as_ref()
                    .is_some_and(|h| hlc_compare(Some(h), Some(&book.cover_hlc)) == Ordering::Less)
                    && book.cover_hash != fetched_hash
            });
            if is_stale_cover {
                return;
            }
            if let Err(e) = store.write_cover_file(content_hash, &bytes) {
                warn!("Failed to write cover for {content_hash}: {e}");
                return;
            }
            if let Some(book) = store.state_mut().books.get_mut(content_hash) {
                book.cover_file_hash = fetched_hash.clone().or_else(|| book.cover_hash.clone());
                book.cover_mime_type = header
                    .get("mimeType")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let mut meta_changed = false;
                if let Some(hlc) = fetched_hlc {
                    let ord = hlc_compare(Some(&hlc), Some(&book.cover_hlc));
                    if ord == Ordering::Greater {
                        book.cover_hash = fetched_hash.or_else(|| book.cover_hash.clone());
                        book.cover_hlc = hlc;
                        meta_changed = true;
                    } else if ord == Ordering::Equal && book.cover_hash.is_none() && fetched_hash.is_some() {
                        book.cover_hash = fetched_hash;
                        meta_changed = true;
                    }
                } else if book.cover_hash.is_none() && fetched_hash.is_some() {
                    book.cover_hash = fetched_hash;
                    meta_changed = true;
                }
                if meta_changed {
                    forwarded_book = Some(WireBookMeta::from(&*book));
                }
                let _ = store.save_state();
            }
        }
        if let Some(wb) = forwarded_book {
            self.forward_patch_to_other_peers(
                peer_id,
                &SyncPatch {
                    books: vec![wb],
                    ..Default::default()
                },
            )
            .await;
        }
    }

    async fn fetch_font_from_peer(self: &Arc<Self>, peer_id: &str, blob_hash: &str) {
        let relay = {
            let store = self.store.lock().await;
            if store.has_font_on_disk(blob_hash) {
                return;
            }
            store
                .state()
                .devices
                .get(peer_id)
                .map(|p| p.relay_url.clone())
                .unwrap_or_default()
        };
        let relay_opt = if relay.is_empty() {
            None
        } else {
            Some(relay.as_str())
        };

        let Ok((resp_header, bytes)) = self
            .send_rpc(
                peer_id,
                relay_opt,
                &json!({
                    "type": "GET_FONT",
                    "v": PROTOCOL_VERSION,
                    "blobHash": blob_hash,
                })
                .to_string(),
                &[],
                MAX_RPC_BODY_BYTES,
            )
            .await
        else {
            return;
        };

        let Ok(header) = serde_json::from_str::<Value>(&resp_header) else {
            return;
        };
        if !header.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) || bytes.is_empty() {
            return;
        }

        let actual_hash = sha256_hex(&bytes);
        if actual_hash != blob_hash {
            warn!("Font blob SHA-256 mismatch for {blob_hash} (got {actual_hash})");
            return;
        }

        let store = self.store.lock().await;
        if let Err(e) = store.write_font_file(blob_hash, &bytes) {
            warn!("Failed to write font blob {blob_hash}: {e}");
        } else {
            info!("Cached font blob {blob_hash} ({} bytes)", fmt_bytes(bytes.len()));
        }
    }

    async fn download_book_if_needed(
        self: &Arc<Self>,
        preferred_peer: Option<&str>,
        content_hash: &str,
    ) {
        {
            let store = self.store.lock().await;
            match store.state().books.get(content_hash) {
                Some(b) if !b.has_file && !b.hidden_locally => {}
                _ => return,
            }
        }

        {
            let mut dl = self.downloading_books.lock().await;
            if !dl.insert(content_hash.to_string()) {
                return;
            }
        }

        let downloaded = self
            .download_book_inner(preferred_peer, content_hash)
            .await;

        self.downloading_books.lock().await.remove(content_hash);

        if downloaded {
            self.broadcast_available_files().await;
        }
    }

    async fn download_book_inner(
        self: &Arc<Self>,
        preferred_peer: Option<&str>,
        content_hash: &str,
    ) -> bool {
        let peers: Vec<DeviceRecord> = {
            let store = self.store.lock().await;
            store
                .state()
                .devices
                .values()
                .filter(|d| d.is_active() && d.device_id != self.endpoint_id)
                .cloned()
                .collect()
        };

        let avail = self.peer_available_files.lock().await.clone();

        let mut ordered = Vec::new();
        if let Some(pref) = preferred_peer {
            if let Some(p) = peers.iter().find(|p| p.device_id == pref) {
                ordered.push(p.clone());
            }
        }
        for p in &peers {
            if ordered.iter().any(|x| x.device_id == p.device_id) {
                continue;
            }
            if avail
                .get(&p.device_id)
                .is_some_and(|s| s.contains(content_hash))
            {
                ordered.push(p.clone());
            }
        }
        for p in &peers {
            if ordered.iter().any(|x| x.device_id == p.device_id) {
                continue;
            }
            if self.is_peer_connected(&p.device_id).await {
                ordered.push(p.clone());
            }
        }

        let part_path = {
            let store = self.store.lock().await;
            let Ok(p) = store.book_part_path(content_hash) else {
                return false;
            };
            p
        };

        for peer in ordered {
            let relay = if peer.relay_url.is_empty() {
                None
            } else {
                Some(peer.relay_url.as_str())
            };

            let existing_len = tokio::fs::metadata(&part_path)
                .await
                .map(|m| m.len() as usize)
                .unwrap_or(0);

            let req_header = json!({
                "type": "GET_BOOK",
                "v": PROTOCOL_VERSION,
                "contentHash": content_hash,
                "offset": existing_len,
            })
            .to_string();

            // Prefer active WebSocket transport (for GW-Sync-only browsers without Iroh),
            // otherwise stream directly over Iroh QUIC.
            let ws_conn = self.ws_peers.lock().await.get(&peer.device_id).cloned();
            let header = if let Some(ws) = ws_conn.filter(|w| !w.is_closed()) {
                let Ok((resp_header, resp_body)) =
                    ws.send_rpc(&req_header, &[], MAX_BLOB_BYTES).await
                else {
                    continue;
                };
                let Ok(header) = serde_json::from_str::<Value>(&resp_header) else {
                    continue;
                };
                if !header.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                    continue;
                }
                let resp_offset =
                    header.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                let append = resp_offset > 0 && resp_offset == existing_len;
                let mut file = match tokio::fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .append(append)
                    .truncate(!append)
                    .open(&part_path)
                    .await
                {
                    Ok(f) => f,
                    Err(e) => {
                        warn!("Failed to open part file {}: {e}", part_path.display());
                        return false;
                    }
                };
                if tokio::io::AsyncWriteExt::write_all(&mut file, &resp_body)
                    .await
                    .is_err()
                {
                    continue;
                }
                let _ = tokio::io::AsyncWriteExt::flush(&mut file).await;
                header
            } else {
                let Ok(conn) = self.get_or_connect(&peer.device_id, relay).await else {
                    continue;
                };
                let Ok((mut send, mut recv)) = conn.open_bi().await else {
                    continue;
                };
                if write_frame(&mut send, &req_header, &[]).await.is_err() {
                    continue;
                }
                let Ok((resp_header, resp_len)) = read_header_and_len(&mut recv).await else {
                    continue;
                };
                let Ok(header) = serde_json::from_str::<Value>(&resp_header) else {
                    continue;
                };
                if !header.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                    continue;
                }
                if resp_len > MAX_BLOB_BYTES {
                    continue;
                }

                let resp_offset =
                    header.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                let append = resp_offset > 0 && resp_offset == existing_len;

                let mut file = match tokio::fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .append(append)
                    .truncate(!append)
                    .open(&part_path)
                    .await
                {
                    Ok(f) => f,
                    Err(e) => {
                        warn!("Failed to open part file {}: {e}", part_path.display());
                        return false;
                    }
                };

                let mut buf = vec![0u8; 64 * 1024];
                let mut read_total = 0usize;
                let mut stream_ok = true;
                while read_total < resp_len {
                    let to_read = (resp_len - read_total).min(buf.len());
                    match recv.read(&mut buf[..to_read]).await {
                        Ok(Some(0)) => continue,
                        Ok(Some(n)) => {
                            if tokio::io::AsyncWriteExt::write_all(&mut file, &buf[..n])
                                .await
                                .is_err()
                            {
                                stream_ok = false;
                                break;
                            }
                            read_total += n;
                        }
                        _ => {
                            stream_ok = false;
                            break;
                        }
                    }
                }
                let _ = tokio::io::AsyncWriteExt::flush(&mut file).await;
                drop(file);

                if !stream_ok {
                    info!(
                        "Partial download saved for {content_hash} ({} bytes so far) from {}",
                        fmt_bytes(resp_offset + read_total),
                        peer.name
                    );
                    continue;
                }
                header
            };

            let Ok(bytes) = tokio::fs::read(&part_path).await else {
                continue;
            };
            let actual_hash = sha256_hex(&bytes);
            if actual_hash != content_hash {
                warn!(
                    "SHA-256 mismatch for book {content_hash} from {} (got {actual_hash}); discarding partial file",
                    peer.name
                );
                let _ = tokio::fs::remove_file(&part_path).await;
                continue;
            }

            let mut store = self.store.lock().await;
            let Some(book) = store.state().books.get(content_hash) else {
                let _ = tokio::fs::remove_file(&part_path).await;
                return false;
            };
            if book.hidden_locally {
                let _ = tokio::fs::remove_file(&part_path).await;
                return false;
            }

            let final_path = match store.book_path(content_hash) {
                Ok(p) => p,
                Err(_) => return false,
            };
            if let Err(e) = std::fs::rename(&part_path, &final_path) {
                warn!("Failed to finalize book file {content_hash}: {e}");
                return false;
            }

            if let Some(book) = store.state_mut().books.get_mut(content_hash) {
                if let Some(fname) = header.get("fileName").and_then(|v| v.as_str()) {
                    if !fname.is_empty() {
                        book.file_name = fname.to_string();
                    }
                }
                if let Some(mime) = header.get("mimeType").and_then(|v| v.as_str()) {
                    if !mime.is_empty() {
                        book.mime_type = mime.to_string();
                    }
                }
                book.file_size = bytes.len() as u64;
                book.has_file = true;
                info!(
                    "Downloaded book \"{}\" ({} bytes) from {}",
                    book.title,
                    fmt_bytes(bytes.len()),
                    peer.name
                );
            }
            let _ = store.save_state();
            return true;
        }

        false
    }

    async fn broadcast_available_files(self: &Arc<Self>) {
        let (local_files_hash, state_hashes, peers) = {
            let store = self.store.lock().await;
            let hashes = store.local_file_hashes();
            let fh = compute_local_files_hash(&hashes);
            let sh = Self::compute_hashes_locked(&store);
            let active: Vec<DeviceRecord> = store
                .state()
                .devices
                .values()
                .filter(|d| d.is_active() && d.device_id != self.endpoint_id)
                .cloned()
                .collect();
            (fh, sh, active)
        };

        let payload = json!({
            "type": "SYNC_HELLO",
            "v": PROTOCOL_VERSION,
            "relayUrl": self.relay_url(),
            "isGateway": true,
            "rootHash": state_hashes.root_hash,
            "hashes": state_hashes.hashes,
            "localFilesHash": local_files_hash,
        })
        .to_string();

        for peer in peers {
            if !self.is_peer_connected(&peer.device_id).await {
                continue;
            }
            let gw = Arc::clone(self);
            let body_str = payload.clone();
            tokio::spawn(async move {
                let relay = if peer.relay_url.is_empty() {
                    None
                } else {
                    Some(peer.relay_url.as_str())
                };
                let _ = gw
                    .send_rpc(&peer.device_id, relay, &body_str, &[], MAX_RPC_BODY_BYTES)
                    .await;
            });
        }
    }
}
