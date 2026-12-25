use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use directories::BaseDirs;
use iroh::SecretKey;
use rand::RngCore;
use rusqlite::{Connection, params};
use serde_json::{Value, json};

use crate::model::{
    GcState, Hlc, HlcMap, ParsedKey, SyncRecord, SyncStateHashes, advance_gc_floor,
    book_content_hash_from_key, compute_compacted_floor, compute_compaction_deletes,
    compute_sync_state_hashes, decode_gc_state_value, derive_initial_group_id, encode_gc_state,
    find_books_ready_for_purge_step1, hlc_is_zero, hlc_max, hlc_tick_monotonic,
    is_blocked_by_purged_book, is_hlc_at_or_below_floor, is_purgeable_tombstone,
    key_book_completed, key_book_cover, key_book_delack, key_book_delete, key_book_meta,
    key_bookmark, key_dev_member, key_dev_profile, key_dev_relay, key_font, key_group_config,
    key_position, key_settings, key_theme, merge_sync_record, normalize_gc_state, now_ms,
    parse_sync_key, prune_retired_seen_rows, record_self_local_write,
};

pub const STATE_SCHEMA_VERSION: u32 = 3;

#[derive(Debug, Clone, Default)]
pub struct LocalBookState {
    pub has_file: bool,
    pub hidden_locally: bool,
    pub dismissed_proposals: HashMap<String, u64>,
}

#[derive(Debug, Clone, Default)]
pub struct PeerMeta {
    pub last_seen_at: u64,
    pub relay_hint: String,
    pub available_files: HashSet<String>,
    pub local_files_hash: String,
    pub last_remote_seq: Option<u64>,
}

pub struct Store {
    data_dir: PathBuf,
    conn: Connection,
    device_name: String,
    next_seq: u64,
    gc_state: GcState,
    last_local_hlc: Hlc,
    records: HashMap<String, (u64, SyncRecord)>,
    local_books: HashMap<String, LocalBookState>,
    peer_meta: HashMap<String, PeerMeta>,
    cover_mimes: HashMap<String, String>,
}

fn init_sqlite_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sync_records (
            key TEXT PRIMARY KEY,
            seq INTEGER NOT NULL,
            hlc TEXT NOT NULL,
            value TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sync_records_seq ON sync_records(seq);
        CREATE TABLE IF NOT EXISTS local_books (
            content_hash TEXT PRIMARY KEY,
            has_file INTEGER NOT NULL DEFAULT 0,
            hidden_locally INTEGER NOT NULL DEFAULT 0,
            dismissed_proposals TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE IF NOT EXISTS peer_meta (
            peer_id TEXT PRIMARY KEY,
            last_seen_at INTEGER NOT NULL DEFAULT 0,
            relay_hint TEXT NOT NULL DEFAULT '',
            available_files TEXT NOT NULL DEFAULT '[]',
            local_files_hash TEXT NOT NULL DEFAULT '',
            last_remote_seq INTEGER
        );
        CREATE TABLE IF NOT EXISTS cover_blobs (
            cover_hash TEXT PRIMARY KEY,
            mime_type TEXT NOT NULL
        );
        ",
    )?;
    Ok(())
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
        params![name],
        |_| Ok(()),
    )
    .is_ok()
}

fn load_legacy_json_table(conn: &Connection, table: &str) -> Result<Vec<(String, Value)>> {
    if !table_exists(conn, table) {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(&format!("SELECT id, data FROM {table}"))?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut out = Vec::new();
    for row in rows {
        let (k, raw) = row?;
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            out.push((k, v));
        }
    }
    Ok(out)
}

impl Store {
    pub fn resolve_data_dir(override_dir: Option<&Path>) -> Result<PathBuf> {
        if let Some(dir) = override_dir {
            return Ok(dir.to_path_buf());
        }
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed).join("ebookreader-gateway"));
            }
        }
        let base = BaseDirs::new().context("Could not determine XDG data directory")?;
        Ok(base.data_dir().join("ebookreader-gateway"))
    }

    pub fn open(data_dir: PathBuf, device_name_override: Option<String>) -> Result<Self> {
        std::fs::create_dir_all(&data_dir)
            .with_context(|| format!("Failed to create data dir {}", data_dir.display()))?;
        std::fs::create_dir_all(data_dir.join("books"))?;
        std::fs::create_dir_all(data_dir.join("covers"))?;
        std::fs::create_dir_all(data_dir.join("fonts"))?;

        let db_path = data_dir.join("state.db");
        let conn = Connection::open(&db_path)
            .with_context(|| format!("Failed to open SQLite DB {}", db_path.display()))?;
        init_sqlite_schema(&conn)?;

        let mut schema_ver: u32 = 0;
        let mut device_name = String::new();
        let mut next_seq: u64 = 0;
        let mut legacy_group_config: Option<Value> = None;
        let mut gc_state = GcState::default();
        let mut last_local_hlc = Hlc::default();

        {
            let mut stmt = conn.prepare("SELECT key, value FROM meta")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (k, v) = row?;
                match k.as_str() {
                    "schema_version" => schema_ver = v.parse().unwrap_or(0),
                    "device_name" => device_name = v,
                    "next_seq" => next_seq = v.parse().unwrap_or(0),
                    "group_config" => legacy_group_config = serde_json::from_str(&v).ok(),
                    "gc_state" => {
                        if let Ok(val) = serde_json::from_str::<Value>(&v) {
                            if let Some(parsed) = decode_gc_state_value(&val) {
                                gc_state = parsed;
                            }
                        }
                    }
                    "last_local_hlc" => {
                        if let Ok(parsed) = serde_json::from_str::<Hlc>(&v) {
                            last_local_hlc = parsed;
                        }
                    }
                    _ => {}
                }
            }
        }

        if let Some(name) = device_name_override {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                device_name = trimmed.to_string();
            }
        }
        if device_name.is_empty() {
            let host = std::env::var("HOSTNAME")
                .or_else(|_| std::fs::read_to_string("/etc/hostname").map(|s| s.trim().to_string()))
                .unwrap_or_default();
            device_name = if host.is_empty() {
                "EbookReader Gateway".to_string()
            } else {
                format!("Gateway ({host})")
            };
        }

        let mut store = Self {
            data_dir,
            conn,
            device_name,
            next_seq,
            gc_state,
            last_local_hlc,
            records: HashMap::new(),
            local_books: HashMap::new(),
            peer_meta: HashMap::new(),
            cover_mimes: HashMap::new(),
        };

        store.load_v3_tables()?;

        // Automatic migration from v2 SQLite tables -> v3 unified sync_records
        if schema_ver > 0 && schema_ver < STATE_SCHEMA_VERSION && store.records.is_empty() {
            store.migrate_from_v2_sqlite(legacy_group_config.as_ref())?;
        }

        // Reconcile local_books.has_file with actual files on disk
        let book_hashes: Vec<String> = store.all_book_hashes();
        for ch in book_hashes {
            let exists = store.data_dir.join("books").join(&ch).is_file();
            let entry = store.local_books.entry(ch.clone()).or_default();
            if entry.has_file != exists {
                entry.has_file = exists;
            }
            store.persist_local_book(&ch)?;
        }

        store.persist_meta()?;
        Ok(store)
    }

    fn load_v3_tables(&mut self) -> Result<()> {
        {
            let mut stmt = self
                .conn
                .prepare("SELECT key, seq, hlc, value FROM sync_records")?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?;
            for row in rows {
                let (key, seq_i, hlc_json, val_json) = row?;
                let seq = seq_i.max(0) as u64;
                if seq > self.next_seq {
                    self.next_seq = seq;
                }
                if let (Ok(hlc), Ok(value)) = (
                    serde_json::from_str::<Hlc>(&hlc_json),
                    serde_json::from_str::<Value>(&val_json),
                ) {
                    self.records
                        .insert(key.clone(), (seq, SyncRecord { key, hlc, value }));
                }
            }
        }

        {
            let mut stmt = self.conn.prepare(
                "SELECT content_hash, has_file, hidden_locally, dismissed_proposals FROM local_books",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?;
            for row in rows {
                let (ch, has_file, hidden, dismissed_json) = row?;
                let dismissed: HashMap<String, u64> =
                    serde_json::from_str(&dismissed_json).unwrap_or_default();
                self.local_books.insert(
                    ch,
                    LocalBookState {
                        has_file: has_file != 0,
                        hidden_locally: hidden != 0,
                        dismissed_proposals: dismissed,
                    },
                );
            }
        }

        {
            let mut stmt = self.conn.prepare(
                "SELECT peer_id, last_seen_at, relay_hint, available_files, local_files_hash, last_remote_seq FROM peer_meta",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<i64>>(5)?,
                ))
            })?;
            for row in rows {
                let (pid, last_seen, relay_hint, files_json, files_hash, seq_opt) = row?;
                let available_files: HashSet<String> =
                    serde_json::from_str(&files_json).unwrap_or_default();
                self.peer_meta.insert(
                    pid,
                    PeerMeta {
                        last_seen_at: last_seen.max(0) as u64,
                        relay_hint,
                        available_files,
                        local_files_hash: files_hash,
                        last_remote_seq: seq_opt.filter(|&s| s >= 0).map(|s| s as u64),
                    },
                );
            }
        }

        {
            let mut stmt = self
                .conn
                .prepare("SELECT cover_hash, mime_type FROM cover_blobs")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (h, m) = row?;
                self.cover_mimes.insert(h, m);
            }
        }

        Ok(())
    }

    fn migrate_from_v2_sqlite(&mut self, legacy_group_config: Option<&Value>) -> Result<()> {
        let now = now_ms();
        let mut recs = Vec::new();

        for (_, v) in load_legacy_json_table(&self.conn, "devices")? {
            let Some(dev_id) = v.get("deviceId").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
                continue;
            };
            let added_at = v.get("addedAt").and_then(|n| n.as_u64()).unwrap_or(0);
            let removed_at = v.get("removedAt").and_then(|n| n.as_u64()).unwrap_or(0);
            let active = added_at > removed_at;
            recs.push(SyncRecord {
                key: key_dev_member(dev_id),
                hlc: Hlc {
                    wall: added_at.max(removed_at).max(1),
                    counter: 0,
                    node: dev_id.to_string(),
                },
                value: json!({ "active": active }),
            });
            let profile_hlc: Hlc = v
                .get("profileHlc")
                .and_then(|h| serde_json::from_value(h.clone()).ok())
                .unwrap_or(Hlc {
                    wall: added_at.max(1),
                    counter: 0,
                    node: dev_id.to_string(),
                });
            recs.push(SyncRecord {
                key: key_dev_profile(dev_id),
                hlc: profile_hlc,
                value: json!({
                    "name": v.get("name").and_then(|s| s.as_str()).unwrap_or("Paired Device"),
                    "color": v.get("color").and_then(|s| s.as_str()).unwrap_or(""),
                    "isGateway": v.get("isGateway").and_then(|b| b.as_bool()).unwrap_or(false),
                }),
            });
            let relay = v.get("relayUrl").and_then(|s| s.as_str()).unwrap_or("");
            if !relay.is_empty() {
                let relay_ts = v
                    .get("relayUpdatedAt")
                    .and_then(|n| n.as_u64())
                    .unwrap_or(added_at.max(1));
                recs.push(SyncRecord {
                    key: key_dev_relay(dev_id),
                    hlc: Hlc {
                        wall: relay_ts,
                        counter: 0,
                        node: dev_id.to_string(),
                    },
                    value: json!({ "relayUrl": relay }),
                });
            }
            let last_seen = v.get("lastSeenAt").and_then(|n| n.as_u64()).unwrap_or(0);
            let pm = self.peer_meta.entry(dev_id.to_string()).or_default();
            pm.last_seen_at = last_seen;
            pm.relay_hint = relay.to_string();
        }

        for (_, v) in load_legacy_json_table(&self.conn, "books")? {
            let Some(ch) = v.get("contentHash").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
                continue;
            };
            let added_at = v.get("addedAt").and_then(|n| n.as_u64()).unwrap_or(now);
            let meta_hlc: Hlc = v
                .get("metaHlc")
                .and_then(|h| serde_json::from_value(h.clone()).ok())
                .unwrap_or(Hlc { wall: added_at, counter: 0, node: "migrated".into() });
            recs.push(SyncRecord {
                key: key_book_meta(ch),
                hlc: meta_hlc,
                value: json!({
                    "title": v.get("title").and_then(|s| s.as_str()).unwrap_or("Untitled"),
                    "author": v.get("author").and_then(|s| s.as_str()).unwrap_or(""),
                    "fileName": v.get("fileName").and_then(|s| s.as_str()).unwrap_or("book.epub"),
                    "fileSize": v.get("fileSize").and_then(|n| n.as_u64()).unwrap_or(0),
                    "mimeType": v.get("mimeType").and_then(|s| s.as_str()).unwrap_or(""),
                    "addedAt": added_at,
                }),
            });
            let completed = v.get("completed").and_then(|b| b.as_bool()).unwrap_or(false);
            let comp_hlc: Hlc = v
                .get("completedHlc")
                .and_then(|h| serde_json::from_value(h.clone()).ok())
                .unwrap_or_default();
            if completed || comp_hlc.wall > 0 || !comp_hlc.node.is_empty() {
                recs.push(SyncRecord {
                    key: key_book_completed(ch),
                    hlc: comp_hlc,
                    value: json!({ "completed": completed }),
                });
            }
            let cover_hash = v
                .get("coverHash")
                .and_then(|s| s.as_str())
                .filter(|s| !s.is_empty());
            let cover_hlc: Hlc = v
                .get("coverHlc")
                .and_then(|h| serde_json::from_value(h.clone()).ok())
                .unwrap_or_default();
            if cover_hash.is_some() || cover_hlc.wall > 0 || !cover_hlc.node.is_empty() {
                recs.push(SyncRecord {
                    key: key_book_cover(ch),
                    hlc: cover_hlc,
                    value: json!({ "coverHash": cover_hash }),
                });
            }
            // Migrate legacy covers/<contentHash> -> content-addressed covers/<coverHash>
            if let Some(cov_h) = cover_hash {
                let old_path = self.data_dir.join("covers").join(ch);
                let new_path = self.data_dir.join("covers").join(cov_h);
                if old_path.is_file() && !new_path.is_file() {
                    let _ = std::fs::copy(&old_path, &new_path);
                    let mime = v
                        .get("coverMimeType")
                        .and_then(|s| s.as_str())
                        .unwrap_or("image/webp");
                    let _ = self.record_cover_mime(cov_h, mime);
                }
            }
            if let Some(ds) = v.get("deleteState").filter(|d| d.is_object()) {
                let proposed_by = ds.get("proposedBy").and_then(|s| s.as_str()).unwrap_or("");
                let proposed_at = ds.get("proposedAt").and_then(|n| n.as_u64()).unwrap_or(0);
                let cancelled_at = ds.get("cancelledAt").and_then(|n| n.as_u64()).unwrap_or(0);
                if proposed_at > 0 || cancelled_at > 0 {
                    recs.push(SyncRecord {
                        key: key_book_delete(ch),
                        hlc: Hlc {
                            wall: proposed_at.max(cancelled_at).max(1),
                            counter: 0,
                            node: proposed_by.to_string(),
                        },
                        value: json!({
                            "proposedBy": proposed_by,
                            "proposedAt": proposed_at,
                            "cancelledAt": cancelled_at,
                        }),
                    });
                    if proposed_at > 0 {
                        let pkey = format!("{proposed_by}:{proposed_at}");
                        if let Some(acks) = ds.get("ackedBy").and_then(|a| a.as_array()) {
                            for ack_v in acks {
                                if let Some(dev) = ack_v.as_str().filter(|s| !s.is_empty()) {
                                    recs.push(SyncRecord {
                                        key: key_book_delack(ch, dev),
                                        hlc: Hlc {
                                            wall: proposed_at,
                                            counter: 0,
                                            node: dev.to_string(),
                                        },
                                        value: json!({ "proposalKey": pkey, "acked": true }),
                                    });
                                }
                            }
                        }
                    }
                }
            }

            let dismissed: HashMap<String, u64> = v
                .get("dismissedDeleteProposals")
                .and_then(|d| serde_json::from_value(d.clone()).ok())
                .unwrap_or_default();
            self.local_books.insert(
                ch.to_string(),
                LocalBookState {
                    has_file: v.get("hasFile").and_then(|b| b.as_bool()).unwrap_or(false),
                    hidden_locally: v.get("hiddenLocally").and_then(|b| b.as_bool()).unwrap_or(false),
                    dismissed_proposals: dismissed,
                },
            );
        }

        for (_, v) in load_legacy_json_table(&self.conn, "positions")? {
            let Some(ch) = v.get("contentHash").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
                continue;
            };
            let Some(dev) = v.get("deviceId").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
                continue;
            };
            let cfi = v.get("cfi").and_then(|s| s.as_str()).unwrap_or("");
            if cfi.is_empty() {
                continue;
            }
            let hlc: Hlc = v
                .get("hlc")
                .and_then(|h| serde_json::from_value(h.clone()).ok())
                .unwrap_or_default();
            let frac = (v.get("fraction").and_then(|f| f.as_f64()).unwrap_or(0.0) * 1e6).round() / 1e6;
            let mut val = json!({
                "cfi": cfi,
                "fraction": frac,
                "chapter": v.get("chapter").and_then(|s| s.as_str()).unwrap_or(""),
                "locationLabel": v.get("locationLabel").and_then(|s| s.as_str()).unwrap_or(""),
                "readAt": v.get("readAt").and_then(|n| n.as_u64()).unwrap_or(0),
            });
            if let Some(top) = v.get("topLineCfi").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) {
                val["topLineCfi"] = json!(top);
            }
            recs.push(SyncRecord {
                key: key_position(ch, dev),
                hlc,
                value: val,
            });
        }

        for (_, v) in load_legacy_json_table(&self.conn, "bookmarks")? {
            let Some(ch) = v.get("contentHash").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
                continue;
            };
            let Some(cfi) = v.get("cfi").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
                continue;
            };
            let hlc: Hlc = v
                .get("hlc")
                .and_then(|h| serde_json::from_value(h.clone()).ok())
                .unwrap_or_default();
            let frac = (v.get("fraction").and_then(|f| f.as_f64()).unwrap_or(0.0) * 1e6).round() / 1e6;
            recs.push(SyncRecord {
                key: key_bookmark(ch, cfi),
                hlc,
                value: json!({
                    "label": v.get("label").and_then(|s| s.as_str()).unwrap_or(""),
                    "chapter": v.get("chapter").and_then(|s| s.as_str()).unwrap_or(""),
                    "fraction": frac,
                    "createdAt": v.get("createdAt").and_then(|n| n.as_u64()).unwrap_or(0),
                    "deleted": v.get("deleted").and_then(|b| b.as_bool()).unwrap_or(false),
                }),
            });
        }

        for (_, v) in load_legacy_json_table(&self.conn, "themes")? {
            let Some(id) = v.get("id").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
                continue;
            };
            let hlc: Hlc = v
                .get("hlc")
                .and_then(|h| serde_json::from_value(h.clone()).ok())
                .unwrap_or_default();
            let mut obj = v.as_object().cloned().unwrap_or_default();
            obj.remove("id");
            obj.remove("hlc");
            recs.push(SyncRecord {
                key: key_theme(id),
                hlc,
                value: Value::Object(obj),
            });
        }

        for (_, v) in load_legacy_json_table(&self.conn, "fonts")? {
            let Some(id) = v.get("id").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
                continue;
            };
            let hlc: Hlc = v
                .get("hlc")
                .and_then(|h| serde_json::from_value(h.clone()).ok())
                .unwrap_or_default();
            recs.push(SyncRecord {
                key: key_font(id),
                hlc,
                value: json!({
                    "name": v.get("name").and_then(|s| s.as_str()).unwrap_or("Custom Font"),
                    "kind": if v.get("kind").and_then(|s| s.as_str()) == Some("css") { "css" } else { "file" },
                    "blobHash": v.get("blobHash").and_then(|s| s.as_str()).unwrap_or(""),
                    "blobSize": v.get("blobSize").and_then(|n| n.as_u64()).unwrap_or(0),
                    "deleted": v.get("deleted").and_then(|b| b.as_bool()).unwrap_or(false),
                }),
            });
        }

        for (_, v) in load_legacy_json_table(&self.conn, "device_settings")? {
            let Some(dev) = v.get("deviceId").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
                continue;
            };
            let hlc: Hlc = v
                .get("hlc")
                .and_then(|h| serde_json::from_value(h.clone()).ok())
                .unwrap_or_default();
            recs.push(SyncRecord {
                key: key_settings(dev),
                hlc,
                value: v.get("settings").cloned().unwrap_or_else(|| json!({})),
            });
        }

        if let Some(gc) = legacy_group_config {
            let hlc: Hlc = gc
                .get("hlc")
                .and_then(|h| serde_json::from_value(h.clone()).ok())
                .unwrap_or_default();
            recs.push(SyncRecord {
                key: key_group_config(),
                hlc,
                value: json!({
                    "stunServers": gc.get("stunServers").and_then(|s| s.as_str()).unwrap_or("").trim(),
                    "gatewayUrl": gc.get("gatewayUrl").and_then(|s| s.as_str()).unwrap_or("").trim(),
                }),
            });
        }

        self.merge_records_batch(&recs)?;
        for pid in self.peer_meta.keys().cloned().collect::<Vec<_>>() {
            self.persist_peer_meta(&pid)?;
        }
        Ok(())
    }

    fn persist_meta(&self) -> Result<()> {
        let gc_json = serde_json::to_string(&encode_gc_state(&self.gc_state))?;
        let hlc_json = serde_json::to_string(&self.last_local_hlc)?;
        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?1)",
            params![STATE_SCHEMA_VERSION.to_string()],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('device_name', ?1)",
            params![self.device_name],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('next_seq', ?1)",
            params![self.next_seq.to_string()],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('gc_state', ?1)",
            params![gc_json],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_local_hlc', ?1)",
            params![hlc_json],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn persist_local_book(&self, content_hash: &str) -> Result<()> {
        let Some(lb) = self.local_books.get(content_hash) else {
            return Ok(());
        };
        let dismissed_json = serde_json::to_string(&lb.dismissed_proposals)?;
        self.conn.execute(
            "INSERT OR REPLACE INTO local_books (content_hash, has_file, hidden_locally, dismissed_proposals) VALUES (?1, ?2, ?3, ?4)",
            params![
                content_hash,
                if lb.has_file { 1i64 } else { 0i64 },
                if lb.hidden_locally { 1i64 } else { 0i64 },
                dismissed_json,
            ],
        )?;
        Ok(())
    }

    pub fn persist_peer_meta(&self, peer_id: &str) -> Result<()> {
        let Some(pm) = self.peer_meta.get(peer_id) else {
            return Ok(());
        };
        let files_json = serde_json::to_string(&pm.available_files)?;
        self.conn.execute(
            "INSERT OR REPLACE INTO peer_meta (peer_id, last_seen_at, relay_hint, available_files, local_files_hash, last_remote_seq) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                peer_id,
                pm.last_seen_at as i64,
                pm.relay_hint,
                files_json,
                pm.local_files_hash,
                pm.last_remote_seq.map(|s| s as i64),
            ],
        )?;
        Ok(())
    }

    pub fn record_cover_mime(&mut self, cover_hash: &str, mime_type: &str) -> Result<()> {
        self.cover_mimes
            .insert(cover_hash.to_string(), mime_type.to_string());
        self.conn.execute(
            "INSERT OR REPLACE INTO cover_blobs (cover_hash, mime_type) VALUES (?1, ?2)",
            params![cover_hash, mime_type],
        )?;
        Ok(())
    }

    pub fn cover_mime(&self, cover_hash: &str) -> &str {
        self.cover_mimes
            .get(cover_hash)
            .map(|s| s.as_str())
            .unwrap_or("image/webp")
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn device_name(&self) -> &str {
        &self.device_name
    }

    pub fn set_device_name(&mut self, name: String) -> Result<()> {
        if self.device_name != name {
            self.device_name = name;
            self.persist_meta()?;
        }
        Ok(())
    }

    pub fn current_seq(&self) -> u64 {
        self.next_seq
    }

    pub fn gc_state(&self) -> &GcState {
        &self.gc_state
    }

    pub fn gc_state_mut(&mut self) -> &mut GcState {
        &mut self.gc_state
    }

    pub fn persist_gc_state(&self) -> Result<()> {
        let gc_json = serde_json::to_string(&encode_gc_state(&self.gc_state))?;
        self.conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('gc_state', ?1)",
            params![gc_json],
        )?;
        Ok(())
    }

    /// Ensure `gc_state.group_id` is initialized if active peers exist (deterministic
    /// v9 -> v10 migration) and seed `seen_matrix[self_id]` with any records authored by `self_id`.
    pub fn ensure_gc_state_initialized(&mut self, self_id: &str) -> Result<()> {
        let mut changed = false;
        if self.gc_state.group_id.is_empty() {
            let active = self.active_device_ids();
            if active.len() > 1 {
                let derived = derive_initial_group_id(&active);
                if !derived.is_empty() {
                    self.gc_state.group_id = derived;
                    self.gc_state.generation = 1;
                    self.gc_state.gen_id.clear();
                    changed = true;
                }
            }
        }
        // Ensure last_local_hlc and seen_matrix[self_id] cover all locally authored records
        let mut max_self_hlc = self.last_local_hlc.clone();
        for (_, rec) in self.records.values() {
            if rec.hlc.node == self_id {
                max_self_hlc = hlc_max(Some(&max_self_hlc), Some(&rec.hlc));
            }
            if !rec.hlc.node.is_empty() && !hlc_is_zero(&rec.hlc) {
                if record_self_local_write(&mut self.gc_state, self_id, &rec.hlc) {
                    changed = true;
                }
            }
        }
        if max_self_hlc != self.last_local_hlc {
            self.last_local_hlc = max_self_hlc;
            changed = true;
        }
        if changed {
            self.persist_meta()?;
        }
        Ok(())
    }

    pub fn ensure_group_id_for_pairing(&mut self) -> Result<String> {
        if self.gc_state.group_id.is_empty() {
            let mut buf = [0u8; 16];
            rand::rng().fill_bytes(&mut buf);
            let mut hex = String::with_capacity(32);
            for b in buf {
                use std::fmt::Write;
                let _ = write!(&mut hex, "{b:02x}");
            }
            self.gc_state.group_id = hex;
            self.gc_state.generation = 1;
            self.gc_state.gen_id.clear();
            self.persist_gc_state()?;
        }
        Ok(self.gc_state.group_id.clone())
    }

    #[allow(dead_code)]
    pub fn adopt_group_gen(&mut self, group_id: String, generation: u64, gen_id: String) -> Result<()> {
        if group_id.is_empty() {
            return Ok(());
        }
        if self.gc_state.group_id != group_id
            || self.gc_state.generation != generation.max(1)
            || self.gc_state.gen_id != gen_id
        {
            self.gc_state.group_id = group_id;
            self.gc_state.generation = generation.max(1);
            self.gc_state.gen_id = gen_id;
            self.persist_gc_state()?;
        }
        Ok(())
    }

    pub fn get_record(&self, key: &str) -> Option<&SyncRecord> {
        self.records.get(key).map(|(_, r)| r)
    }

    pub fn all_records(&self) -> impl Iterator<Item = &SyncRecord> {
        self.records.values().map(|(_, r)| r)
    }

    pub fn compute_hashes(&self) -> SyncStateHashes {
        compute_sync_state_hashes(self.all_records())
    }

    pub fn records_since_seq(&self, since_seq: u64, limit: usize) -> (Vec<SyncRecord>, bool) {
        let mut matched: Vec<(u64, &SyncRecord)> = self
            .records
            .values()
            .filter(|(seq, _)| *seq > since_seq)
            .map(|(seq, r)| (*seq, r))
            .collect();
        matched.sort_by_key(|(seq, _)| *seq);
        if matched.len() > limit {
            return (Vec::new(), true);
        }
        (
            matched.into_iter().map(|(_, r)| r.clone()).collect(),
            false,
        )
    }

    /// Merge a batch of incoming/local SyncRecords transactionally into SQLite,
    /// returning the list of winning records that actually changed state.
    pub fn merge_records_batch(&mut self, incoming: &[SyncRecord]) -> Result<Vec<SyncRecord>> {
        self.merge_records_batch_guarded(incoming, None)
    }

    /// Same as `merge_records_batch`, with optional `compacted_floor` anti-resurrection
    /// guard and purged-book auxiliary guard.
    pub fn merge_records_batch_guarded(
        &mut self,
        incoming: &[SyncRecord],
        compacted_floor: Option<&HlcMap>,
    ) -> Result<Vec<SyncRecord>> {
        if incoming.is_empty() {
            return Ok(Vec::new());
        }
        // Deduplicate batch first
        let mut dedup: HashMap<&str, SyncRecord> = HashMap::new();
        for rec in incoming {
            if rec.key.is_empty() {
                continue;
            }
            if let Some(prev) = dedup.get(rec.key.as_str()) {
                let (merged, _) = merge_sync_record(Some(prev), rec);
                dedup.insert(rec.key.as_str(), merged);
            } else {
                dedup.insert(rec.key.as_str(), rec.clone());
            }
        }

        // Collect purged book delete records (combining local + incoming batch)
        let mut purged_deletes: HashMap<String, SyncRecord> = HashMap::new();
        for (_, rec) in self.records.values() {
            if let Some(ParsedKey::Book {
                content_hash,
                field: "delete",
            }) = parse_sync_key(&rec.key)
            {
                if rec.value.get("purged").and_then(|b| b.as_bool()).unwrap_or(false) {
                    purged_deletes.insert(content_hash.to_string(), rec.clone());
                }
            }
        }
        for rec in dedup.values() {
            if let Some(ParsedKey::Book {
                content_hash,
                field: "delete",
            }) = parse_sync_key(&rec.key)
            {
                let local = self.records.get(&rec.key).map(|(_, r)| r);
                let (winner, _) = merge_sync_record(local, rec);
                if winner
                    .value
                    .get("purged")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
                {
                    purged_deletes.insert(content_hash.to_string(), winner);
                } else {
                    purged_deletes.remove(content_hash);
                }
            }
        }

        let mut changed_records = Vec::new();
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT OR REPLACE INTO sync_records (key, seq, hlc, value) VALUES (?1, ?2, ?3, ?4)",
            )?;
            for (_, candidate) in dedup {
                let local = self.records.get(&candidate.key).map(|(_, r)| r);
                // Anti-resurrection guard: ignore absent keys at or below compacted_floor
                if local.is_none() {
                    if let Some(floor) = compacted_floor {
                        if is_hlc_at_or_below_floor(&candidate.hlc, floor) {
                            continue;
                        }
                    }
                }
                // Purged-book auxiliary guard
                if let Some(ch) = book_content_hash_from_key(&candidate.key) {
                    if let Some(del_rec) = purged_deletes.get(ch) {
                        if is_blocked_by_purged_book(&candidate, del_rec) {
                            continue;
                        }
                    }
                }

                let (merged, changed) = merge_sync_record(local, &candidate);
                if changed {
                    self.next_seq += 1;
                    let seq = self.next_seq;
                    let hlc_json = serde_json::to_string(&merged.hlc)?;
                    let val_json = serde_json::to_string(&merged.value)?;
                    stmt.execute(params![merged.key, seq as i64, hlc_json, val_json])?;
                    self.records
                        .insert(merged.key.clone(), (seq, merged.clone()));
                    changed_records.push(merged);
                }
            }
        }
        if !changed_records.is_empty() {
            tx.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('next_seq', ?1)",
                params![self.next_seq.to_string()],
            )?;
        }
        tx.commit()?;
        Ok(changed_records)
    }

    pub fn delete_records_batch(&mut self, keys: &[String]) -> Result<usize> {
        if keys.is_empty() {
            return Ok(0);
        }
        let mut deleted = 0usize;
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare("DELETE FROM sync_records WHERE key = ?1")?;
            for k in keys {
                if self.records.remove(k).is_some() {
                    stmt.execute(params![k])?;
                    deleted += 1;
                }
            }
        }
        tx.commit()?;
        Ok(deleted)
    }

    /// Replace the entire `sync_records` store atomically (used during generation
    /// snapshot catch-up on a headless gateway).
    pub fn replace_all_records(
        &mut self,
        incoming: &[SyncRecord],
        new_gc: GcState,
    ) -> Result<Vec<String>> {
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM sync_records", [])?;
        self.records.clear();
        self.next_seq = 0;

        {
            let mut stmt = tx.prepare(
                "INSERT OR REPLACE INTO sync_records (key, seq, hlc, value) VALUES (?1, ?2, ?3, ?4)",
            )?;
            for rec in incoming {
                if rec.key.is_empty() {
                    continue;
                }
                self.next_seq += 1;
                let seq = self.next_seq;
                let hlc_json = serde_json::to_string(&rec.hlc)?;
                let val_json = serde_json::to_string(&rec.value)?;
                stmt.execute(params![rec.key, seq as i64, hlc_json, val_json])?;
                self.records.insert(rec.key.clone(), (seq, rec.clone()));
            }
        }
        self.gc_state = normalize_gc_state(&new_gc);
        let gc_json = serde_json::to_string(&encode_gc_state(&self.gc_state))?;
        tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('next_seq', ?1)",
            params![self.next_seq.to_string()],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('gc_state', ?1)",
            params![gc_json],
        )?;
        tx.commit()?;

        // Clean up local_books and on-disk book files no longer in the snapshot
        let live_books: HashSet<String> = self.all_book_hashes().into_iter().collect();
        let stale_books: Vec<String> = self
            .local_books
            .keys()
            .filter(|ch| !live_books.contains(*ch))
            .cloned()
            .collect();
        for ch in &stale_books {
            let _ = self.delete_book_file(ch);
            self.local_books.remove(ch);
            let _ = self
                .conn
                .execute("DELETE FROM local_books WHERE content_hash = ?1", params![ch]);
        }
        let _ = self.prune_stale_peer_meta();
        let _ = self.gc_unreferenced_blobs();
        Ok(stale_books)
    }

    /// Delete `peer_meta` rows (including `last_seen_at`) for peers that are no longer
    /// active and no longer present in `gc_state.seen_matrix`.
    pub fn prune_stale_peer_meta(&mut self) -> Result<usize> {
        let stale: Vec<String> = self
            .peer_meta
            .keys()
            .filter(|pid| {
                !self.is_device_active(pid) && !self.gc_state.seen_matrix.contains_key(*pid)
            })
            .cloned()
            .collect();
        if stale.is_empty() {
            return Ok(0);
        }
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare("DELETE FROM peer_meta WHERE peer_id = ?1")?;
            for pid in &stale {
                self.peer_meta.remove(pid);
                stmt.execute(params![pid])?;
            }
        }
        tx.commit()?;
        Ok(stale.len())
    }

    /// Tick a local key's monotonic HLC and write it transactionally.
    pub fn put_local_record(
        &mut self,
        key: String,
        node_id: &str,
        value: Value,
    ) -> Result<Option<SyncRecord>> {
        let prev_hlc = self.get_record(&key).map(|r| &r.hlc);
        let hlc = hlc_tick_monotonic(Some(&self.last_local_hlc), prev_hlc, node_id, now_ms());
        let rec = SyncRecord {
            key,
            hlc: hlc.clone(),
            value,
        };
        let changed = self.merge_records_batch(&[rec])?;
        if let Some(written) = changed.into_iter().next() {
            self.last_local_hlc = hlc_max(Some(&self.last_local_hlc), Some(&written.hlc));
            record_self_local_write(&mut self.gc_state, node_id, &written.hlc);
            self.persist_meta()?;
            return Ok(Some(written));
        }
        Ok(None)
    }

    /// Run causal-stability compaction:
    /// 1. Advance `gc_floor` from `seen_matrix` across all active devices.
    /// 2. Step-1 book purge: mark fully-acked stable deleted books as `{ purged: true }`.
    /// 3. Delete purged books' auxiliary keys and all stable single-key tombstones.
    /// 4. Clean up orphaned `local_books` rows and unreferenced cover/font blobs.
    /// Returns `(step1_records_written, keys_deleted)`.
    pub fn run_compaction(&mut self, self_id: &str) -> Result<(Vec<SyncRecord>, usize)> {
        let active = self.active_device_ids();
        let retired = self.retired_device_ids();
        let pruned_changed = prune_retired_seen_rows(&mut self.gc_state, &retired, self_id);
        let (stable, floor_changed) = advance_gc_floor(&mut self.gc_state, &active);

        // Step 1: mark eligible deleted books as `{ purged: true }`, ticking above ALL
        // records for that book so clock skew on another device cannot leave stray keys behind
        let ready_books: Vec<(String, Value, Hlc)> = {
            find_books_ready_for_purge_step1(self.all_records(), &active, &stable)
                .into_iter()
                .map(|(ch, del_rec)| {
                    let mut val = del_rec.value.clone();
                    if let Some(obj) = val.as_object_mut() {
                        obj.insert("purged".to_string(), json!(true));
                    }
                    let mut max_book_hlc = del_rec.hlc.clone();
                    for r in self.all_records() {
                        if book_content_hash_from_key(&r.key) == Some(ch.as_str()) {
                            max_book_hlc = hlc_max(Some(&max_book_hlc), Some(&r.hlc));
                        }
                    }
                    (ch, val, max_book_hlc)
                })
                .collect()
        };

        let mut step1_written = Vec::new();
        for (ch, val, max_book_hlc) in ready_books {
            let hlc = hlc_tick_monotonic(
                Some(&self.last_local_hlc),
                Some(&max_book_hlc),
                self_id,
                now_ms(),
            );
            let rec = SyncRecord {
                key: key_book_delete(&ch),
                hlc,
                value: val,
            };
            if let Some(written) = self.merge_records_batch(&[rec])?.into_iter().next() {
                self.last_local_hlc = hlc_max(Some(&self.last_local_hlc), Some(&written.hlc));
                record_self_local_write(&mut self.gc_state, self_id, &written.hlc);
                self.persist_meta()?;
                step1_written.push(written);
            }
        }

        // Step 2: compute & delete all purgeable keys
        let to_delete = compute_compaction_deletes(self.all_records(), &self.gc_state.gc_floor);
        let deleted_count = self.delete_records_batch(&to_delete)?;

        if deleted_count > 0 || floor_changed || pruned_changed {
            // Remove local_books rows for books that no longer have any meta/delete record
            let live_books: HashSet<String> = self.all_book_hashes().into_iter().collect();
            let orphan_books: Vec<String> = self
                .local_books
                .keys()
                .filter(|ch| !live_books.contains(*ch))
                .cloned()
                .collect();
            for ch in orphan_books {
                let _ = self.delete_book_file(&ch);
                self.local_books.remove(&ch);
                let _ = self
                    .conn
                    .execute("DELETE FROM local_books WHERE content_hash = ?1", params![ch]);
            }
            self.persist_gc_state()?;
            let _ = self.gc_unreferenced_blobs();
        }
        let _ = self.prune_stale_peer_meta();

        Ok((step1_written, deleted_count))
    }

    pub fn compacted_floor_for(&self, device_id: &str) -> HlcMap {
        compute_compacted_floor(&self.gc_state, device_id)
    }

    pub fn active_device_ids(&self) -> Vec<String> {
        self.all_device_ids()
            .into_iter()
            .filter(|id| self.is_device_active(id))
            .collect()
    }

    pub fn retired_device_ids(&self) -> Vec<String> {
        self.all_records()
            .filter_map(|r| match parse_sync_key(&r.key) {
                Some(ParsedKey::Device {
                    device_id,
                    field: "member",
                }) if !r
                    .value
                    .get("active")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false) =>
                {
                    Some(device_id.to_string())
                }
                _ => None,
            })
            .collect()
    }

    pub fn tombstone_count(&self) -> usize {
        self.all_records()
            .filter(|r| {
                is_purgeable_tombstone(r)
                    || matches!(
                        parse_sync_key(&r.key),
                        Some(ParsedKey::Book {
                            field: "delete",
                            ..
                        }) if r
                            .value
                            .get("proposedAt")
                            .and_then(|n| n.as_u64())
                            .unwrap_or(0)
                            > r.value
                                .get("cancelledAt")
                                .and_then(|n| n.as_u64())
                                .unwrap_or(0)
                    )
                    || matches!(
                        parse_sync_key(&r.key),
                        Some(ParsedKey::Device {
                            field: "member",
                            ..
                        }) if !r
                            .value
                            .get("active")
                            .and_then(|b| b.as_bool())
                            .unwrap_or(false)
                    )
            })
            .count()
    }

    /// Garbage-collect on-disk covers and fonts that are no longer referenced by any record.
    pub fn gc_unreferenced_blobs(&mut self) -> Result<(usize, usize)> {
        let mut live_covers: HashSet<String> = HashSet::new();
        for ch in self.all_book_hashes() {
            if let Some(cov) = self.book_cover_hash(&ch) {
                live_covers.insert(cov);
            }
        }
        let live_fonts: HashSet<String> = self.active_font_blob_hashes().into_iter().collect();

        let mut removed_covers = 0usize;
        if let Ok(entries) = std::fs::read_dir(self.data_dir.join("covers")) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if !live_covers.contains(&name) && entry.path().is_file() {
                    if std::fs::remove_file(entry.path()).is_ok() {
                        removed_covers += 1;
                    }
                }
            }
        }
        let stale_mimes: Vec<String> = self
            .cover_mimes
            .keys()
            .filter(|h| !live_covers.contains(*h))
            .cloned()
            .collect();
        for h in stale_mimes {
            self.cover_mimes.remove(&h);
            let _ = self
                .conn
                .execute("DELETE FROM cover_blobs WHERE cover_hash = ?1", params![h]);
        }

        let mut removed_fonts = 0usize;
        if let Ok(entries) = std::fs::read_dir(self.data_dir.join("fonts")) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if !live_fonts.contains(&name) && entry.path().is_file() {
                    if std::fs::remove_file(entry.path()).is_ok() {
                        removed_fonts += 1;
                    }
                }
            }
        }
        Ok((removed_covers, removed_fonts))
    }

    // -------------------------------------------------------------------------
    // Domain Projection Queries over `sync_records`
    // -------------------------------------------------------------------------

    pub fn is_device_active(&self, device_id: &str) -> bool {
        self.get_record(&key_dev_member(device_id))
            .and_then(|r| r.value.get("active"))
            .and_then(|b| b.as_bool())
            .unwrap_or(false)
    }

    pub fn device_name_for(&self, device_id: &str) -> String {
        self.get_record(&key_dev_profile(device_id))
            .and_then(|r| r.value.get("name"))
            .and_then(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("Paired Device")
            .to_string()
    }

    pub fn device_color_for(&self, device_id: &str) -> String {
        self.get_record(&key_dev_profile(device_id))
            .and_then(|r| r.value.get("color"))
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string()
    }

    pub fn device_is_gateway(&self, device_id: &str) -> bool {
        self.get_record(&key_dev_profile(device_id))
            .and_then(|r| r.value.get("isGateway"))
            .and_then(|b| b.as_bool())
            .unwrap_or(false)
    }

    pub fn device_relay_url(&self, device_id: &str) -> String {
        if let Some(hint) = self.peer_meta.get(device_id).map(|m| m.relay_hint.as_str()) {
            if !hint.is_empty() {
                return hint.to_string();
            }
        }
        self.get_record(&key_dev_relay(device_id))
            .and_then(|r| r.value.get("relayUrl"))
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string()
    }

    pub fn all_device_ids(&self) -> Vec<String> {
        let mut ids = HashSet::new();
        for (_, rec) in self.records.values() {
            if let Some(ParsedKey::Device { device_id, .. }) = parse_sync_key(&rec.key) {
                ids.insert(device_id.to_string());
            }
        }
        let mut list: Vec<String> = ids.into_iter().collect();
        list.sort();
        list
    }

    pub fn active_peer_ids(&self, self_id: &str) -> Vec<String> {
        self.all_device_ids()
            .into_iter()
            .filter(|id| id != self_id && self.is_device_active(id))
            .collect()
    }

    pub fn all_book_hashes(&self) -> Vec<String> {
        let mut set = HashSet::new();
        for (_, rec) in self.records.values() {
            if let Some(ParsedKey::Book { content_hash, .. }) = parse_sync_key(&rec.key) {
                set.insert(content_hash.to_string());
            }
        }
        let mut list: Vec<String> = set.into_iter().collect();
        list.sort();
        list
    }

    pub fn book_title(&self, content_hash: &str) -> String {
        self.get_record(&key_book_meta(content_hash))
            .and_then(|r| r.value.get("title"))
            .and_then(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("Untitled")
            .to_string()
    }

    pub fn book_file_name(&self, content_hash: &str) -> String {
        self.get_record(&key_book_meta(content_hash))
            .and_then(|r| r.value.get("fileName"))
            .and_then(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("book.epub")
            .to_string()
    }

    pub fn book_mime_type(&self, content_hash: &str) -> String {
        self.get_record(&key_book_meta(content_hash))
            .and_then(|r| r.value.get("mimeType"))
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string()
    }

    pub fn book_cover_hash(&self, content_hash: &str) -> Option<String> {
        self.get_record(&key_book_cover(content_hash))
            .and_then(|r| r.value.get("coverHash"))
            .and_then(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
    }

    /// Returns `(proposed_by, proposed_at, cancelled_at)` if a delete record exists.
    pub fn book_delete_info(&self, content_hash: &str) -> Option<(String, u64, u64)> {
        let rec = self.get_record(&key_book_delete(content_hash))?;
        let proposed_by = rec
            .value
            .get("proposedBy")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();
        let proposed_at = rec
            .value
            .get("proposedAt")
            .and_then(|n| n.as_u64())
            .unwrap_or(0);
        let cancelled_at = rec
            .value
            .get("cancelledAt")
            .and_then(|n| n.as_u64())
            .unwrap_or(0);
        Some((proposed_by, proposed_at, cancelled_at))
    }

    pub fn book_is_globally_deleted(&self, content_hash: &str) -> bool {
        self.book_delete_info(content_hash)
            .is_some_and(|(_, p, c)| p > 0 && p > c)
    }

    pub fn book_has_delack(&self, content_hash: &str, device_id: &str, proposal_key: &str) -> bool {
        self.get_record(&key_book_delack(content_hash, device_id))
            .is_some_and(|r| {
                r.value.get("acked").and_then(|b| b.as_bool()).unwrap_or(false)
                    && r.value.get("proposalKey").and_then(|s| s.as_str()) == Some(proposal_key)
            })
    }

    pub fn local_book(&self, content_hash: &str) -> LocalBookState {
        self.local_books
            .get(content_hash)
            .cloned()
            .unwrap_or_default()
    }

    pub fn local_book_mut(&mut self, content_hash: &str) -> &mut LocalBookState {
        self.local_books
            .entry(content_hash.to_string())
            .or_default()
    }

    pub fn peer_meta(&self, peer_id: &str) -> PeerMeta {
        self.peer_meta.get(peer_id).cloned().unwrap_or_default()
    }

    pub fn peer_meta_mut(&mut self, peer_id: &str) -> &mut PeerMeta {
        self.peer_meta.entry(peer_id.to_string()).or_default()
    }

    pub fn all_peer_available_files(&self) -> HashMap<String, HashSet<String>> {
        self.peer_meta
            .iter()
            .map(|(k, v)| (k.clone(), v.available_files.clone()))
            .collect()
    }

    pub fn shared_gateway_url(&self) -> String {
        self.get_record(&key_group_config())
            .and_then(|r| r.value.get("gatewayUrl"))
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    }

    pub fn shared_stun_servers(&self) -> Option<String> {
        self.get_record(&key_group_config())
            .and_then(|r| r.value.get("stunServers"))
            .and_then(|s| s.as_str())
            .map(|s| s.to_string())
    }

    pub fn active_themes_count(&self) -> usize {
        self.records
            .values()
            .filter(|(_, r)| {
                matches!(parse_sync_key(&r.key), Some(ParsedKey::Theme { .. }))
                    && !r.value.get("deleted").and_then(|b| b.as_bool()).unwrap_or(false)
            })
            .count()
    }

    pub fn active_fonts_count(&self) -> usize {
        self.records
            .values()
            .filter(|(_, r)| {
                matches!(parse_sync_key(&r.key), Some(ParsedKey::Font { .. }))
                    && !r.value.get("deleted").and_then(|b| b.as_bool()).unwrap_or(false)
            })
            .count()
    }

    pub fn active_font_blob_hashes(&self) -> Vec<String> {
        let mut out = Vec::new();
        for (_, rec) in self.records.values() {
            if matches!(parse_sync_key(&rec.key), Some(ParsedKey::Font { .. }))
                && !rec.value.get("deleted").and_then(|b| b.as_bool()).unwrap_or(false)
            {
                if let Some(bh) = rec
                    .value
                    .get("blobHash")
                    .and_then(|s| s.as_str())
                    .filter(|s| !s.is_empty())
                {
                    out.push(bh.to_string());
                }
            }
        }
        out.sort();
        out.dedup();
        out
    }

    // -------------------------------------------------------------------------
    // Secret Key & On-Disk Binary Blobs
    // -------------------------------------------------------------------------

    pub fn load_or_create_secret_key(&self) -> Result<SecretKey> {
        let key_path = self.data_dir.join("secret.key");
        if key_path.exists() {
            let bytes = std::fs::read(&key_path)
                .with_context(|| format!("Failed to read {}", key_path.display()))?;
            let arr: [u8; 32] = bytes
                .try_into()
                .map_err(|_| anyhow::anyhow!("{} must be exactly 32 bytes", key_path.display()))?;
            return Ok(SecretKey::from_bytes(&arr));
        }

        let mut arr = [0u8; 32];
        rand::rng().fill_bytes(&mut arr);
        let key = SecretKey::from_bytes(&arr);
        std::fs::write(&key_path, arr)
            .with_context(|| format!("Failed to write {}", key_path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(key)
    }

    pub fn book_path(&self, content_hash: &str) -> Result<PathBuf> {
        validate_hash(content_hash)?;
        Ok(self.data_dir.join("books").join(content_hash))
    }

    pub fn book_part_path(&self, content_hash: &str) -> Result<PathBuf> {
        validate_hash(content_hash)?;
        Ok(self.data_dir.join("books").join(format!("{content_hash}.part")))
    }

    pub fn cover_path(&self, cover_hash: &str) -> Result<PathBuf> {
        validate_hash(cover_hash)?;
        Ok(self.data_dir.join("covers").join(cover_hash))
    }

    pub fn font_path(&self, blob_hash: &str) -> Result<PathBuf> {
        validate_hash(blob_hash)?;
        Ok(self.data_dir.join("fonts").join(blob_hash))
    }

    pub fn has_cover_on_disk(&self, cover_hash: &str) -> bool {
        self.cover_path(cover_hash).map(|p| p.is_file()).unwrap_or(false)
    }

    pub fn has_font_on_disk(&self, blob_hash: &str) -> bool {
        self.font_path(blob_hash).map(|p| p.is_file()).unwrap_or(false)
    }

    pub fn read_book_file(&self, content_hash: &str) -> Result<Vec<u8>> {
        let path = self.book_path(content_hash)?;
        std::fs::read(&path).with_context(|| format!("Failed to read book {}", path.display()))
    }

    pub fn delete_book_file(&self, content_hash: &str) -> Result<()> {
        let path = self.book_path(content_hash)?;
        if path.exists() {
            std::fs::remove_file(&path)?;
        }
        Ok(())
    }

    pub fn write_cover_file(&self, cover_hash: &str, bytes: &[u8]) -> Result<()> {
        let path = self.cover_path(cover_hash)?;
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(&tmp, &path)?;
        Ok(())
    }

    pub fn read_cover_file(&self, cover_hash: &str) -> Result<Vec<u8>> {
        let path = self.cover_path(cover_hash)?;
        std::fs::read(&path).with_context(|| format!("Failed to read cover {}", path.display()))
    }

    pub fn write_font_file(&self, blob_hash: &str, bytes: &[u8]) -> Result<()> {
        let path = self.font_path(blob_hash)?;
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(&tmp, &path)?;
        Ok(())
    }

    pub fn read_font_file(&self, blob_hash: &str) -> Result<Vec<u8>> {
        let path = self.font_path(blob_hash)?;
        std::fs::read(&path).with_context(|| format!("Failed to read font {}", path.display()))
    }

    pub fn local_file_hashes(&self) -> Vec<String> {
        self.local_books
            .iter()
            .filter(|(_, lb)| lb.has_file && !lb.hidden_locally)
            .map(|(ch, _)| ch.clone())
            .collect()
    }
}

fn validate_hash(hash: &str) -> Result<()> {
    if hash.is_empty() || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("Invalid hash: {hash}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "ebookreader-gw-test-{label}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn sqlite_sync_records_persist_seq_and_delta_across_reopen() {
        let dir = temp_dir("persist");
        {
            let mut store = Store::open(dir.clone(), Some("GW Test".into())).unwrap();
            assert_eq!(store.current_seq(), 0);
            store
                .put_local_record(key_dev_member("devA"), "devA", json!({ "active": true }))
                .unwrap();
            store
                .put_local_record(
                    key_dev_relay("devA"),
                    "devA",
                    json!({ "relayUrl": "https://relay.example/" }),
                )
                .unwrap();
            assert_eq!(store.current_seq(), 2);
            let (delta, overflow) = store.records_since_seq(1, 200);
            assert!(!overflow);
            assert_eq!(delta.len(), 1);
            assert_eq!(delta[0].key, key_dev_relay("devA"));
        }

        // Reopen and verify seq & relay clearing
        {
            let mut store = Store::open(dir.clone(), None).unwrap();
            assert_eq!(store.current_seq(), 2);
            assert!(store.is_device_active("devA"));
            store
                .put_local_record(key_dev_relay("devA"), "devA", json!({ "relayUrl": "" }))
                .unwrap();
            assert_eq!(store.current_seq(), 3);
            assert_eq!(store.device_relay_url("devA"), "");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_v2_sqlite_tables_into_v3_sync_records() {
        let dir = temp_dir("migrate-v2");
        let db_path = dir.join("state.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "
                CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE devices (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE books (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE positions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE bookmarks (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE themes (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE fonts (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE device_settings (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                ",
            )
            .unwrap();
            conn.execute("INSERT INTO meta VALUES ('schema_version', '2')", [])
                .unwrap();
            conn.execute("INSERT INTO meta VALUES ('device_name', 'Old GW')", [])
                .unwrap();
            conn.execute(
                "INSERT INTO devices VALUES ('devA', ?1)",
                params![
                    json!({
                        "deviceId": "devA",
                        "addedAt": 1000,
                        "removedAt": 0,
                        "name": "Reader A",
                        "color": "#2e7d32",
                        "profileHlc": { "wall": 1000, "counter": 0, "node": "devA" },
                        "relayUrl": "https://r.example/",
                        "relayUpdatedAt": 1100,
                        "isGateway": false
                    })
                    .to_string()
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO books VALUES ('deadbeef', ?1)",
                params![
                    json!({
                        "contentHash": "deadbeef",
                        "title": "Dune",
                        "author": "Frank Herbert",
                        "fileName": "dune.epub",
                        "fileSize": 4200,
                        "mimeType": "application/epub+zip",
                        "addedAt": 2000,
                        "metaHlc": { "wall": 2000, "counter": 0, "node": "devA" },
                        "completed": true,
                        "completedHlc": { "wall": 2500, "counter": 0, "node": "devA" },
                        "coverHash": "cafebabe",
                        "coverHlc": { "wall": 2000, "counter": 0, "node": "devA" },
                        "deleteState": {
                            "proposedBy": "devA",
                            "proposedAt": 3000,
                            "cancelledAt": 0,
                            "ackedBy": ["devA"]
                        },
                        "hasFile": false,
                        "hiddenLocally": true
                    })
                    .to_string()
                ],
            )
            .unwrap();
        }

        let store = Store::open(dir.clone(), None).unwrap();
        assert!(store.is_device_active("devA"));
        assert_eq!(store.device_name_for("devA"), "Reader A");
        assert_eq!(store.book_title("deadbeef"), "Dune");
        assert_eq!(store.book_cover_hash("deadbeef").as_deref(), Some("cafebabe"));
        assert!(store.book_is_globally_deleted("deadbeef"));
        assert!(store.book_has_delack("deadbeef", "devA", "devA:3000"));
        assert!(store.local_book("deadbeef").hidden_locally);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn compaction_purges_tombstones_two_step_book_and_gc_blobs() {
        let dir = temp_dir("compaction");
        let mut store = Store::open(dir.clone(), Some("GW".into())).unwrap();

        store
            .put_local_record(key_dev_member("gw"), "gw", json!({ "active": true }))
            .unwrap();
        store
            .put_local_record(key_dev_member("devA"), "gw", json!({ "active": true }))
            .unwrap();
        store.ensure_gc_state_initialized("gw").unwrap();
        assert!(!store.gc_state().group_id.is_empty());

        // Write a live cover + an orphaned cover + an orphaned font file
        store.write_cover_file("aaaa", b"livecover").unwrap();
        store.write_cover_file("bbbb", b"orphancover").unwrap();
        store.write_font_file("cccc", b"orphanfont").unwrap();

        store
            .put_local_record(
                key_book_meta("book1"),
                "gw",
                json!({ "title": "Live", "author": "", "fileName": "a.epub", "fileSize": 10, "mimeType": "", "addedAt": 100 }),
            )
            .unwrap();
        store
            .put_local_record(key_book_cover("book1"), "gw", json!({ "coverHash": "aaaa" }))
            .unwrap();

        // Deleted bookmark + deleted book2 with acks
        let bm_rec = store
            .put_local_record(
                key_bookmark("book1", "cfi1"),
                "gw",
                json!({ "label": "", "chapter": "", "fraction": 0.1, "createdAt": 100, "deleted": true }),
            )
            .unwrap()
            .unwrap();
        store
            .put_local_record(
                key_book_meta("book2"),
                "gw",
                json!({ "title": "Gone", "author": "", "fileName": "b.epub", "fileSize": 10, "mimeType": "", "addedAt": 100 }),
            )
            .unwrap();
        let del_rec = store
            .put_local_record(
                key_book_delete("book2"),
                "gw",
                json!({ "proposedBy": "gw", "proposedAt": 200, "cancelledAt": 0 }),
            )
            .unwrap()
            .unwrap();
        let ack_a = SyncRecord {
            key: key_book_delack("book2", "devA"),
            hlc: Hlc {
                wall: 201,
                counter: 0,
                node: "devA".into(),
            },
            value: json!({ "proposalKey": "gw:200", "acked": true }),
        };
        store.merge_records_batch(&[ack_a.clone()]).unwrap();
        // Record gw has seen ack_a and devA has seen gw's writes
        record_self_local_write(store.gc_state_mut(), "gw", &ack_a.hlc);
        {
            let row = store
                .gc_state_mut()
                .seen_matrix
                .entry("devA".into())
                .or_default();
            row.insert("gw".into(), del_rec.hlc.clone());
            row.insert("devA".into(), ack_a.hlc.clone());
        }

        // Round 1: bookmark is purged, book2 transitions to Step 1 (purged: true) & auxiliary keys drop
        let (step1, deleted1) = store.run_compaction("gw").unwrap();
        assert_eq!(step1.len(), 1);
        assert!(deleted1 >= 2);
        assert!(store.get_record(&key_bookmark("book1", "cfi1")).is_none());
        assert!(store.get_record(&key_book_meta("book2")).is_none());
        assert!(store.get_record(&key_book_delete("book2")).is_some());

        // Anti-resurrection: re-inserting old bookmark <= compacted_floor must be ignored
        let floor = store.compacted_floor_for("gw");
        let stale_bm = SyncRecord {
            key: key_bookmark("book1", "cfi1"),
            hlc: bm_rec.hlc.clone(),
            value: json!({ "label": "Resurrect?", "chapter": "", "fraction": 0.1, "createdAt": 100, "deleted": false }),
        };
        let resurrected = store
            .merge_records_batch_guarded(&[stale_bm], Some(&floor))
            .unwrap();
        assert!(resurrected.is_empty());

        // Round 2: devA observes step1's purged delete record -> Step 2 drops book2:delete too
        store
            .gc_state_mut()
            .seen_matrix
            .entry("devA".into())
            .or_default()
            .insert("gw".into(), step1[0].hlc.clone());
        let (_step1b, deleted2) = store.run_compaction("gw").unwrap();
        assert_eq!(deleted2, 1);
        assert!(store.get_record(&key_book_delete("book2")).is_none());

        // Orphaned blobs were GC'd while live cover remained
        assert!(store.has_cover_on_disk("aaaa"));
        assert!(!store.has_cover_on_disk("bbbb"));
        assert!(!store.has_font_on_disk("cccc"));

        // Compact gc_state persists in SQLite and survives reopen cleanly
        let expected_gc = store.gc_state().clone();
        let stored_json: String = store
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'gc_state'", [], |r| r.get(0))
            .unwrap();
        assert!(stored_json.contains("\"nodes\""), "expected compact gc_state in SQLite, got: {stored_json}");
        assert!(stored_json.contains("\"base\""), "expected base timestamp in compact gc_state, got: {stored_json}");
        assert!(!stored_json.contains("\"seenMatrix\""));
        drop(store);

        let mut reopened = Store::open(dir.clone(), Some("GW".into())).unwrap();
        assert_eq!(reopened.gc_state(), &expected_gc);

        // Retiring devA prunes devA's seen_matrix row and stale peer_meta (last_seen_at) while keeping gc_floor
        reopened.peer_meta_mut("devA").last_seen_at = 12345;
        reopened.persist_peer_meta("devA").unwrap();
        reopened
            .put_local_record(key_dev_member("devA"), "gw", json!({ "active": false }))
            .unwrap();
        reopened.run_compaction("gw").unwrap();
        assert!(!reopened.gc_state().seen_matrix.contains_key("devA"));
        assert!(reopened.gc_state().gc_floor.contains_key("devA"));
        assert!(!reopened.peer_meta.contains_key("devA"));
        let pm_count: i64 = reopened
            .conn
            .query_row("SELECT COUNT(*) FROM peer_meta WHERE peer_id = 'devA'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(pm_count, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
