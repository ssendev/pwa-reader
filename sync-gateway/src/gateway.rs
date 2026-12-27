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
use tokio::sync::{Mutex, mpsc, oneshot};
use tracing::{debug, info, warn};

use crate::model::{
    GcState, Hlc, NUM_BUCKETS, PROTOCOL_VERSION, ParsedKey, SyncRecord, WirePairDevice,
    advance_self_seen_from_peer, compute_compacted_floor, compute_gc_state_hash,
    compute_local_files_hash, constant_time_eq, decode_gc_data_with_meta, decode_gc_state_value,
    encode_gc_data, encode_gc_state, encode_pairing_code, gen_compare, is_hlc_at_or_below_floor,
    key_book_delack, key_dev_member, key_dev_profile, key_dev_relay, merge_gc_state_same_gen,
    normalize_gc_state, now_ms, parse_pairing_code, parse_sync_key, record_self_local_write,
    sha256_hex,
};
use crate::storage::{RuntimeTransportConfig, Store};
use crate::wire::{
    ALPN, MAX_BLOB_BYTES, MAX_RPC_BODY_BYTES, read_body_exact, read_header_and_len, write_frame,
};
use crate::ws_server::{WsPeerConn, write_ws_reply};

pub const PAIRING_TTL_MS: u64 = 10 * 60 * 1000;
const RECORD_BATCH_SIZE: usize = 200;
const ANTI_ENTROPY_INTERVAL_SECS: u64 = 5 * 60;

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

#[derive(Debug, Clone)]
pub enum PairingEvent {
    Paired { device_id: String, name: String },
    Expired,
    Replaced,
}

pub enum ReplySink {
    Iroh(SendStream),
    Ws {
        req_id: u32,
        tx: mpsc::Sender<Vec<u8>>,
    },
}

pub struct Gateway {
    endpoint: Option<Endpoint>,
    endpoint_id: String,
    store: Mutex<Store>,
    connections: Mutex<HashMap<EndpointId, Connection>>,
    ws_peers: Mutex<HashMap<String, Arc<WsPeerConn>>>,
    syncing_peers: Mutex<HashSet<String>>,
    downloading_books: Mutex<HashSet<String>>,
    pairing_notify: Mutex<Option<oneshot::Sender<PairingEvent>>>,
    custom_relay_url: Option<String>,
    custom_relay: Option<RelayUrl>,
    stun_servers_override: Option<String>,
    local_gateway_url: Option<String>,
}

impl Gateway {
    pub async fn start(
        store: Store,
        custom_relay_url: Option<String>,
        use_n0_relay: bool,
        stun_servers_override: Option<String>,
        local_gateway_url: Option<String>,
    ) -> Result<Arc<Self>> {
        let secret_key = store.load_or_create_secret_key()?;
        let endpoint_id = secret_key.public().to_string();

        let custom_relay = match custom_relay_url.as_deref().map(str::trim) {
            Some(trimmed) if !trimmed.is_empty() => Some(
                RelayUrl::from_str(trimmed)
                    .with_context(|| format!("Invalid relay URL: {trimmed}"))?,
            ),
            _ => None,
        };

        let endpoint = if let Some(ref relay_url) = custom_relay {
            let ep = Endpoint::builder(presets::Minimal)
                .relay_mode(RelayMode::Custom(RelayMap::from(relay_url.clone())))
                .secret_key(secret_key)
                .alpns(vec![ALPN.to_vec()])
                .bind()
                .await
                .context("Failed to bind Iroh endpoint")?;
            Some(ep)
        } else if use_n0_relay {
            let ep = Endpoint::builder(presets::N0)
                .secret_key(secret_key)
                .alpns(vec![ALPN.to_vec()])
                .bind()
                .await
                .context("Failed to bind Iroh endpoint")?;
            Some(ep)
        } else {
            None
        };

        let gw = Arc::new(Self {
            endpoint,
            endpoint_id,
            store: Mutex::new(store),
            connections: Mutex::new(HashMap::new()),
            ws_peers: Mutex::new(HashMap::new()),
            syncing_peers: Mutex::new(HashSet::new()),
            downloading_books: Mutex::new(HashSet::new()),
            pairing_notify: Mutex::new(None),
            custom_relay_url,
            custom_relay,
            stun_servers_override: stun_servers_override
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            local_gateway_url: local_gateway_url
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
        });

        if let Some(ref ep) = gw.endpoint {
            let _ = tokio::time::timeout(Duration::from_secs(10), ep.online()).await;
        }
        gw.ensure_self_device_records(false).await;
        gw.persist_runtime_transport().await;
        {
            let mut store = gw.store.lock().await;
            let _ = store.ensure_gc_state_initialized(&gw.endpoint_id);
        }

        // Accept incoming Iroh connections (when Iroh is enabled)
        if gw.endpoint.is_some() {
            let gw_accept = Arc::clone(&gw);
            tokio::spawn(async move {
                let Some(ref ep) = gw_accept.endpoint else {
                    return;
                };
                while let Some(incoming) = ep.accept().await {
                    let gw_conn = Arc::clone(&gw_accept);
                    tokio::spawn(async move {
                        match incoming.await {
                            Ok(conn) => gw_conn.register_connection(conn).await,
                            Err(e) => debug!("Incoming connection failed: {e}"),
                        }
                    });
                }
            });
        }

        // Startup + periodic anti-entropy loop (ensures multi-gateway & peer convergence after restarts)
        let gw_loop = Arc::clone(&gw);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(2)).await;
            gw_loop.run_anti_entropy_round().await;
            let mut interval =
                tokio::time::interval(Duration::from_secs(ANTI_ENTROPY_INTERVAL_SECS));
            interval.tick().await;
            loop {
                interval.tick().await;
                gw_loop.run_anti_entropy_round().await;
            }
        });

        Ok(gw)
    }

    async fn run_anti_entropy_round(self: &Arc<Self>) {
        // Keep our own relay record fresh if relay URL changed
        self.ensure_self_device_records(false).await;

        let peers: Vec<(String, bool, String)> = {
            let store = self.store.lock().await;
            store
                .active_peer_ids(&self.endpoint_id)
                .into_iter()
                .map(|id| {
                    let is_gw = store.device_is_gateway(&id);
                    let relay = store.device_relay_url(&id);
                    (id, is_gw, relay)
                })
                .collect()
        };

        for (peer_id, is_gw, relay) in peers {
            let connected = self.is_peer_connected(&peer_id).await;
            // Always anti-entropy sync with connected peers and all other active gateways
            // (and dial disconnected Iroh peers that advertise a relay URL)
            if connected || (self.endpoint.is_some() && (is_gw || !relay.is_empty())) {
                let gw = Arc::clone(self);
                tokio::spawn(async move {
                    gw.sync_with_peer(&peer_id).await;
                });
            }
        }
    }

    pub fn endpoint_id(&self) -> &str {
        &self.endpoint_id
    }

    pub async fn device_name(&self) -> String {
        self.store.lock().await.device_name().to_string()
    }

    pub async fn is_active_peer(&self, peer_id: &str) -> bool {
        self.store.lock().await.is_device_active(peer_id)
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

    pub fn iroh_enabled(&self) -> bool {
        self.endpoint.is_some()
    }

    pub fn relay_url(&self) -> String {
        self.endpoint
            .as_ref()
            .and_then(|ep| ep.addr().relay_urls().next().map(|u| u.to_string()))
            .or_else(|| self.custom_relay_url.clone())
            .unwrap_or_default()
    }

    async fn persist_runtime_transport(&self) {
        let cfg = RuntimeTransportConfig {
            relay_url: self.relay_url(),
            custom_relay: self.custom_relay.is_some(),
            local_gateway_url: self.local_gateway_url.clone().unwrap_or_default(),
        };
        let store = self.store.lock().await;
        let _ = store.set_runtime_transport(&cfg);
    }

    async fn ensure_self_device_records(&self, reactivate: bool) -> WirePairDevice {
        let relay = self.relay_url();
        let mut store = self.store.lock().await;
        let my_id = self.endpoint_id.clone();

        if store.get_record(&key_dev_member(&my_id)).is_none()
            || (reactivate && !store.is_device_active(&my_id))
        {
            let _ = store.put_local_record(key_dev_member(&my_id), &my_id, json!({ "active": true }));
        }

        let need_profile = match store.get_record(&key_dev_profile(&my_id)) {
            None => true,
            Some(rec) => !rec
                .value
                .get("isGateway")
                .and_then(|b| b.as_bool())
                .unwrap_or(false),
        };
        if need_profile {
            let name = store.device_name().to_string();
            let color = store.device_color_for(&my_id);
            let _ = store.put_local_record(
                key_dev_profile(&my_id),
                &my_id,
                json!({
                    "name": name,
                    "color": color,
                    "isGateway": true,
                }),
            );
        }

        let existing_relay = store.get_record(&key_dev_relay(&my_id));
        let current_relay = existing_relay
            .as_ref()
            .and_then(|r| r.value.get("relayUrl").and_then(|s| s.as_str()))
            .unwrap_or("");
        if existing_relay.is_none() || current_relay != relay {
            let _ = store.put_local_record(
                key_dev_relay(&my_id),
                &my_id,
                json!({ "relayUrl": relay }),
            );
            let _ = store.set_runtime_transport(&RuntimeTransportConfig {
                relay_url: relay.clone(),
                custom_relay: self.custom_relay.is_some(),
                local_gateway_url: self.local_gateway_url.clone().unwrap_or_default(),
            });
        }

        let final_name = store.device_name_for(&my_id);
        let _ = store.set_device_name(final_name.clone());
        WirePairDevice {
            device_id: my_id.clone(),
            name: final_name,
            color: store.device_color_for(&my_id),
            relay_url: relay,
            is_gateway: true,
        }
    }

    async fn record_paired_peer(
        &self,
        peer_id: &str,
        name: &str,
        color: &str,
        relay_url: &str,
        is_gateway: bool,
    ) -> (WirePairDevice, Vec<SyncRecord>) {
        let mut store = self.store.lock().await;
        let my_id = self.endpoint_id.clone();
        let mut changed = Vec::new();

        if let Ok(Some(r)) = store.put_local_record(
            key_dev_member(peer_id),
            &my_id,
            json!({ "active": true }),
        ) {
            changed.push(r);
        }
        let clean_name = if name.is_empty() { "Paired Device" } else { name };
        if let Ok(Some(r)) = store.put_local_record(
            key_dev_profile(peer_id),
            &my_id,
            json!({
                "name": clean_name,
                "color": color,
                "isGateway": is_gateway,
            }),
        ) {
            changed.push(r);
        }
        // Only seed relay if unknown; owning device remains authoritative
        if store.get_record(&key_dev_relay(peer_id)).is_none() && !relay_url.is_empty() {
            let seed = SyncRecord {
                key: key_dev_relay(peer_id),
                hlc: Hlc {
                    wall: now_ms(),
                    counter: 0,
                    node: peer_id.to_string(),
                },
                value: json!({ "relayUrl": relay_url }),
            };
            if let Ok(c) = store.merge_records_batch(&[seed]) {
                changed.extend(c);
            }
        }
        let _ = store.update_peer_meta(peer_id, |pm| {
            pm.last_seen_at = now_ms();
            if !relay_url.is_empty() {
                pm.relay_hint = relay_url.to_string();
            }
        });

        let wire = WirePairDevice {
            device_id: peer_id.to_string(),
            name: store.device_name_for(peer_id),
            color: store.device_color_for(peer_id),
            relay_url: store.device_relay_url(peer_id),
            is_gateway: store.device_is_gateway(peer_id),
        };
        (wire, changed)
    }

    pub async fn active_peer_count(&self) -> usize {
        self.store
            .lock()
            .await
            .active_peer_ids(&self.endpoint_id)
            .len()
    }

    pub async fn start_pairing_session(&self) -> String {
        self.start_pairing_session_with_notify().await.0
    }

    pub async fn start_pairing_session_with_notify(
        &self,
    ) -> (String, oneshot::Receiver<PairingEvent>) {
        let mut buf = [0u8; 16];
        rand::rng().fill_bytes(&mut buf);
        let secret = URL_SAFE_NO_PAD.encode(buf);
        let expires_at = now_ms() + PAIRING_TTL_MS;

        let self_dev = self.ensure_self_device_records(true).await;
        {
            let mut store = self.store.lock().await;
            let _ = store.ensure_group_id_for_pairing();
        }
        let relay = self.relay_url();
        let (gw_url, gw_shared) = if let Some(ref local_gw) = self.local_gateway_url {
            (local_gw.clone(), false)
        } else {
            let shared = self.store.lock().await.shared_gateway_url();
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

        let (tx, rx) = oneshot::channel();
        {
            let store = self.store.lock().await;
            if let Err(e) = store.set_active_pairing(&secret, expires_at) {
                warn!("Failed to persist active pairing session: {e}");
            }
        }
        if let Some(old_tx) = self.pairing_notify.lock().await.replace(tx) {
            let _ = old_tx.send(PairingEvent::Replaced);
        }
        (code, rx)
    }

    pub async fn pair_with_code(self: &Arc<Self>, raw_code: &str) -> Result<WirePairDevice> {
        let ticket = parse_pairing_code(raw_code)?;
        if ticket.endpoint_id == self.endpoint_id {
            bail!("Cannot pair gateway with itself");
        }

        let self_dev = self.ensure_self_device_records(true).await;
        let gc_hdr = {
            let store = self.store.lock().await;
            let gc = store.gc_state();
            (gc.group_id.clone(), gc.generation, gc.gen_id.clone())
        };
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
                    "device": self_dev,
                    "groupId": gc_hdr.0,
                    "gen": gc_hdr.1,
                    "genId": gc_hdr.2,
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

        let remote_dev = header
            .get("device")
            .and_then(|v| serde_json::from_value::<WirePairDevice>(v.clone()).ok())
            .unwrap_or_default();
        let name = if remote_dev.name.is_empty() {
            &ticket.device_name
        } else {
            &remote_dev.name
        };
        let color = if remote_dev.color.is_empty() {
            &ticket.device_color
        } else {
            &remote_dev.color
        };
        let relay_url = if remote_dev.relay_url.is_empty() {
            &ticket.relay_url
        } else {
            &remote_dev.relay_url
        };
        let is_gateway = remote_dev.is_gateway || ticket.is_gateway;

        let (peer, changed) = self
            .record_paired_peer(&ticket.endpoint_id, name, color, relay_url, is_gateway)
            .await;

        info!("Paired with {} ({})", peer.name, peer.device_id);
        if !changed.is_empty() {
            self.forward_records_to_other_peers(&peer.device_id, &changed)
                .await;
        }

        let gw = Arc::clone(self);
        let peer_id = peer.device_id.clone();
        tokio::spawn(async move {
            gw.sync_with_peer(&peer_id).await;
        });

        Ok(peer)
    }

    pub async fn close(&self) {
        let ws_conns: Vec<Arc<WsPeerConn>> =
            self.ws_peers.lock().await.drain().map(|(_, c)| c).collect();
        for ws in ws_conns {
            ws.close();
        }
        let conns: Vec<Connection> = self.connections.lock().await.drain().map(|(_, c)| c).collect();
        for c in conns {
            c.close(0u32.into(), b"shutdown");
        }
        if let Some(ref ep) = self.endpoint {
            ep.close().await;
        }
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

        let Some(ref endpoint) = self.endpoint else {
            bail!("Iroh transport is disabled (pass --relay-url or --use-n0-relay to enable)");
        };

        let conn = endpoint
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

    // -------------------------------------------------------------------------
    // Incoming Stream Dispatch (Protocol v9)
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
            Self::reply(send, &json!({ "ok": false, "error": err_msg }), &[]).await;
            return;
        }

        let msg_type = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if msg_type == "PAIR_REQUEST" {
            self.handle_pair_request(peer_id, &msg, send).await;
            return;
        }

        // Authenticate peer & update purely local ephemeral transport hints
        {
            let store = self.store.lock().await;
            if !store.is_device_active(peer_id) {
                drop(store);
                Self::reply(send, &json!({ "ok": false, "error": "Untrusted peer" }), &[]).await;
                self.disconnect_peer(peer_id).await;
                return;
            }
            let _ = store.update_peer_meta(peer_id, |pm| {
                pm.last_seen_at = now_ms();
                if let Some(relay) = msg.get("relay").and_then(|v| v.as_str()) {
                    if !relay.is_empty() {
                        pm.relay_hint = relay.to_string();
                    }
                }
            });
        }

        match msg_type {
            "PAIR_WITH_CODE" => self.handle_pair_with_code(&msg, send).await,
            "SYNC_HELLO" => self.handle_sync_hello(peer_id, &msg, send).await,
            "GET_GC_STATE" => self.handle_get_gc_state(peer_id, &msg, send).await,
            "SYNC_BUCKETS" => self.handle_sync_buckets(&msg, send).await,
            "GET_RECORDS" => self.handle_get_records(&msg, send).await,
            "SYNC_PATCH" => self.handle_sync_patch(peer_id, &msg, send).await,
            "GET_LOCAL_FILES" => self.handle_get_local_files(send).await,
            "GET_BLOB" => self.handle_get_blob(&msg, send).await,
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
                Self::reply(
                    send,
                    &json!({
                        "ok": true,
                        "v": PROTOCOL_VERSION,
                        "device": dev,
                    }),
                    &[],
                )
                .await;
            }
            Err(e) => {
                Self::reply(
                    send,
                    &json!({ "ok": false, "error": format!("Gateway pairing failed: {e}") }),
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
        // Gateway forwarding: unpaired GW-Sync client pairing with an existing paired device
        if let Some(target_id) = msg
            .get("targetId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty() && *s != self.endpoint_id)
        {
            let target_relay = {
                let store = self.store.lock().await;
                if !store.is_device_active(target_id) {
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
                let r = store.device_relay_url(target_id);
                if r.is_empty() { None } else { Some(r) }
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
                            let dev = msg
                                .get("device")
                                .and_then(|v| serde_json::from_value::<WirePairDevice>(v.clone()).ok())
                                .unwrap_or_default();
                            let (_, changed) = self
                                .record_paired_peer(
                                    peer_id,
                                    &dev.name,
                                    &dev.color,
                                    &dev.relay_url,
                                    dev.is_gateway,
                                )
                                .await;
                            let self_dev = self.ensure_self_device_records(false).await;
                            if let Some(map) = resp_val.as_object_mut() {
                                map.insert("gateway".to_string(), json!(self_dev));
                            }
                            Self::reply(send, &resp_val, &[]).await;
                            if !changed.is_empty() {
                                self.forward_records_to_other_peers(peer_id, &changed).await;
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

        let incoming_secret = msg.get("secret").and_then(|v| v.as_str()).unwrap_or("");
        let verify_result = {
            let store = self.store.lock().await;
            match store.get_active_pairing() {
                Ok(Some(session)) => {
                    if now_ms() > session.expires_at {
                        let _ = store.clear_active_pairing();
                        Err(("Pairing code expired", true))
                    } else if !constant_time_eq(incoming_secret, &session.secret) {
                        Err(("Invalid pairing secret", false))
                    } else {
                        let _ = store.clear_active_pairing();
                        Ok(())
                    }
                }
                Ok(None) => Err(("No active pairing session on gateway", false)),
                Err(e) => {
                    warn!("Failed to read active pairing session from DB: {e}");
                    Err(("No active pairing session on gateway", false))
                }
            }
        };

        if let Err((err_msg, expired)) = verify_result {
            if expired {
                if let Some(tx) = self.pairing_notify.lock().await.take() {
                    let _ = tx.send(PairingEvent::Expired);
                }
            }
            Self::reply(
                send,
                &json!({
                    "type": "PAIR_ACCEPT",
                    "v": PROTOCOL_VERSION,
                    "ok": false,
                    "error": err_msg,
                }),
                &[],
            )
            .await;
            return;
        }

        let notify = self.pairing_notify.lock().await.take();

        let remote_dev = msg
            .get("device")
            .and_then(|v| serde_json::from_value::<WirePairDevice>(v.clone()).ok())
            .unwrap_or_default();
        let self_dev = self.ensure_self_device_records(true).await;
        let (peer, changed) = self
            .record_paired_peer(
                peer_id,
                &remote_dev.name,
                &remote_dev.color,
                &remote_dev.relay_url,
                remote_dev.is_gateway,
            )
            .await;

        let gc_hdr = {
            let mut store = self.store.lock().await;
            let _ = store.ensure_group_id_for_pairing();
            let gc = store.gc_state();
            (gc.group_id.clone(), gc.generation, gc.gen_id.clone())
        };

        Self::reply(
            send,
            &json!({
                "type": "PAIR_ACCEPT",
                "v": PROTOCOL_VERSION,
                "ok": true,
                "device": self_dev,
                "groupId": gc_hdr.0,
                "gen": gc_hdr.1,
                "genId": gc_hdr.2,
            }),
            &[],
        )
        .await;

        info!("Accepted pairing from {} ({peer_id})", peer.name);
        if let Some(tx) = notify {
            let _ = tx.send(PairingEvent::Paired {
                device_id: peer.device_id.clone(),
                name: peer.name.clone(),
            });
        }
        if !changed.is_empty() {
            self.forward_records_to_other_peers(peer_id, &changed).await;
        }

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
                "files": local_files_hash,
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
            let store = self.store.lock().await;
            let _ = store.update_peer_meta(peer_id, |pm| {
                pm.available_files.clear();
                pm.local_files_hash.clear();
            });
            return;
        }
        {
            let store = self.store.lock().await;
            if store.peer_meta(peer_id).local_files_hash == remote_hash {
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
            .get("files")
            .and_then(|v| v.as_str())
            .unwrap_or(remote_hash)
            .to_string();

        let (missing_known, has_unknown) = {
            let store = self.store.lock().await;
            let _ = store.update_peer_meta(peer_id, |pm| {
                pm.available_files = peer_hashes.clone();
                pm.local_files_hash = final_hash;
            });

            let known: HashSet<String> = store.all_book_hashes().into_iter().collect();
            let missing: Vec<String> = peer_hashes
                .iter()
                .filter(|h| {
                    known.contains(*h) && {
                        let lb = store.local_book(h);
                        !lb.has_file && !lb.hidden_locally && !store.book_is_globally_deleted(h)
                    }
                })
                .cloned()
                .collect();
            let unknown = peer_hashes.iter().any(|h| !known.contains(h));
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

    async fn handle_sync_hello(self: &Arc<Self>, peer_id: &str, msg: &Value, send: ReplySink) {
        let remote_files_hash = msg
            .get("files")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let relay_hint = msg
            .get("relay")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let since_seq = msg.get("since").and_then(|v| v.as_u64());
        let remote_gc_obj = msg.get("gc").filter(|v| v.is_object());
        let remote_gc_id = remote_gc_obj
            .and_then(|v| v.get("id"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());

        let mut step1_forward: Vec<SyncRecord> = Vec::new();

        let (local_files_hash, root_hash, seq, local_gc_hash, reply_gc_data, delta_records) = {
            let mut store = self.store.lock().await;
            let initial_gc_hash = compute_gc_state_hash(store.gc_state());
            let gc_matches = remote_gc_id.is_some_and(|h| h == initial_gc_hash);

            if gc_matches && !store.gc_state().group_id.is_empty() {
                let remote_gc = decode_gc_data_with_meta(remote_gc_obj, store.gc_state());
                if merge_gc_state_same_gen(
                    store.gc_state_mut(),
                    &remote_gc,
                    &self.endpoint_id,
                ) {
                    let _ = store.persist_gc_state();
                }
                if let Ok((step1, _)) = store.run_compaction(&self.endpoint_id) {
                    step1_forward = step1;
                }
            }

            let fh = compute_local_files_hash(&store.local_file_hashes());
            let root = store.root_hash().to_string();
            let cur_seq = store.current_seq();
            let gc_hash = compute_gc_state_hash(store.gc_state());
            let same_gen = gc_matches && !store.gc_state().group_id.is_empty();
            let gc_data = if gc_matches && remote_gc_id == Some(gc_hash.as_str()) {
                let d = encode_gc_data(store.gc_state());
                (!d.is_empty()).then_some(d)
            } else {
                None
            };
            let delta = if same_gen {
                since_seq.and_then(|s| {
                    if s < cur_seq {
                        let (recs, overflow) = store.records_since_seq(s, RECORD_BATCH_SIZE);
                        if !overflow && !recs.is_empty() {
                            Some(recs)
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                })
            } else {
                None
            };
            (fh, root, cur_seq, gc_hash, gc_data, delta)
        };

        let mut gc_obj = match reply_gc_data {
            Some(d) => serde_json::to_value(&d).unwrap_or_else(|_| json!({})),
            None => json!({}),
        };
        if let Some(map) = gc_obj.as_object_mut() {
            map.insert("id".to_string(), json!(local_gc_hash));
        }

        let my_relay = self.relay_url();
        let mut reply_obj = json!({
            "type": "SYNC_HELLO_ACK",
            "v": PROTOCOL_VERSION,
            "ok": true,
            "root": root_hash,
            "files": local_files_hash,
            "seq": seq,
            "gc": gc_obj,
        });
        if !my_relay.is_empty() {
            if let Some(map) = reply_obj.as_object_mut() {
                map.insert("relay".to_string(), json!(my_relay));
            }
        }
        if let Some(dr) = delta_records {
            if let Some(map) = reply_obj.as_object_mut() {
                map.insert("deltaRecords".to_string(), json!(dr));
            }
        }
        Self::reply(send, &reply_obj, &[]).await;

        if !step1_forward.is_empty() {
            self.forward_records_to_other_peers("", &step1_forward).await;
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

    async fn handle_get_gc_state(self: &Arc<Self>, peer_id: &str, msg: &Value, send: ReplySink) {
        let since_seq = msg.get("since").and_then(|v| v.as_u64());
        let remote_gc: Option<GcState> = msg.get("gcState").and_then(decode_gc_state_value);

        let mut trigger_catch_up = false;
        let mut step1_forward: Vec<SyncRecord> = Vec::new();

        let (root_hash, seq, gc_state_out, local_gc_hash, delta_records) = {
            let mut store = self.store.lock().await;
            let mut same_gen = false;

            if let Some(ref rgc) = remote_gc {
                if !rgc.group_id.is_empty() {
                    let local_gid = store.gc_state().group_id.clone();
                    if local_gid.is_empty() {
                        trigger_catch_up = true;
                    } else if local_gid == rgc.group_id {
                        let lg = store.gc_state().generation;
                        let lgid = store.gc_state().gen_id.clone();
                        match gen_compare(lg, &lgid, rgc.generation, &rgc.gen_id) {
                            Ordering::Equal => {
                                same_gen = true;
                                if merge_gc_state_same_gen(
                                    store.gc_state_mut(),
                                    rgc,
                                    &self.endpoint_id,
                                ) {
                                    let _ = store.persist_gc_state();
                                }
                                if let Ok((step1, _)) = store.run_compaction(&self.endpoint_id) {
                                    step1_forward = step1;
                                }
                            }
                            Ordering::Less => {
                                trigger_catch_up = true;
                            }
                            Ordering::Greater => {}
                        }
                    }
                }
            }

            let root = store.root_hash().to_string();
            let cur_seq = store.current_seq();
            let gc_snap = store.gc_state().clone();
            let gc_hash = compute_gc_state_hash(&gc_snap);
            let delta = if same_gen {
                since_seq.and_then(|s| {
                    if s < cur_seq {
                        let (recs, overflow) = store.records_since_seq(s, RECORD_BATCH_SIZE);
                        if !overflow && !recs.is_empty() {
                            Some(recs)
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                })
            } else {
                None
            };
            (root, cur_seq, gc_snap, gc_hash, delta)
        };

        let mut reply_obj = json!({
            "type": "GET_GC_STATE_ACK",
            "v": PROTOCOL_VERSION,
            "ok": true,
            "root": root_hash,
            "seq": seq,
            "gc": { "id": local_gc_hash },
            "gcState": encode_gc_state(&gc_state_out),
        });
        if let Some(dr) = delta_records {
            if let Some(map) = reply_obj.as_object_mut() {
                map.insert("deltaRecords".to_string(), json!(dr));
            }
        }
        Self::reply(send, &reply_obj, &[]).await;

        if !step1_forward.is_empty() {
            self.forward_records_to_other_peers("", &step1_forward).await;
        }
        if trigger_catch_up {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(100)).await;
                gw.sync_with_peer(&pid).await;
            });
        }
    }

    async fn handle_sync_buckets(&self, msg: &Value, send: ReplySink) {
        let peer_buckets: Vec<String> = msg
            .get("bucketHashes")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        let diff_buckets: HashMap<String, HashMap<String, String>> = {
            let store = self.store.lock().await;
            let mut diff = HashMap::new();
            for (idx, our_bh) in store.bucket_hashes().iter().enumerate() {
                let peer_bh = peer_buckets.get(idx).map(|s| s.as_str()).unwrap_or("");
                if our_bh != peer_bh {
                    diff.insert(idx.to_string(), store.bucket_entries(idx));
                }
            }
            diff
        };

        Self::reply(
            send,
            &json!({
                "type": "SYNC_BUCKETS_ACK",
                "v": PROTOCOL_VERSION,
                "ok": true,
                "diffBuckets": diff_buckets,
            }),
            &[],
        )
        .await;
    }

    async fn handle_get_records(&self, msg: &Value, send: ReplySink) {
        let keys: Vec<String> = msg
            .get("keys")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        let records: Vec<SyncRecord> = {
            let store = self.store.lock().await;
            keys.iter()
                .take(RECORD_BATCH_SIZE)
                .filter_map(|k| store.get_record(k))
                .collect()
        };

        Self::reply(
            send,
            &json!({
                "type": "GET_RECORDS_ACK",
                "v": PROTOCOL_VERSION,
                "ok": true,
                "records": records,
            }),
            &[],
        )
        .await;
    }

    async fn handle_sync_patch(self: &Arc<Self>, peer_id: &str, msg: &Value, send: ReplySink) {
        let remote_gid = msg
            .get("groupId")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .unwrap_or("");
        let remote_gen = msg.get("gen").and_then(|v| v.as_u64()).unwrap_or(1);
        let remote_gen_id = msg.get("genId").and_then(|v| v.as_str()).unwrap_or("");

        let mismatch_info = {
            let store = self.store.lock().await;
            let gc = store.gc_state();
            if !gc.group_id.is_empty() && !remote_gid.is_empty() {
                if gc.group_id != remote_gid
                    || gen_compare(gc.generation, &gc.gen_id, remote_gen, remote_gen_id) != Ordering::Equal
                {
                    let peer_ahead = gc.group_id == remote_gid
                        && gen_compare(gc.generation, &gc.gen_id, remote_gen, remote_gen_id)
                            == Ordering::Less;
                    Some((gc.group_id.clone(), gc.generation, gc.gen_id.clone(), peer_ahead))
                } else {
                    None
                }
            } else {
                None
            }
        };

        if let Some((gid, generation, gen_id, peer_ahead)) = mismatch_info {
            Self::reply(
                send,
                &json!({
                    "ok": false,
                    "v": PROTOCOL_VERSION,
                    "genMismatch": true,
                    "groupId": gid,
                    "gen": generation,
                    "genId": gen_id,
                    "error": "Sync generation mismatch",
                }),
                &[],
            )
            .await;
            if peer_ahead {
                let gw = Arc::clone(self);
                let pid = peer_id.to_string();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    gw.sync_with_peer(&pid).await;
                });
            }
            return;
        }

        let records: Vec<SyncRecord> = msg
            .get("records")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        self.apply_incoming_records(peer_id, &records, Some(send))
            .await;
    }

    // -------------------------------------------------------------------------
    // Unified Content-Addressed Binary Blob Serving (`GET_BLOB`)
    // -------------------------------------------------------------------------

    async fn handle_get_blob(&self, msg: &Value, send: ReplySink) {
        let kind = msg.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        let hash = msg.get("hash").and_then(|v| v.as_str()).unwrap_or("");
        if kind.is_empty() || hash.is_empty() {
            Self::reply(
                send,
                &json!({ "ok": false, "error": "Missing kind or hash" }),
                &[],
            )
            .await;
            return;
        }

        match kind {
            "cover" => {
                let (meta, bytes) = {
                    let store = self.store.lock().await;
                    let Ok(bytes) = store.read_cover_file(hash) else {
                        drop(store);
                        Self::reply(send, &json!({ "ok": false, "error": "Cover not found" }), &[])
                            .await;
                        return;
                    };
                    let meta = json!({
                        "ok": true,
                        "v": PROTOCOL_VERSION,
                        "kind": "cover",
                        "hash": hash,
                        "mimeType": store.cover_mime(hash),
                    });
                    (meta, bytes)
                };
                Self::reply(send, &meta, &bytes).await;
            }
            "font" => {
                let (meta, bytes) = {
                    let store = self.store.lock().await;
                    let Ok(bytes) = store.read_font_file(hash) else {
                        drop(store);
                        Self::reply(
                            send,
                            &json!({ "ok": false, "error": "Font blob not found" }),
                            &[],
                        )
                        .await;
                        return;
                    };
                    let meta = json!({
                        "ok": true,
                        "v": PROTOCOL_VERSION,
                        "kind": "font",
                        "hash": hash,
                        "blobSize": bytes.len(),
                    });
                    (meta, bytes)
                };
                Self::reply(send, &meta, &bytes).await;
            }
            "book" => {
                let req_offset = msg.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                let (meta, slice_bytes) = {
                    let store = self.store.lock().await;
                    let lb = store.local_book(hash);
                    if !lb.has_file || lb.hidden_locally {
                        drop(store);
                        Self::reply(
                            send,
                            &json!({ "ok": false, "error": "Not downloaded on gateway" }),
                            &[],
                        )
                        .await;
                        return;
                    }
                    let Ok(bytes) = store.read_book_file(hash) else {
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
                        "kind": "book",
                        "hash": hash,
                        "fileName": store.book_file_name(hash),
                        "fileSize": bytes.len(),
                        "offset": offset,
                        "mimeType": store.book_mime_type(hash),
                    });
                    (meta, bytes[offset..].to_vec())
                };
                Self::reply(send, &meta, &slice_bytes).await;
            }
            other => {
                Self::reply(
                    send,
                    &json!({ "ok": false, "error": format!("Unknown blob kind: {other}") }),
                    &[],
                )
                .await;
            }
        }
    }

    async fn handle_webrtc_get_book(&self, msg: &Value, send: ReplySink) {
        let Some(offer_sdp) = msg
            .get("sdp")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        else {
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
        let (meta_base, slice_bytes, effective_stun) = {
            let store = self.store.lock().await;
            let lb = store.local_book(content_hash);
            if !lb.has_file || lb.hidden_locally {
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
                content_hash.to_string(),
                store.book_file_name(content_hash),
                bytes.len(),
                offset,
                store.book_mime_type(content_hash),
            );
            let stun = self
                .stun_servers_override
                .clone()
                .or_else(|| store.shared_stun_servers());
            (meta, bytes[offset..].to_vec(), stun)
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
    // Outgoing Sync (1-RTT Hello -> 64-Bucket Merkle Diff -> Chunked Transfer)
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
        self.sync_with_peer_round(peer_id, false).await
    }

    fn sync_with_peer_round<'a>(
        self: &'a Arc<Self>,
        peer_id: &'a str,
        is_follow_up: bool,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
        let (relay_url, local_files_hash, mut local_root_hash, since_seq, local_gc) = {
            let store = self.store.lock().await;
            if !store.is_device_active(peer_id) {
                bail!("Peer is not active");
            }
            let relay = store.device_relay_url(peer_id);
            let fh = compute_local_files_hash(&store.local_file_hashes());
            let root = store.root_hash().to_string();
            let seq = store.peer_meta(peer_id).last_remote_seq;
            let gc = store.gc_state().clone();
            (relay, fh, root, seq, gc)
        };

        let relay_hint = if relay_url.is_empty() {
            None
        } else {
            Some(relay_url.as_str())
        };

        let local_gc_hash = compute_gc_state_hash(&local_gc);
        let local_gc_data = encode_gc_data(&local_gc);
        let mut gc_obj = serde_json::to_value(&local_gc_data).unwrap_or_else(|_| json!({}));
        if let Some(map) = gc_obj.as_object_mut() {
            map.insert("id".to_string(), json!(local_gc_hash));
        }
        let my_relay = self.relay_url();
        let mut hello_req = json!({
            "type": "SYNC_HELLO",
            "v": PROTOCOL_VERSION,
            "root": local_root_hash,
            "files": local_files_hash,
            "gc": gc_obj,
        });
        if !my_relay.is_empty() {
            if let Some(map) = hello_req.as_object_mut() {
                map.insert("relay".to_string(), json!(my_relay));
            }
        }
        if let Some(s) = since_seq {
            if let Some(map) = hello_req.as_object_mut() {
                map.insert("since".to_string(), json!(s));
            }
        }

        // 1. 1-RTT SYNC_HELLO (gc.id hashes static header; {base,floor,seen} folded into gc)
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

        // Persist ephemeral peer meta (never touches sync_records!)
        {
            let store = self.store.lock().await;
            let _ = store.update_peer_meta(peer_id, |pm| {
                pm.last_seen_at = now_ms();
                if let Some(r) = hello_ack.get("relay").and_then(|v| v.as_str()) {
                    if !r.is_empty() {
                        pm.relay_hint = r.to_string();
                    }
                }
            });
        }

        let mut remote_root_hash = hello_ack
            .get("root")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let mut remote_seq = hello_ack.get("seq").and_then(|v| v.as_u64());
        let mut remote_delta_records: Option<Vec<SyncRecord>> = hello_ack
            .get("deltaRecords")
            .and_then(|v| serde_json::from_value::<Vec<SyncRecord>>(v.clone()).ok());

        let ack_gc_obj = hello_ack.get("gc").filter(|v| v.is_object());
        let remote_gc: Option<GcState> = if ack_gc_obj
            .and_then(|v| v.get("id"))
            .and_then(|v| v.as_str())
            .is_some_and(|h| !h.is_empty() && h == local_gc_hash)
        {
            Some(decode_gc_data_with_meta(ack_gc_obj, &local_gc))
        } else {
            let fresh_local_gc = self.store.lock().await.gc_state().clone();
            let mut gc_req = json!({
                "type": "GET_GC_STATE",
                "v": PROTOCOL_VERSION,
                "gcState": encode_gc_state(&fresh_local_gc),
            });
            if let Some(s) = since_seq {
                if let Some(map) = gc_req.as_object_mut() {
                    map.insert("since".to_string(), json!(s));
                }
            }
            let (gc_resp, _) = self
                .send_rpc(
                    peer_id,
                    relay_hint,
                    &gc_req.to_string(),
                    &[],
                    MAX_RPC_BODY_BYTES,
                )
                .await?;
            let gc_ack: Value = serde_json::from_str(&gc_resp)?;
            if !gc_ack.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                bail!(
                    "GET_GC_STATE failed: {}",
                    gc_ack
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown")
                );
            }
            if let Some(rh) = gc_ack
                .get("root")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                remote_root_hash = rh.to_string();
            }
            if let Some(s) = gc_ack.get("seq").and_then(|v| v.as_u64()) {
                remote_seq = Some(s);
            }
            if let Some(dv) = gc_ack.get("deltaRecords") {
                if let Ok(recs) = serde_json::from_value::<Vec<SyncRecord>>(dv.clone()) {
                    if !recs.is_empty() {
                        remote_delta_records = Some(recs);
                    }
                }
            }
            gc_ack.get("gcState").and_then(decode_gc_state_value)
        };

        // Check generation alignment before exchanging/merging records
        if let Some(ref rgc) = remote_gc {
            if !rgc.group_id.is_empty() {
                if local_gc.group_id.is_empty() {
                    self.catch_up_generation_from_peer(peer_id, relay_hint, rgc.clone())
                        .await?;
                    return Ok(());
                }
                if local_gc.group_id == rgc.group_id {
                    match gen_compare(local_gc.generation, &local_gc.gen_id, rgc.generation, &rgc.gen_id) {
                        Ordering::Less => {
                            self.catch_up_generation_from_peer(peer_id, relay_hint, rgc.clone())
                                .await?;
                            return Ok(());
                        }
                        Ordering::Greater => {
                            // Peer is behind our generation; let it catch up from us
                            return Ok(());
                        }
                        Ordering::Equal => {}
                    }
                }
            }
        } else if !local_gc.group_id.is_empty() {
            return Ok(());
        }

        let mut step1_forward: Vec<SyncRecord> = Vec::new();
        if let Some(ref rgc) = remote_gc {
            if !rgc.group_id.is_empty() && local_gc.group_id == rgc.group_id {
                let mut store = self.store.lock().await;
                if merge_gc_state_same_gen(store.gc_state_mut(), rgc, &self.endpoint_id) {
                    let _ = store.persist_gc_state();
                }
                if let Ok((step1, deleted)) = store.run_compaction(&self.endpoint_id) {
                    step1_forward.extend(step1);
                    if deleted > 0 || !step1_forward.is_empty() {
                        local_root_hash = store.root_hash().to_string();
                    }
                }
            }
        }

        if let Some(seq) = remote_seq {
            let store = self.store.lock().await;
            let _ = store.update_peer_meta(peer_id, |pm| pm.last_remote_seq = Some(seq));
        }

        if let Some(delta_recs) = remote_delta_records {
            if !delta_recs.is_empty() {
                self.apply_incoming_records(peer_id, &delta_recs, None)
                    .await;
                local_root_hash = self.store.lock().await.root_hash().to_string();
            }
        }

        if let Some(rfh) = hello_ack.get("files").and_then(|v| v.as_str()) {
            self.sync_peer_local_files(peer_id, relay_hint, rfh).await;
        }

        // Fast path: identical rootHash -> FULL CONVERGENCE in 1 RTT!
        if !remote_root_hash.is_empty() && remote_root_hash == local_root_hash {
            if let Some(ref rgc) = remote_gc {
                if !rgc.group_id.is_empty() && local_gc.group_id == rgc.group_id {
                    let mut store = self.store.lock().await;
                    if advance_self_seen_from_peer(
                        store.gc_state_mut(),
                        &self.endpoint_id,
                        peer_id,
                        rgc,
                    ) {
                        let _ = store.persist_gc_state();
                    }
                    if let Ok((step1, _)) = store.run_compaction(&self.endpoint_id) {
                        step1_forward.extend(step1);
                    }
                }
            }
            if !step1_forward.is_empty() {
                self.forward_records_to_other_peers("", &step1_forward).await;
            }
            self.spawn_missing_assets_from_peer(peer_id).await;
            return Ok(());
        }

        // 2. 64-Bucket Merkle Diff
        let local_bucket_hashes: Vec<String> = {
            let store = self.store.lock().await;
            store.bucket_hashes().to_vec()
        };
        let (buckets_resp, _) = self
            .send_rpc(
                peer_id,
                relay_hint,
                &json!({
                    "type": "SYNC_BUCKETS",
                    "v": PROTOCOL_VERSION,
                    "bucketHashes": local_bucket_hashes,
                })
                .to_string(),
                &[],
                MAX_RPC_BODY_BYTES,
            )
            .await?;
        let buckets_ack: Value = serde_json::from_str(&buckets_resp)?;
        if !buckets_ack.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            bail!("SYNC_BUCKETS failed");
        }

        let diff_buckets: HashMap<String, HashMap<String, String>> = buckets_ack
            .get("diffBuckets")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        let peer_compacted_floor = remote_gc
            .as_ref()
            .map(|rgc| compute_compacted_floor(rgc, peer_id))
            .unwrap_or_default();

        let (want_keys, push_records, local_compacted_deletes) = {
            let store = self.store.lock().await;
            let mut want = Vec::new();
            let mut push = Vec::new();
            let mut del_local = Vec::new();
            for (idx_str, peer_map) in &diff_buckets {
                let Ok(idx) = idx_str.parse::<usize>() else {
                    continue;
                };
                if idx >= crate::model::NUM_BUCKETS {
                    continue;
                }
                let our_map = store.bucket_entries(idx);
                let mut all_keys: HashSet<&String> = our_map.keys().collect();
                all_keys.extend(peer_map.keys());
                for k in all_keys {
                    let our_h = our_map.get(k);
                    let peer_h = peer_map.get(k);
                    if our_h == peer_h {
                        continue;
                    }
                    if peer_h.is_some() {
                        want.push(k.clone());
                    }
                    if our_h.is_some() {
                        if let Some(rec) = store.get_record(k) {
                            if peer_h.is_none()
                                && is_hlc_at_or_below_floor(&rec.hlc, &peer_compacted_floor)
                            {
                                del_local.push(k.clone());
                            } else {
                                push.push(rec);
                            }
                        }
                    }
                }
            }
            // Drop any orphan auxiliary keys for books whose meta was just compacted away
            let compacted_books: HashSet<String> = del_local
                .iter()
                .filter_map(|k| match parse_sync_key(k) {
                    Some(ParsedKey::Book {
                        content_hash,
                        field: "meta",
                    }) => Some(content_hash.to_string()),
                    _ => None,
                })
                .collect();
            if !compacted_books.is_empty() {
                push.retain(|rec| {
                    if let Some(ch) = crate::model::book_content_hash_from_key(&rec.key) {
                        if compacted_books.contains(ch) {
                            del_local.push(rec.key.clone());
                            return false;
                        }
                    }
                    true
                });
            }
            (want, push, del_local)
        };

        if !local_compacted_deletes.is_empty() {
            let mut store = self.store.lock().await;
            let _ = store.delete_records_batch(&local_compacted_deletes);
            let _ = store.gc_unreferenced_blobs();
        }

        // 3. Pull missing/differing records in bounded chunks, then apply atomically
        let mut pulled_records = Vec::new();
        for chunk in want_keys.chunks(RECORD_BATCH_SIZE) {
            let (get_resp, _) = self
                .send_rpc(
                    peer_id,
                    relay_hint,
                    &json!({
                        "type": "GET_RECORDS",
                        "v": PROTOCOL_VERSION,
                        "keys": chunk,
                    })
                    .to_string(),
                    &[],
                    MAX_RPC_BODY_BYTES,
                )
                .await?;
            let get_ack: Value = serde_json::from_str(&get_resp)?;
            if !get_ack.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                bail!("GET_RECORDS failed");
            }
            if let Ok(recs) = serde_json::from_value::<Vec<SyncRecord>>(
                get_ack.get("records").cloned().unwrap_or(Value::Null),
            ) {
                pulled_records.extend(recs);
            }
        }
        if !pulled_records.is_empty() {
            self.apply_incoming_records(peer_id, &pulled_records, None)
                .await;
        }

        // 4. Push our differing records in bounded chunks
        let gc_hdr = {
            let store = self.store.lock().await;
            let gc = store.gc_state();
            (gc.group_id.clone(), gc.generation, gc.gen_id.clone())
        };
        for chunk in push_records.chunks(RECORD_BATCH_SIZE) {
            let (patch_resp, _) = self
                .send_rpc(
                    peer_id,
                    relay_hint,
                    &json!({
                        "type": "SYNC_PATCH",
                        "v": PROTOCOL_VERSION,
                        "groupId": gc_hdr.0,
                        "gen": gc_hdr.1,
                        "genId": gc_hdr.2,
                        "records": chunk,
                    })
                    .to_string(),
                    &[],
                    MAX_RPC_BODY_BYTES,
                )
                .await?;
            let patch_ack: Value = serde_json::from_str(&patch_resp)?;
            if !patch_ack.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                if patch_ack
                    .get("genMismatch")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    break;
                }
                bail!("SYNC_PATCH failed");
            }
        }

        if !step1_forward.is_empty() {
            self.forward_records_to_other_peers("", &step1_forward).await;
        }

        if !is_follow_up
            && (!pulled_records.is_empty()
                || !push_records.is_empty()
                || !local_compacted_deletes.is_empty())
        {
            let _ = self.sync_with_peer_round(peer_id, true).await;
            return Ok(());
        }

        self.spawn_missing_assets_from_peer(peer_id).await;
        Ok(())
        })
    }

    /// Headless automatic snapshot catch-up when the gateway is behind a peer's
    /// `(groupId, gen, genId)` (e.g. after a user-initiated generation rollover).
    async fn catch_up_generation_from_peer(
        self: &Arc<Self>,
        peer_id: &str,
        relay_hint: Option<&str>,
        remote_gc: GcState,
    ) -> Result<()> {
        info!(
            "Catching up to sync group {} gen {} from peer {peer_id}",
            remote_gc.group_id, remote_gc.generation
        );
        let empty_buckets = vec![String::new(); NUM_BUCKETS];
        let (buckets_resp, _) = self
            .send_rpc(
                peer_id,
                relay_hint,
                &json!({
                    "type": "SYNC_BUCKETS",
                    "v": PROTOCOL_VERSION,
                    "bucketHashes": empty_buckets,
                })
                .to_string(),
                &[],
                MAX_RPC_BODY_BYTES,
            )
            .await?;
        let buckets_ack: Value = serde_json::from_str(&buckets_resp)?;
        if !buckets_ack.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            bail!("Snapshot SYNC_BUCKETS failed");
        }
        let diff_buckets: HashMap<String, HashMap<String, String>> = buckets_ack
            .get("diffBuckets")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        let mut all_keys: Vec<String> = Vec::new();
        for key_map in diff_buckets.values() {
            all_keys.extend(key_map.keys().cloned());
        }

        let mut remote_records: Vec<SyncRecord> = Vec::new();
        for chunk in all_keys.chunks(RECORD_BATCH_SIZE) {
            let (get_resp, _) = self
                .send_rpc(
                    peer_id,
                    relay_hint,
                    &json!({
                        "type": "GET_RECORDS",
                        "v": PROTOCOL_VERSION,
                        "keys": chunk,
                    })
                    .to_string(),
                    &[],
                    MAX_RPC_BODY_BYTES,
                )
                .await?;
            let get_ack: Value = serde_json::from_str(&get_resp)?;
            if !get_ack.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                bail!("Snapshot GET_RECORDS failed");
            }
            if let Ok(recs) = serde_json::from_value::<Vec<SyncRecord>>(
                get_ack.get("records").cloned().unwrap_or(Value::Null),
            ) {
                remote_records.extend(recs);
            }
        }

        let stale_books = {
            let mut store = self.store.lock().await;
            let mut next_gc = normalize_gc_state(&remote_gc);
            advance_self_seen_from_peer(&mut next_gc, &self.endpoint_id, peer_id, &remote_gc);
            for rec in &remote_records {
                if rec.hlc.node == self.endpoint_id {
                    record_self_local_write(&mut next_gc, &self.endpoint_id, &rec.hlc);
                }
            }
            let stale = store.replace_all_records(&remote_records, next_gc)?;
            let _ = store.update_peer_meta(peer_id, |pm| pm.last_remote_seq = None);
            stale
        };

        // Re-ensure our own gateway device records exist in the new generation
        self.ensure_self_device_records(false).await;
        if !stale_books.is_empty() {
            self.broadcast_available_files().await;
        }
        self.spawn_missing_assets_from_peer(peer_id).await;

        // Propagate the new generation to any other connected peers
        let other_peers = {
            let store = self.store.lock().await;
            store
                .active_peer_ids(&self.endpoint_id)
                .into_iter()
                .filter(|id| id != peer_id)
                .collect::<Vec<_>>()
        };
        for other in other_peers {
            if self.is_peer_connected(&other).await {
                let gw = Arc::clone(self);
                tokio::spawn(async move {
                    gw.sync_with_peer(&other).await;
                });
            }
        }
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Universal Incoming Record Merger & Hub Forwarder
    // -------------------------------------------------------------------------

    async fn apply_incoming_records(
        self: &Arc<Self>,
        source_peer_id: &str,
        incoming: &[SyncRecord],
        reply_after_persist: Option<ReplySink>,
    ) {
        if incoming.is_empty() {
            if let Some(send) = reply_after_persist {
                Self::reply(send, &json!({ "ok": true, "v": PROTOCOL_VERSION }), &[]).await;
            }
            return;
        }

        let mut forward_records: Vec<SyncRecord> = Vec::new();
        let mut ack_records_for_source: Vec<SyncRecord> = Vec::new();
        let mut covers_to_fetch: Vec<String> = Vec::new();
        let mut fonts_to_fetch: Vec<String> = Vec::new();
        let mut files_to_fetch: Vec<String> = Vec::new();
        let mut newly_added_peers: Vec<String> = Vec::new();
        let mut newly_removed_peers: Vec<String> = Vec::new();
        let mut self_was_removed = false;
        let mut deleted_any_file = false;

        {
            let mut store = self.store.lock().await;

            // Capture previous device active flags for any incoming device membership keys
            let mut prev_active: HashMap<String, bool> = HashMap::new();
            for rec in incoming {
                if let Some(ParsedKey::Device {
                    device_id,
                    field: "member",
                }) = parse_sync_key(&rec.key)
                {
                    prev_active
                        .entry(device_id.to_string())
                        .or_insert_with(|| store.is_device_active(device_id));
                }
            }

            let compacted_floor = store.compacted_floor_for(&self.endpoint_id);
            let changed = match store.merge_records_batch_guarded(incoming, Some(&compacted_floor))
            {
                Ok(c) => c,
                Err(e) => {
                    warn!("Failed to persist incoming sync records: {e}");
                    Vec::new()
                }
            };

            let mut touched_books: HashSet<String> = HashSet::new();

            for rec in &changed {
                forward_records.push(rec.clone());
                let Some(parsed) = parse_sync_key(&rec.key) else {
                    continue;
                };
                match parsed {
                    ParsedKey::Device {
                        device_id,
                        field: "member",
                    } => {
                        let was = prev_active.get(device_id).copied().unwrap_or(false);
                        let now_active = store.is_device_active(device_id);
                        if device_id == self.endpoint_id {
                            if was && !now_active {
                                self_was_removed = true;
                            }
                        } else if !was && now_active {
                            newly_added_peers.push(device_id.to_string());
                        } else if was && !now_active {
                            newly_removed_peers.push(device_id.to_string());
                        }
                    }
                    ParsedKey::Device {
                        device_id,
                        field: "profile",
                    } => {
                        if device_id == self.endpoint_id {
                            let name = store.device_name_for(device_id);
                            let _ = store.set_device_name(name);
                        }
                    }
                    ParsedKey::Book { content_hash, .. } => {
                        touched_books.insert(content_hash.to_string());
                    }
                    ParsedKey::Font { .. } => {
                        let deleted = rec
                            .value
                            .get("deleted")
                            .and_then(|b| b.as_bool())
                            .unwrap_or(false);
                        if !deleted {
                            if let Some(bh) = rec
                                .value
                                .get("blobHash")
                                .and_then(|s| s.as_str())
                                .filter(|s| !s.is_empty())
                            {
                                if !store.has_font_on_disk(bh) {
                                    fonts_to_fetch.push(bh.to_string());
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }

            // Reconcile local book state (purged cleanup, delete honoring, undelete, cover & book fetches)
            let my_id = self.endpoint_id.clone();
            let mut saw_purged = false;
            for ch in touched_books {
                if store.book_is_purged(&ch) {
                    saw_purged = true;
                    if store.local_book(&ch).has_file {
                        deleted_any_file = true;
                    }
                    let _ = store.delete_local_book(&ch);
                    continue;
                }
                if store.book_is_globally_deleted(&ch) {
                    if let Some((proposed_by, proposed_at, _)) = store.book_delete_info(&ch) {
                        let pkey = format!("{proposed_by}:{proposed_at}");
                        let mut lb = store.local_book(&ch);
                        if !lb.hidden_locally && proposed_by != my_id {
                            let title = store.book_title(&ch);
                            info!("Honoring delete request for \"{title}\" ({ch})");
                            if let Err(e) = store.delete_book_file(&ch) {
                                warn!("Failed to delete book file {ch}: {e}");
                            }
                            if lb.has_file {
                                deleted_any_file = true;
                            }
                            lb.has_file = false;
                            lb.hidden_locally = true;
                            lb.dismissed_proposals.insert(pkey.clone(), now_ms());
                            let _ = store.save_local_book(&ch, &lb);
                        }
                        if !store.book_has_delack(&ch, &my_id, &pkey) {
                            if let Ok(Some(ack_rec)) = store.put_local_record(
                                key_book_delack(&ch, &my_id),
                                &my_id,
                                json!({ "proposalKey": pkey, "acked": true }),
                            ) {
                                forward_records.push(ack_rec.clone());
                                ack_records_for_source.push(ack_rec);
                            }
                        }
                    }
                } else {
                    // If book was undeleted globally, unhide locally so gateway re-downloads it
                    let mut lb = store.local_book(&ch);
                    if lb.hidden_locally {
                        if let Some((_, p, c)) = store.book_delete_info(&ch) {
                            if c > p {
                                lb.hidden_locally = false;
                                let _ = store.save_local_book(&ch, &lb);
                            }
                        }
                    }
                    if !lb.hidden_locally {
                        if let Some(cov_hash) = store.book_cover_hash(&ch) {
                            if !store.has_cover_on_disk(&cov_hash) {
                                covers_to_fetch.push(cov_hash);
                            }
                        }
                        if !lb.has_file {
                            files_to_fetch.push(ch);
                        }
                    }
                }
            }
            if saw_purged {
                let _ = store.run_compaction(&self.endpoint_id);
            }
        }

        if let Some(send) = reply_after_persist {
            Self::reply(send, &json!({ "ok": true, "v": PROTOCOL_VERSION }), &[]).await;
        }

        if self_was_removed {
            warn!("Gateway was removed from the sync group by another peer; disconnecting peers");
            let all_peer_ids = self.store.lock().await.all_device_ids();
            for pid in all_peer_ids {
                if pid != self.endpoint_id {
                    self.disconnect_peer(&pid).await;
                }
            }
            return;
        }

        for pid in newly_removed_peers {
            self.disconnect_peer(&pid).await;
            info!("Removed peer from roster: {pid}");
        }

        if deleted_any_file {
            self.broadcast_available_files().await;
        }

        covers_to_fetch.sort();
        covers_to_fetch.dedup();
        fonts_to_fetch.sort();
        fonts_to_fetch.dedup();

        // Prefetch small cover/font blobs before forwarding so other peers' GET_BLOB succeeds on 1st try
        if !forward_records.is_empty()
            && !source_peer_id.is_empty()
            && (!covers_to_fetch.is_empty() || !fonts_to_fetch.is_empty())
        {
            let mut handles = Vec::with_capacity(covers_to_fetch.len() + fonts_to_fetch.len());
            for cov_hash in covers_to_fetch.drain(..) {
                let gw = Arc::clone(self);
                let pid = source_peer_id.to_string();
                handles.push(tokio::spawn(async move {
                    gw.fetch_cover_blob_from_peer(&pid, &cov_hash).await;
                }));
            }
            for blob_hash in fonts_to_fetch.drain(..) {
                let gw = Arc::clone(self);
                let pid = source_peer_id.to_string();
                handles.push(tokio::spawn(async move {
                    gw.fetch_font_blob_from_peer(&pid, &blob_hash).await;
                }));
            }
            let _ = tokio::time::timeout(Duration::from_secs(3), async move {
                for h in handles {
                    let _ = h.await;
                }
            })
            .await;
        }

        if !forward_records.is_empty() {
            self.forward_records_to_other_peers(source_peer_id, &forward_records)
                .await;
        }

        if !ack_records_for_source.is_empty() && !source_peer_id.is_empty() {
            self.push_records_to_peer(source_peer_id, &ack_records_for_source)
                .await;
        }

        for pid in newly_added_peers {
            info!("Discovered new peer via device sync: {pid}");
            let gw = Arc::clone(self);
            tokio::spawn(async move {
                gw.sync_with_peer(&pid).await;
            });
        }

        for cov_hash in covers_to_fetch {
            let gw = Arc::clone(self);
            let pid = source_peer_id.to_string();
            tokio::spawn(async move {
                gw.fetch_cover_blob_from_peer(&pid, &cov_hash).await;
            });
        }

        for blob_hash in fonts_to_fetch {
            let gw = Arc::clone(self);
            let pid = source_peer_id.to_string();
            tokio::spawn(async move {
                gw.fetch_font_blob_from_peer(&pid, &blob_hash).await;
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

    async fn push_records_to_peer(self: &Arc<Self>, peer_id: &str, records: &[SyncRecord]) {
        if records.is_empty() || peer_id.is_empty() || peer_id == self.endpoint_id {
            return;
        }
        if !self.is_peer_connected(peer_id).await {
            return;
        }
        let (relay, gc_hdr) = {
            let store = self.store.lock().await;
            if !store.is_device_active(peer_id) {
                return;
            }
            let gc = store.gc_state();
            (
                store.device_relay_url(peer_id),
                (gc.group_id.clone(), gc.generation, gc.gen_id.clone()),
            )
        };
        let relay_opt = if relay.is_empty() {
            None
        } else {
            Some(relay.as_str())
        };
        for chunk in records.chunks(RECORD_BATCH_SIZE) {
            let payload = json!({
                "type": "SYNC_PATCH",
                "v": PROTOCOL_VERSION,
                "groupId": gc_hdr.0,
                "gen": gc_hdr.1,
                "genId": gc_hdr.2,
                "records": chunk,
            })
            .to_string();
            let _ = self
                .send_rpc(peer_id, relay_opt, &payload, &[], MAX_RPC_BODY_BYTES)
                .await;
        }
    }

    async fn forward_records_to_other_peers(
        self: &Arc<Self>,
        exclude_peer_id: &str,
        records: &[SyncRecord],
    ) {
        if records.is_empty() {
            return;
        }
        let (peers, gc_hdr): (Vec<(String, String)>, (String, u64, String)) = {
            let store = self.store.lock().await;
            let list = store
                .active_peer_ids(&self.endpoint_id)
                .into_iter()
                .filter(|id| id != exclude_peer_id)
                .map(|id| {
                    let r = store.device_relay_url(&id);
                    (id, r)
                })
                .collect();
            let gc = store.gc_state();
            (list, (gc.group_id.clone(), gc.generation, gc.gen_id.clone()))
        };

        let payloads: Vec<String> = records
            .chunks(RECORD_BATCH_SIZE)
            .map(|chunk| {
                json!({
                    "type": "SYNC_PATCH",
                    "v": PROTOCOL_VERSION,
                    "groupId": gc_hdr.0,
                    "gen": gc_hdr.1,
                    "genId": gc_hdr.2,
                    "records": chunk,
                })
                .to_string()
            })
            .collect();

        for (peer_id, relay) in peers {
            if !self.is_peer_connected(&peer_id).await {
                continue;
            }
            let gw = Arc::clone(self);
            let batches = payloads.clone();
            tokio::spawn(async move {
                let relay_opt = if relay.is_empty() {
                    None
                } else {
                    Some(relay.as_str())
                };
                for body_str in batches {
                    let _ = gw
                        .send_rpc(&peer_id, relay_opt, &body_str, &[], MAX_RPC_BODY_BYTES)
                        .await;
                }
            });
        }
    }

    // -------------------------------------------------------------------------
    // Content-Addressed Asset Fetching (Covers, Fonts, Books)
    // -------------------------------------------------------------------------

    async fn spawn_missing_assets_from_peer(self: &Arc<Self>, peer_id: &str) {
        let (missing_covers, missing_fonts, missing_books) = {
            let store = self.store.lock().await;
            let mut covers = Vec::new();
            let mut books = Vec::new();
            for ch in store.all_book_hashes() {
                let lb = store.local_book(&ch);
                if lb.hidden_locally || store.book_is_globally_deleted(&ch) {
                    continue;
                }
                if let Some(cov_hash) = store.book_cover_hash(&ch) {
                    if !store.has_cover_on_disk(&cov_hash) {
                        covers.push(cov_hash);
                    }
                }
                if !lb.has_file {
                    books.push(ch);
                }
            }
            covers.sort();
            covers.dedup();

            let fonts: Vec<String> = store
                .active_font_blob_hashes()
                .into_iter()
                .filter(|bh| !store.has_font_on_disk(bh))
                .collect();
            (covers, fonts, books)
        };

        for cov_hash in missing_covers {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                gw.fetch_cover_blob_from_peer(&pid, &cov_hash).await;
            });
        }
        for blob_hash in missing_fonts {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                gw.fetch_font_blob_from_peer(&pid, &blob_hash).await;
            });
        }
        for ch in missing_books {
            let gw = Arc::clone(self);
            let pid = peer_id.to_string();
            tokio::spawn(async move {
                gw.download_book_if_needed(Some(&pid), &ch).await;
            });
        }
    }

    async fn fetch_cover_blob_from_peer(self: &Arc<Self>, peer_id: &str, cover_hash: &str) {
        let relay = {
            let store = self.store.lock().await;
            if store.has_cover_on_disk(cover_hash) {
                return;
            }
            store.device_relay_url(peer_id)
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
                    "type": "GET_BLOB",
                    "v": PROTOCOL_VERSION,
                    "kind": "cover",
                    "hash": cover_hash,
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
        if actual_hash != cover_hash {
            warn!("Cover blob SHA-256 mismatch for {cover_hash} (got {actual_hash})");
            return;
        }

        let mime = header
            .get("mimeType")
            .and_then(|v| v.as_str())
            .unwrap_or("image/webp");
        let mut store = self.store.lock().await;
        if let Err(e) = store.write_cover_file(cover_hash, &bytes) {
            warn!("Failed to write cover blob {cover_hash}: {e}");
        } else {
            let _ = store.record_cover_mime(cover_hash, mime);
        }
    }

    async fn fetch_font_blob_from_peer(self: &Arc<Self>, peer_id: &str, blob_hash: &str) {
        let relay = {
            let store = self.store.lock().await;
            if store.has_font_on_disk(blob_hash) {
                return;
            }
            store.device_relay_url(peer_id)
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
                    "type": "GET_BLOB",
                    "v": PROTOCOL_VERSION,
                    "kind": "font",
                    "hash": blob_hash,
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
            let lb = store.local_book(content_hash);
            if lb.has_file || lb.hidden_locally || store.book_is_globally_deleted(content_hash) {
                return;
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
        let (peers, avail, part_path) = {
            let store = self.store.lock().await;
            let list: Vec<(String, String, String)> = store
                .active_peer_ids(&self.endpoint_id)
                .into_iter()
                .map(|id| {
                    let name = store.device_name_for(&id);
                    let relay = store.device_relay_url(&id);
                    (id, name, relay)
                })
                .collect();
            let avail = store.all_peer_available_files();
            let Ok(p) = store.book_part_path(content_hash) else {
                return false;
            };
            (list, avail, p)
        };

        let mut ordered = Vec::new();
        if let Some(pref) = preferred_peer {
            if let Some(p) = peers.iter().find(|(id, _, _)| id == pref) {
                ordered.push(p.clone());
            }
        }
        for p in &peers {
            if ordered.iter().any(|(id, _, _)| id == &p.0) {
                continue;
            }
            if avail.get(&p.0).is_some_and(|s| s.contains(content_hash)) {
                ordered.push(p.clone());
            }
        }
        for p in &peers {
            if ordered.iter().any(|(id, _, _)| id == &p.0) {
                continue;
            }
            if self.is_peer_connected(&p.0).await {
                ordered.push(p.clone());
            }
        }

        for (peer_id, peer_name, relay_url) in ordered {
            let relay = if relay_url.is_empty() {
                None
            } else {
                Some(relay_url.as_str())
            };

            let existing_len = tokio::fs::metadata(&part_path)
                .await
                .map(|m| m.len() as usize)
                .unwrap_or(0);

            let req_header = json!({
                "type": "GET_BLOB",
                "v": PROTOCOL_VERSION,
                "kind": "book",
                "hash": content_hash,
                "offset": existing_len,
            })
            .to_string();

            let ws_conn = self.ws_peers.lock().await.get(&peer_id).cloned();
            let ok_transfer = if let Some(ws) = ws_conn.filter(|w| !w.is_closed()) {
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
                true
            } else {
                let Ok(conn) = self.get_or_connect(&peer_id, relay).await else {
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
                        "Partial download saved for {content_hash} ({} bytes so far) from {peer_name}",
                        fmt_bytes(resp_offset + read_total)
                    );
                    continue;
                }
                true
            };

            if !ok_transfer {
                continue;
            }

            let Ok(bytes) = tokio::fs::read(&part_path).await else {
                continue;
            };
            let actual_hash = sha256_hex(&bytes);
            if actual_hash != content_hash {
                warn!(
                    "SHA-256 mismatch for book {content_hash} from {peer_name} (got {actual_hash}); discarding partial file"
                );
                let _ = tokio::fs::remove_file(&part_path).await;
                continue;
            }

            let store = self.store.lock().await;
            let lb = store.local_book(content_hash);
            if lb.hidden_locally || store.book_is_globally_deleted(content_hash) {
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

            let _ = store.update_local_book(content_hash, |lb| lb.has_file = true);
            let title = store.book_title(content_hash);
            info!(
                "Downloaded book \"{title}\" ({} bytes) from {peer_name}",
                fmt_bytes(bytes.len())
            );
            return true;
        }

        false
    }

    async fn broadcast_available_files(self: &Arc<Self>) {
        let (local_files_hash, root_hash, peers) = {
            let store = self.store.lock().await;
            let fh = compute_local_files_hash(&store.local_file_hashes());
            let root = store.root_hash().to_string();
            let active: Vec<(String, String)> = store
                .active_peer_ids(&self.endpoint_id)
                .into_iter()
                .map(|id| {
                    let r = store.device_relay_url(&id);
                    (id, r)
                })
                .collect();
            (fh, root, active)
        };

        let my_relay = self.relay_url();
        let mut payload_obj = json!({
            "type": "SYNC_HELLO",
            "v": PROTOCOL_VERSION,
            "root": root_hash,
            "files": local_files_hash,
        });
        if !my_relay.is_empty() {
            if let Some(map) = payload_obj.as_object_mut() {
                map.insert("relay".to_string(), json!(my_relay));
            }
        }
        let payload = payload_obj.to_string();

        for (peer_id, relay) in peers {
            if !self.is_peer_connected(&peer_id).await {
                continue;
            }
            let gw = Arc::clone(self);
            let body_str = payload.clone();
            tokio::spawn(async move {
                let relay_opt = if relay.is_empty() {
                    None
                } else {
                    Some(relay.as_str())
                };
                let _ = gw
                    .send_rpc(&peer_id, relay_opt, &body_str, &[], MAX_RPC_BODY_BYTES)
                    .await;
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    use base64::engine::general_purpose::STANDARD as BASE64;
    use futures_util::{SinkExt, StreamExt};
    use iroh::SecretKey;
    use tokio::net::TcpListener;
    use tokio_tungstenite::connect_async;
    use tokio_tungstenite::tungstenite::Message;

    use crate::storage::create_pairing_code_in_db;
    use crate::ws_server::{
        FRAME_GW_AUTH, FRAME_GW_AUTH_OK, FRAME_GW_HELLO, FRAME_RPC_REQ, FRAME_RPC_RESP,
        encode_single_frame, start_ws_server,
    };

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_data_dir(label: &str) -> PathBuf {
        let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "ebr-gw-dbpair-{label}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn send_ws_pair_request(
        ws_port: u16,
        peer_key: &SecretKey,
        peer_name: &str,
        secret: &str,
    ) -> Value {
        let peer_id = peer_key.public().to_string();
        let url = format!("ws://127.0.0.1:{ws_port}/ws?deviceId={peer_id}");
        let (mut ws, _) = connect_async(&url).await.expect("WS connect");

        let hello_msg = ws.next().await.unwrap().unwrap();
        let hello_bytes = match hello_msg {
            Message::Binary(b) => b,
            other => panic!("Expected binary hello, got {other:?}"),
        };
        assert_eq!(hello_bytes[0], FRAME_GW_HELLO);
        let hello: Value = serde_json::from_slice(&hello_bytes[1..]).unwrap();
        let challenge = BASE64
            .decode(hello["challenge"].as_str().unwrap())
            .unwrap();

        let sig = peer_key.sign(&challenge);
        let mut auth_frame = Vec::with_capacity(65);
        auth_frame.push(FRAME_GW_AUTH);
        auth_frame.extend_from_slice(&sig.to_bytes());
        ws.send(Message::Binary(auth_frame.into())).await.unwrap();

        let auth_ok = ws.next().await.unwrap().unwrap();
        let auth_ok_bytes = match auth_ok {
            Message::Binary(b) => b,
            other => panic!("Expected binary auth ok, got {other:?}"),
        };
        assert_eq!(auth_ok_bytes.as_ref(), &[FRAME_GW_AUTH_OK]);

        let req_header = json!({
            "type": "PAIR_REQUEST",
            "v": PROTOCOL_VERSION,
            "secret": secret,
            "device": {
                "deviceId": peer_id,
                "name": peer_name,
                "color": "#3366ff",
                "relayUrl": "",
                "isGateway": false,
            }
        })
        .to_string();
        let req_frame = encode_single_frame(FRAME_RPC_REQ, 1, &req_header, &[]).unwrap();
        ws.send(Message::Binary(req_frame.into())).await.unwrap();

        let resp_msg = ws.next().await.unwrap().unwrap();
        let resp_bytes = match resp_msg {
            Message::Binary(b) => b,
            other => panic!("Expected binary rpc resp, got {other:?}"),
        };
        assert_eq!(resp_bytes[0], FRAME_RPC_RESP);
        let hdr_len = u32::from_be_bytes([
            resp_bytes[5],
            resp_bytes[6],
            resp_bytes[7],
            resp_bytes[8],
        ]) as usize;
        serde_json::from_slice(&resp_bytes[9..9 + hdr_len]).unwrap()
    }

    #[tokio::test]
    async fn db_written_pair_code_pairs_against_running_gateway_and_is_single_use() {
        let dir = temp_data_dir("live");
        let store = Store::open(dir.clone(), Some("TestGW".into())).unwrap();

        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_port = probe.local_addr().unwrap().port();
        drop(probe);

        let public_gw_url = format!("ws://127.0.0.1:{ws_port}/ws");
        let gw = Gateway::start(store, None, false, None, Some(public_gw_url.clone()))
            .await
            .unwrap();
        start_ws_server(Arc::clone(&gw), &format!("127.0.0.1:{ws_port}"))
            .await
            .unwrap();

        // Simulate a separate `ebookreader-gateway print-pair-code` process writing to SQLite
        let code1 = create_pairing_code_in_db(&dir, PAIRING_TTL_MS).unwrap();
        let ticket1 = parse_pairing_code(&code1).unwrap();
        assert_eq!(ticket1.endpoint_id, gw.endpoint_id());
        assert_eq!(ticket1.gateway_url, public_gw_url);
        assert_eq!(ticket1.device_name, "TestGW");
        assert!(ticket1.is_gateway);

        // Generating a second code overwrites the active DB session
        let code2 = create_pairing_code_in_db(&dir, PAIRING_TTL_MS).unwrap();
        let ticket2 = parse_pairing_code(&code2).unwrap();
        assert_ne!(ticket1.secret, ticket2.secret);

        let peer_key = SecretKey::generate();
        let peer_id = peer_key.public().to_string();

        // Superseded code1 is rejected
        let reject = send_ws_pair_request(ws_port, &peer_key, "Phone", &ticket1.secret).await;
        assert_eq!(reject["ok"], false);

        // Active DB code2 succeeds against the running gateway
        let accept = send_ws_pair_request(ws_port, &peer_key, "Phone", &ticket2.secret).await;
        assert_eq!(accept["ok"], true);
        assert_eq!(accept["device"]["deviceId"], gw.endpoint_id());
        assert!(gw.is_active_peer(&peer_id).await);

        // Single-use: replaying code2 from another device is rejected
        let peer2 = SecretKey::generate();
        let replay = send_ws_pair_request(ws_port, &peer2, "Other", &ticket2.secret).await;
        assert_eq!(replay["ok"], false);

        gw.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
