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
use tokio::sync::Mutex;
use tracing::{debug, info, warn};

use crate::model::{
    BookDigest, PeerRecord, WireBook, WirePeer, build_book_digest, can_purge_deleted_book,
    constant_time_eq, encode_pairing_code, merge_remote_book_state, now_ms, parse_pairing_code,
    peer_needs_book_delta, sha256_hex,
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

pub struct Gateway {
    endpoint: Endpoint,
    endpoint_id: String,
    store: Mutex<Store>,
    connections: Mutex<HashMap<EndpointId, Connection>>,
    peer_available_files: Mutex<HashMap<String, HashSet<String>>>,
    syncing_peers: Mutex<HashSet<String>>,
    downloading_books: Mutex<HashSet<String>>,
    active_pairing: Mutex<Option<PairingSession>>,
    custom_relay_url: Option<String>,
}

impl Gateway {
    pub async fn start(store: Store, custom_relay_url: Option<String>) -> Result<Arc<Self>> {
        let secret_key = store.load_or_create_secret_key()?;

        let mut builder = Endpoint::builder(presets::N0)
            .secret_key(secret_key)
            .alpns(vec![ALPN.to_vec()]);

        if let Some(ref url_str) = custom_relay_url {
            let trimmed = url_str.trim();
            if !trimmed.is_empty() {
                let relay_url = RelayUrl::from_str(trimmed)
                    .with_context(|| format!("Invalid relay URL: {trimmed}"))?;
                builder = builder.relay_mode(RelayMode::Custom(RelayMap::from(relay_url)));
            }
        }

        let endpoint = builder.bind().await.context("Failed to bind Iroh endpoint")?;
        let endpoint_id = endpoint.id().to_string();

        let gw = Arc::new(Self {
            endpoint,
            endpoint_id,
            store: Mutex::new(store),
            connections: Mutex::new(HashMap::new()),
            peer_available_files: Mutex::new(HashMap::new()),
            syncing_peers: Mutex::new(HashSet::new()),
            downloading_books: Mutex::new(HashSet::new()),
            active_pairing: Mutex::new(None),
            custom_relay_url,
        });

        // Wait up to 10s for relay connection
        let _ = tokio::time::timeout(Duration::from_secs(10), gw.endpoint.online()).await;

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

    pub fn relay_url(&self) -> String {
        self.endpoint
            .addr()
            .relay_urls()
            .next()
            .map(|u| u.to_string())
            .or_else(|| self.custom_relay_url.clone())
            .unwrap_or_default()
    }

    pub async fn active_peer_count(&self) -> usize {
        let store = self.store.lock().await;
        store.state().peers.values().filter(|p| p.is_active()).count()
    }

    pub async fn start_pairing_session(&self) -> String {
        let mut buf = [0u8; 16];
        rand::rng().fill_bytes(&mut buf);
        let secret = URL_SAFE_NO_PAD.encode(buf);
        let expires_at = now_ms() + PAIRING_TTL_MS;

        let device_name = self.store.lock().await.device_name().to_string();
        let relay = self.relay_url();
        let code = encode_pairing_code(&self.endpoint_id, &relay, &secret, &device_name, true);

        *self.active_pairing.lock().await = Some(PairingSession { secret, expires_at });
        code
    }

    pub async fn pair_with_code(self: &Arc<Self>, raw_code: &str) -> Result<PeerRecord> {
        let ticket = parse_pairing_code(raw_code)?;
        if ticket.endpoint_id == self.endpoint_id {
            bail!("Cannot pair gateway with itself");
        }

        let device_name = self.store.lock().await.device_name().to_string();
        let relay_url = self.relay_url();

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
                    "secret": ticket.secret,
                    "deviceName": device_name,
                    "relayUrl": relay_url,
                    "isGateway": true,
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
        let peer = PeerRecord {
            endpoint_id: ticket.endpoint_id.clone(),
            name: header
                .get("deviceName")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(&ticket.device_name)
                .to_string(),
            relay_url: header
                .get("relayUrl")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(&ticket.relay_url)
                .to_string(),
            is_gateway: header
                .get("isGateway")
                .and_then(|v| v.as_bool())
                .unwrap_or(ticket.is_gateway),
            added_at: now,
            removed_at: 0,
            last_seen_at: now,
        };

        {
            let mut store = self.store.lock().await;
            store
                .state_mut()
                .peers
                .insert(peer.endpoint_id.clone(), peer.clone());
            store.save_state()?;
        }

        info!("Paired with {} ({})", peer.name, peer.endpoint_id);
        self.broadcast_peer_roster().await;

        let gw = Arc::clone(self);
        let peer_id = peer.endpoint_id.clone();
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
                                    .handle_incoming_stream(&p_str, &header_json, &body, send)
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
        if let Some(r) = relay_url_str {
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
        let Ok(peer_id) = EndpointId::from_str(peer_id_str) else {
            return;
        };
        if let Some(conn) = self.connections.lock().await.remove(&peer_id) {
            conn.close(0u32.into(), b"unpaired");
        }
    }

    async fn send_rpc(
        self: &Arc<Self>,
        peer_id_str: &str,
        relay_url_str: Option<&str>,
        header_json: &str,
        body: &[u8],
        max_resp_bytes: usize,
    ) -> Result<(String, Vec<u8>)> {
        let conn = self.get_or_connect(peer_id_str, relay_url_str).await?;
        let (mut send, mut recv) = conn.open_bi().await?;
        write_frame(&mut send, header_json, body).await?;
        let (resp_header, resp_len) = read_header_and_len(&mut recv).await?;
        let resp_body = read_body_exact(&mut recv, resp_len, max_resp_bytes).await?;
        Ok((resp_header, resp_body))
    }

    async fn reply(mut send: SendStream, header: &Value, body: &[u8]) {
        let header_str = header.to_string();
        if let Err(e) = write_frame(&mut send, &header_str, body).await {
            debug!("Failed to write reply frame: {e}");
            return;
        }
        let _ = send.stopped().await;
    }

    // -------------------------------------------------------------------------
    // Incoming Stream Dispatch
    // -------------------------------------------------------------------------

    async fn handle_incoming_stream(
        self: &Arc<Self>,
        peer_id: &str,
        header_json: &str,
        _body: &[u8],
        send: SendStream,
    ) {
        let msg: Value = match serde_json::from_str(header_json) {
            Ok(v) => v,
            Err(_) => {
                Self::reply(send, &json!({ "ok": false, "error": "Malformed JSON" }), &[]).await;
                return;
            }
        };

        let msg_type = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if msg_type == "PAIR_REQUEST" {
            self.handle_pair_request(peer_id, &msg, send).await;
            return;
        }

        // Authenticate peer
        {
            let mut store = self.store.lock().await;
            let Some(peer) = store.state_mut().peers.get_mut(peer_id) else {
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
            peer.last_seen_at = now_ms();
            if let Some(name) = msg.get("deviceName").and_then(|v| v.as_str()) {
                if !name.is_empty() && name != peer.name {
                    peer.name = name.to_string();
                }
            }
            if let Some(relay) = msg.get("relayUrl").and_then(|v| v.as_str()) {
                if !relay.is_empty() && relay != peer.relay_url {
                    peer.relay_url = relay.to_string();
                }
            }
            if let Some(is_gw) = msg.get("isGateway").and_then(|v| v.as_bool()) {
                if is_gw && !peer.is_gateway {
                    peer.is_gateway = true;
                }
            }
            let _ = store.save_state();
        }

        match msg_type {
            "HELLO" => self.handle_hello(peer_id, &msg, send).await,
            "PEER_ROSTER_UPDATE" => self.handle_peer_roster_update(&msg, send).await,
            "STATE_SUMMARY" => self.handle_state_summary(peer_id, &msg, send).await,
            "STATE_DELTA" => self.handle_state_delta(peer_id, &msg, send).await,
            "PROGRESS_PUSH" => {
                let books = msg
                    .get("book")
                    .cloned()
                    .map(|b| vec![b])
                    .unwrap_or_default();
                let wrapped = json!({ "books": books });
                self.handle_state_delta(peer_id, &wrapped, send).await;
            }
            "GET_COVER" => self.handle_get_cover(&msg, send).await,
            "GET_BOOK" => self.handle_get_book(&msg, send).await,
            other => {
                Self::reply(
                    send,
                    &json!({ "ok": false, "error": format!("Unknown message type: {other}") }),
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
        send: SendStream,
    ) {
        let mut pairing_guard = self.active_pairing.lock().await;
        let Some(session) = pairing_guard.as_ref() else {
            drop(pairing_guard);
            Self::reply(
                send,
                &json!({
                    "type": "PAIR_ACCEPT",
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
                    "ok": false,
                    "error": "Invalid pairing secret",
                }),
                &[],
            )
            .await;
            return;
        }

        // Single-use token consumed
        *pairing_guard = None;
        drop(pairing_guard);

        let now = now_ms();
        let peer_name = msg
            .get("deviceName")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("Paired Device")
            .to_string();
        let peer_relay = msg
            .get("relayUrl")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let peer = PeerRecord {
            endpoint_id: peer_id.to_string(),
            name: peer_name.clone(),
            relay_url: peer_relay,
            is_gateway: msg
                .get("isGateway")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            added_at: now,
            removed_at: 0,
            last_seen_at: now,
        };

        let device_name = {
            let mut store = self.store.lock().await;
            store.state_mut().peers.insert(peer_id.to_string(), peer);
            let _ = store.save_state();
            store.device_name().to_string()
        };

        let relay_url = self.relay_url();
        Self::reply(
            send,
            &json!({
                "type": "PAIR_ACCEPT",
                "ok": true,
                "deviceName": device_name,
                "relayUrl": relay_url,
                "isGateway": true,
            }),
            &[],
        )
        .await;

        info!("Accepted pairing from {peer_name} ({peer_id})");
        self.broadcast_peer_roster().await;

        let gw = Arc::clone(self);
        let pid = peer_id.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            gw.sync_with_peer(&pid).await;
        });
    }

    async fn handle_hello(self: &Arc<Self>, peer_id: &str, msg: &Value, send: SendStream) {
        let mut peer_hashes = HashSet::new();
        if let Some(arr) = msg.get("localFileHashes").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(h) = item.as_str() {
                    peer_hashes.insert(h.to_string());
                }
            }
            self.peer_available_files
                .lock()
                .await
                .insert(peer_id.to_string(), peer_hashes.clone());
        }

        if let Some(peers_val) = msg.get("peers") {
            if let Ok(roster) = serde_json::from_value::<Vec<WirePeer>>(peers_val.clone()) {
                self.merge_peer_roster(&roster).await;
            }
        }

        let (device_name, local_file_hashes, peers, missing_known, has_unknown) = {
            let store = self.store.lock().await;
            let hashes = store.local_file_hashes();
            let roster: Vec<WirePeer> = store.state().peers.values().map(WirePeer::from).collect();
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
            (store.device_name().to_string(), hashes, roster, missing, unknown)
        };

        Self::reply(
            send,
            &json!({
                "type": "HELLO_ACK",
                "ok": true,
                "deviceName": device_name,
                "relayUrl": self.relay_url(),
                "isGateway": true,
                "localFileHashes": local_file_hashes,
                "peers": peers,
            }),
            &[],
        )
        .await;

        // Download any books this peer now advertises that we don't have yet
        for hash in missing_known {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                gw.download_book_if_needed(Some(&pid), &hash).await;
            });
        }

        // If the peer has book files we don't even have metadata for, pull state from it
        if has_unknown {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                gw.sync_with_peer(&pid).await;
            });
        }
    }

    async fn handle_peer_roster_update(self: &Arc<Self>, msg: &Value, send: SendStream) {
        Self::reply(send, &json!({ "ok": true }), &[]).await;
        if let Some(peers_val) = msg.get("peers") {
            if let Ok(roster) = serde_json::from_value::<Vec<WirePeer>>(peers_val.clone()) {
                self.merge_peer_roster(&roster).await;
            }
        }
    }

    async fn handle_state_summary(self: &Arc<Self>, peer_id: &str, msg: &Value, send: SendStream) {
        let peer_digests: HashMap<String, BookDigest> = msg
            .get("digests")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        let (our_digests, deltas, missing_files) = {
            let store = self.store.lock().await;
            let mut digests = HashMap::new();
            let mut deltas_for_peer = Vec::new();
            let mut missing = Vec::new();
            for book in store.state().books.values() {
                if book.content_hash.is_empty() {
                    continue;
                }
                digests.insert(book.content_hash.clone(), build_book_digest(book));
                let pd = peer_digests.get(&book.content_hash);
                if peer_needs_book_delta(book, pd) {
                    deltas_for_peer.push(WireBook::from(book));
                }
                if !book.has_file
                    && !book.hidden_locally
                    && pd.is_some_and(|d| d.has_file)
                {
                    missing.push(book.content_hash.clone());
                }
            }
            (digests, deltas_for_peer, missing)
        };

        Self::reply(
            send,
            &json!({
                "type": "STATE_SUMMARY_ACK",
                "ok": true,
                "digests": our_digests,
                "deltas": deltas,
            }),
            &[],
        )
        .await;

        for hash in missing_files {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                gw.download_book_if_needed(Some(&pid), &hash).await;
            });
        }
    }

    async fn handle_state_delta(self: &Arc<Self>, peer_id: &str, msg: &Value, send: SendStream) {
        let incoming_books: Vec<WireBook> = msg
            .get("books")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        Self::reply(send, &json!({ "ok": true }), &[]).await;
        self.apply_incoming_book_deltas(peer_id, &incoming_books).await;
    }

    async fn handle_get_cover(&self, msg: &Value, send: SendStream) {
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
                "contentHash": book.content_hash,
                "mimeType": book.cover_mime_type.as_deref().unwrap_or("image/jpeg"),
                "coverHash": book.cover_hash,
                "coverUpdatedAt": book.cover_updated_at,
            });
            (meta, bytes)
        };
        Self::reply(send, &meta, &bytes).await;
    }

    async fn handle_get_book(&self, msg: &Value, send: SendStream) {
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

    // -------------------------------------------------------------------------
    // Peer Roster Merge & Broadcast
    // -------------------------------------------------------------------------

    async fn merge_peer_roster(self: &Arc<Self>, remote_roster: &[WirePeer]) {
        if remote_roster.is_empty() {
            return;
        }
        let mut changed = false;
        let mut newly_added = Vec::new();
        let mut newly_removed = Vec::new();

        {
            let mut store = self.store.lock().await;
            for entry in remote_roster {
                if entry.endpoint_id.is_empty() || entry.endpoint_id == self.endpoint_id {
                    continue;
                }
                let local = store.state().peers.get(&entry.endpoint_id).cloned();
                let local_added = local.as_ref().map(|p| p.added_at).unwrap_or(0);
                let local_removed = local.as_ref().map(|p| p.removed_at).unwrap_or(0);

                let next_added = local_added.max(entry.added_at);
                let next_removed = local_removed.max(entry.removed_at);
                let was_active = local_added > local_removed;
                let is_active = next_added > next_removed;

                if local.is_none() || next_added != local_added || next_removed != local_removed {
                    let updated = PeerRecord {
                        endpoint_id: entry.endpoint_id.clone(),
                        name: if !entry.name.is_empty() {
                            entry.name.clone()
                        } else {
                            local
                                .as_ref()
                                .map(|p| p.name.clone())
                                .unwrap_or_else(|| "Paired Device".to_string())
                        },
                        relay_url: if !entry.relay_url.is_empty() {
                            entry.relay_url.clone()
                        } else {
                            local.as_ref().map(|p| p.relay_url.clone()).unwrap_or_default()
                        },
                        is_gateway: entry.is_gateway
                            || local.as_ref().map(|p| p.is_gateway).unwrap_or(false),
                        added_at: next_added,
                        removed_at: next_removed,
                        last_seen_at: local.as_ref().map(|p| p.last_seen_at).unwrap_or(0),
                    };
                    store
                        .state_mut()
                        .peers
                        .insert(entry.endpoint_id.clone(), updated);
                    changed = true;
                    if !was_active && is_active {
                        newly_added.push(entry.endpoint_id.clone());
                    } else if was_active && !is_active {
                        newly_removed.push(entry.endpoint_id.clone());
                    }
                }
            }
            if changed {
                let _ = store.save_state();
            }
        }

        for peer_id in newly_removed {
            self.peer_available_files.lock().await.remove(&peer_id);
            self.disconnect_peer(&peer_id).await;
            info!("Removed peer from roster: {peer_id}");
        }

        self.purge_fully_acked_deletions().await;

        for peer_id in newly_added {
            info!("Discovered new peer via roster: {peer_id}");
            let gw = Arc::clone(self);
            tokio::spawn(async move {
                gw.sync_with_peer(&peer_id).await;
            });
        }
    }

    async fn broadcast_peer_roster(self: &Arc<Self>) {
        let (device_name, peers, roster) = {
            let store = self.store.lock().await;
            let active: Vec<PeerRecord> = store
                .state()
                .peers
                .values()
                .filter(|p| p.is_active())
                .cloned()
                .collect();
            let roster: Vec<WirePeer> = store.state().peers.values().map(WirePeer::from).collect();
            (store.device_name().to_string(), active, roster)
        };

        let payload = json!({
            "type": "PEER_ROSTER_UPDATE",
            "deviceName": device_name,
            "peers": roster,
        })
        .to_string();

        for peer in peers {
            if !self.is_peer_connected(&peer.endpoint_id).await {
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
                    .send_rpc(&peer.endpoint_id, relay, &body_str, &[], MAX_RPC_BODY_BYTES)
                    .await;
            });
        }
    }

    async fn is_peer_connected(&self, peer_id_str: &str) -> bool {
        let Ok(peer_id) = EndpointId::from_str(peer_id_str) else {
            return false;
        };
        self.connections
            .lock()
            .await
            .get(&peer_id)
            .is_some_and(|c| c.close_reason().is_none())
    }

    // -------------------------------------------------------------------------
    // Sync, Merge, Auto-Download & Auto-Delete
    // -------------------------------------------------------------------------

    pub async fn sync_all_peers(self: &Arc<Self>) {
        let peers: Vec<String> = {
            let store = self.store.lock().await;
            store
                .state()
                .peers
                .values()
                .filter(|p| p.is_active())
                .map(|p| p.endpoint_id.clone())
                .collect()
        };

        for peer_id in peers {
            let gw = Arc::clone(self);
            tokio::spawn(async move {
                gw.sync_with_peer(&peer_id).await;
            });
        }
    }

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
        let (peer, device_name, local_file_hashes, local_peers) = {
            let store = self.store.lock().await;
            let Some(peer) = store.state().peers.get(peer_id).cloned() else {
                bail!("Unknown peer");
            };
            if !peer.is_active() {
                bail!("Peer is removed");
            }
            let hashes = store.local_file_hashes();
            let roster: Vec<WirePeer> = store.state().peers.values().map(WirePeer::from).collect();
            (peer, store.device_name().to_string(), hashes, roster)
        };

        let relay_hint = if peer.relay_url.is_empty() {
            None
        } else {
            Some(peer.relay_url.as_str())
        };

        // 1. HELLO
        let (hello_resp, _) = self
            .send_rpc(
                peer_id,
                relay_hint,
                &json!({
                    "type": "HELLO",
                    "protocolVersion": 1,
                    "deviceName": device_name,
                    "relayUrl": self.relay_url(),
                    "isGateway": true,
                    "localFileHashes": local_file_hashes,
                    "peers": local_peers,
                })
                .to_string(),
                &[],
                MAX_RPC_BODY_BYTES,
            )
            .await?;

        let hello_ack: Value = serde_json::from_str(&hello_resp)?;
        if !hello_ack.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            bail!("HELLO rejected");
        }

        if let Some(arr) = hello_ack.get("localFileHashes").and_then(|v| v.as_array()) {
            let set: HashSet<String> = arr
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
            self.peer_available_files
                .lock()
                .await
                .insert(peer_id.to_string(), set);
        }
        if let Some(peers_val) = hello_ack.get("peers") {
            if let Ok(roster) = serde_json::from_value::<Vec<WirePeer>>(peers_val.clone()) {
                self.merge_peer_roster(&roster).await;
            }
        }
        {
            let mut store = self.store.lock().await;
            if let Some(p) = store.state_mut().peers.get_mut(peer_id) {
                if let Some(n) = hello_ack.get("deviceName").and_then(|v| v.as_str()) {
                    if !n.is_empty() {
                        p.name = n.to_string();
                    }
                }
                if let Some(r) = hello_ack.get("relayUrl").and_then(|v| v.as_str()) {
                    if !r.is_empty() {
                        p.relay_url = r.to_string();
                    }
                }
                p.last_seen_at = now_ms();
                let _ = store.save_state();
            }
        }

        // 2. STATE_SUMMARY
        let our_digests: HashMap<String, BookDigest> = {
            let store = self.store.lock().await;
            store
                .state()
                .books
                .values()
                .filter(|b| !b.content_hash.is_empty())
                .map(|b| (b.content_hash.clone(), build_book_digest(b)))
                .collect()
        };

        let (sum_resp, _) = self
            .send_rpc(
                peer_id,
                relay_hint,
                &json!({
                    "type": "STATE_SUMMARY",
                    "deviceName": device_name,
                    "digests": our_digests,
                })
                .to_string(),
                &[],
                MAX_RPC_BODY_BYTES,
            )
            .await?;

        let sum_ack: Value = serde_json::from_str(&sum_resp)?;
        if !sum_ack.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            bail!("STATE_SUMMARY failed");
        }

        // 3. Apply deltas the peer sent us
        if let Some(deltas_val) = sum_ack.get("deltas") {
            if let Ok(deltas) = serde_json::from_value::<Vec<WireBook>>(deltas_val.clone()) {
                if !deltas.is_empty() {
                    self.apply_incoming_book_deltas(peer_id, &deltas).await;
                }
            }
        }

        // 4. Send deltas the peer is missing
        let peer_digests: HashMap<String, BookDigest> = sum_ack
            .get("digests")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        let deltas_to_send: Vec<WireBook> = {
            let store = self.store.lock().await;
            store
                .state()
                .books
                .values()
                .filter(|b| {
                    !b.content_hash.is_empty()
                        && peer_needs_book_delta(b, peer_digests.get(&b.content_hash))
                })
                .map(WireBook::from)
                .collect()
        };

        if !deltas_to_send.is_empty() {
            let _ = self
                .send_rpc(
                    peer_id,
                    relay_hint,
                    &json!({
                        "type": "STATE_DELTA",
                        "deviceName": device_name,
                        "books": deltas_to_send,
                    })
                    .to_string(),
                    &[],
                    MAX_RPC_BODY_BYTES,
                )
                .await?;
        }

        Ok(())
    }

    async fn apply_incoming_book_deltas(
        self: &Arc<Self>,
        source_peer_id: &str,
        remote_books: &[WireBook],
    ) {
        if remote_books.is_empty() {
            return;
        }

        let mut covers_to_fetch = Vec::new();
        let mut files_to_fetch = Vec::new();
        let mut deleted_any = false;
        let mut changed_wire_books = Vec::new();

        {
            let mut store = self.store.lock().await;
            let now = now_ms();
            let mut state_dirty = false;

            for remote in remote_books {
                if remote.content_hash.is_empty() {
                    continue;
                }
                let has_cover = store.has_cover_on_disk(&remote.content_hash);
                let local = store.state().books.get(&remote.content_hash);
                let outcome = merge_remote_book_state(
                    local,
                    remote,
                    &self.endpoint_id,
                    now,
                    has_cover,
                );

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

                if outcome.changed {
                    changed_wire_books.push(WireBook::from(&outcome.book));
                    store
                        .state_mut()
                        .books
                        .insert(outcome.book.content_hash.clone(), outcome.book);
                    state_dirty = true;
                }
            }

            if state_dirty {
                if let Err(e) = store.save_state() {
                    warn!("Failed to save gateway state: {e}");
                }
            }
        }

        if deleted_any {
            self.broadcast_available_files().await;
        }

        // Forward changed books to other online peers (gateway hub behavior)
        if !changed_wire_books.is_empty() {
            self.forward_deltas_to_other_peers(source_peer_id, &changed_wire_books)
                .await;
        }

        self.purge_fully_acked_deletions().await;

        // Auto-fetch missing/updated covers
        for content_hash in covers_to_fetch {
            let gw = Arc::clone(self);
            let pid = source_peer_id.to_string();
            tokio::spawn(async move {
                gw.fetch_cover_from_peer(&pid, &content_hash).await;
            });
        }

        // Auto-download missing book files
        for content_hash in files_to_fetch {
            let gw = Arc::clone(self);
            let pid = source_peer_id.to_string();
            tokio::spawn(async move {
                gw.download_book_if_needed(Some(&pid), &content_hash).await;
            });
        }
    }

    async fn purge_fully_acked_deletions(&self) {
        let mut store = self.store.lock().await;
        let active_peer_ids: Vec<String> = store
            .state()
            .peers
            .values()
            .filter(|p| p.is_active())
            .map(|p| p.endpoint_id.clone())
            .collect();

        let to_purge: Vec<(String, String)> = store
            .state()
            .books
            .values()
            .filter(|b| can_purge_deleted_book(b, &active_peer_ids, &self.endpoint_id))
            .map(|b| (b.content_hash.clone(), b.title.clone()))
            .collect();

        if to_purge.is_empty() {
            return;
        }

        for (hash, title) in &to_purge {
            let _ = store.delete_book_file(hash);
            let _ = store.delete_cover_file(hash);
            store.state_mut().books.remove(hash);
            info!("Purged fully-acked deleted book \"{title}\" ({hash})");
        }
        let _ = store.save_state();
    }

    async fn forward_deltas_to_other_peers(
        self: &Arc<Self>,
        exclude_peer_id: &str,
        books: &[WireBook],
    ) {
        let (device_name, peers) = {
            let store = self.store.lock().await;
            let active: Vec<PeerRecord> = store
                .state()
                .peers
                .values()
                .filter(|p| p.is_active() && p.endpoint_id != exclude_peer_id)
                .cloned()
                .collect();
            (store.device_name().to_string(), active)
        };

        let payload = json!({
            "type": "STATE_DELTA",
            "deviceName": device_name,
            "books": books,
        })
        .to_string();

        for peer in peers {
            if !self.is_peer_connected(&peer.endpoint_id).await {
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
                    .send_rpc(&peer.endpoint_id, relay, &body_str, &[], MAX_RPC_BODY_BYTES)
                    .await;
            });
        }
    }

    async fn fetch_cover_from_peer(self: &Arc<Self>, peer_id: &str, content_hash: &str) {
        let relay = {
            let store = self.store.lock().await;
            store
                .state()
                .peers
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
                &json!({ "type": "GET_COVER", "contentHash": content_hash }).to_string(),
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

        let mut store = self.store.lock().await;
        if let Err(e) = store.write_cover_file(content_hash, &bytes) {
            warn!("Failed to write cover for {content_hash}: {e}");
            return;
        }
        if let Some(book) = store.state_mut().books.get_mut(content_hash) {
            book.cover_hash = header
                .get("coverHash")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            book.cover_mime_type = header
                .get("mimeType")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            book.cover_updated_at = header
                .get("coverUpdatedAt")
                .and_then(|v| v.as_u64())
                .unwrap_or_else(now_ms);
            let _ = store.save_state();
        }
    }

    async fn download_missing_books(self: &Arc<Self>) {
        let missing: Vec<String> = {
            let store = self.store.lock().await;
            store
                .state()
                .books
                .values()
                .filter(|b| !b.has_file && !b.hidden_locally)
                .map(|b| b.content_hash.clone())
                .collect()
        };

        for hash in missing {
            let gw = Arc::clone(self);
            tokio::spawn(async move {
                gw.download_book_if_needed(None, &hash).await;
            });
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
        let peers: Vec<PeerRecord> = {
            let store = self.store.lock().await;
            store
                .state()
                .peers
                .values()
                .filter(|p| p.is_active())
                .cloned()
                .collect()
        };

        let avail = self.peer_available_files.lock().await.clone();

        // Order candidates: preferred peer first, then peers known to have the book, then others
        let mut ordered = Vec::new();
        if let Some(pref) = preferred_peer {
            if let Some(p) = peers.iter().find(|p| p.endpoint_id == pref) {
                ordered.push(p.clone());
            }
        }
        for p in &peers {
            if ordered.iter().any(|x| x.endpoint_id == p.endpoint_id) {
                continue;
            }
            if avail
                .get(&p.endpoint_id)
                .is_some_and(|s| s.contains(content_hash))
            {
                ordered.push(p.clone());
            }
        }
        for p in &peers {
            if ordered.iter().any(|x| x.endpoint_id == p.endpoint_id) {
                continue;
            }
            if self.is_peer_connected(&p.endpoint_id).await {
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

            let Ok(conn) = self.get_or_connect(&peer.endpoint_id, relay).await else {
                continue;
            };
            let Ok((mut send, mut recv)) = conn.open_bi().await else {
                continue;
            };
            let req_header = json!({
                "type": "GET_BOOK",
                "contentHash": content_hash,
                "offset": existing_len,
            })
            .to_string();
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

            let resp_offset = header.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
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
        let (device_name, local_file_hashes, peers) = {
            let store = self.store.lock().await;
            let hashes = store.local_file_hashes();
            let active: Vec<PeerRecord> = store
                .state()
                .peers
                .values()
                .filter(|p| p.is_active())
                .cloned()
                .collect();
            (store.device_name().to_string(), hashes, active)
        };

        let payload = json!({
            "type": "HELLO",
            "protocolVersion": 1,
            "deviceName": device_name,
            "relayUrl": self.relay_url(),
            "isGateway": true,
            "localFileHashes": local_file_hashes,
        })
        .to_string();

        for peer in peers {
            if !self.is_peer_connected(&peer.endpoint_id).await {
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
                    .send_rpc(&peer.endpoint_id, relay, &body_str, &[], MAX_RPC_BODY_BYTES)
                    .await;
            });
        }
    }
}
