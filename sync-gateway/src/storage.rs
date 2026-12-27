use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use directories::BaseDirs;
use iroh::SecretKey;
use rand::RngCore;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::migrations::{CURRENT_SCHEMA_VERSION, run_migrations};
use crate::model::{
    GcState, Hlc, HlcMap, NUM_BUCKETS, ParsedKey, SyncRecord, advance_gc_floor,
    book_content_hash_from_key, bucket_for_key, compute_compacted_floor, decode_gc_state_value,
    derive_initial_group_id, encode_gc_state, encode_pairing_code,
    find_books_ready_for_purge_step1, hash_sync_record, hlc_compare, hlc_is_zero, hlc_max,
    hlc_tick_monotonic, is_blocked_by_purged_book, is_book_auxiliary_key, is_hlc_at_or_below_floor,
    is_purgeable_tombstone, key_book_cover, key_book_delack, key_book_delete, key_book_meta,
    key_dev_member, key_dev_profile, key_dev_relay, key_group_config, merge_sync_record,
    normalize_gc_state, now_ms, parse_sync_key, prune_retired_seen_rows, record_self_local_write,
    short_hash,
};

pub const STATE_SCHEMA_VERSION: u32 = CURRENT_SCHEMA_VERSION;
const SQLITE_BUSY_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StoredPairingSession {
    pub secret: String,
    pub expires_at: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeTransportConfig {
    #[serde(default)]
    pub relay_url: String,
    #[serde(default)]
    pub custom_relay: bool,
    #[serde(default)]
    pub local_gateway_url: String,
}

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

/// SQLite-backed gateway store with O(1) RAM footprint.
///
/// Only lightweight daemon metadata and the 64 cached 16-char Merkle bucket
/// hashes (~1 KB) live in memory; all `sync_records`, `local_books`,
/// `peer_meta`, and `cover_blobs` queries execute directly against SQLite
/// indexes without loading full tables into RAM.
pub struct Store {
    data_dir: PathBuf,
    conn: Connection,
    device_name: String,
    next_seq: u64,
    gc_state: GcState,
    last_local_hlc: Hlc,
    bucket_hashes: [String; NUM_BUCKETS],
    root_hash: String,
}

fn prefix_upper_bound(prefix: &str) -> String {
    let mut bytes = prefix.as_bytes().to_vec();
    while let Some(last) = bytes.last_mut() {
        if *last < 0xFF {
            *last += 1;
            return String::from_utf8(bytes).unwrap_or_else(|_| format!("{prefix}\u{10FFFF}"));
        }
        bytes.pop();
    }
    format!("{prefix}\u{10FFFF}")
}

fn parse_record_row(key: String, hlc_json: &str, val_json: &str) -> Option<SyncRecord> {
    let hlc = serde_json::from_str::<Hlc>(hlc_json).ok()?;
    let value = serde_json::from_str::<Value>(val_json).ok()?;
    Some(SyncRecord { key, hlc, value })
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
        conn.busy_timeout(SQLITE_BUSY_TIMEOUT)?;
        run_migrations(&conn, &data_dir)?;

        let mut device_name = String::new();
        let mut next_seq: u64 = 0;
        let mut gc_state = GcState::default();
        let mut last_local_hlc = Hlc::default();

        {
            let mut stmt = conn.prepare("SELECT key, value FROM meta")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (k, v) = row?;
                match k.as_str() {
                    "device_name" => device_name = v,
                    "next_seq" => next_seq = v.parse().unwrap_or(0),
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

        let max_seq: i64 = conn
            .query_row("SELECT COALESCE(MAX(seq), 0) FROM sync_records", [], |r| {
                r.get(0)
            })
            .unwrap_or(0);
        if max_seq > 0 && (max_seq as u64) > next_seq {
            next_seq = max_seq as u64;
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
            bucket_hashes: std::array::from_fn(|_| String::new()),
            root_hash: String::new(),
        };

        store.recompute_all_bucket_hashes()?;

        // Reconcile local_books.has_file with actual files on disk and sweep orphaned .part files
        let book_hashes = store.all_book_hashes();
        for ch in book_hashes {
            let exists = store.data_dir.join("books").join(&ch).is_file();
            let mut lb = store.local_book(&ch);
            if lb.has_file != exists {
                lb.has_file = exists;
                store.save_local_book(&ch, &lb)?;
            }
        }
        let _ = store.gc_orphaned_part_files();

        store.persist_meta()?;
        Ok(store)
    }

    /// Compute all 64 bucket hashes and `root_hash` using a single index-only
    /// scan over `(bucket, key, rec_hash)` (zero JSON parsing, O(max_bucket) temp memory).
    fn recompute_all_bucket_hashes(&mut self) -> Result<()> {
        for bh in &mut self.bucket_hashes {
            bh.clear();
        }
        let mut stmt = self.conn.prepare(
            "SELECT bucket, key, rec_hash FROM sync_records ORDER BY bucket ASC, key ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut cur_bucket: Option<usize> = None;
        let mut lines: Vec<String> = Vec::new();
        while let Some(row) = rows.next()? {
            let b_raw: i64 = row.get(0)?;
            let b = (b_raw as usize).min(NUM_BUCKETS - 1);
            let key: String = row.get(1)?;
            let rh: String = row.get(2)?;
            if cur_bucket != Some(b) {
                if let Some(prev_b) = cur_bucket {
                    if !lines.is_empty() {
                        self.bucket_hashes[prev_b] = short_hash(&lines.join("\n"));
                        lines.clear();
                    }
                }
                cur_bucket = Some(b);
            }
            lines.push(format!("{key}={rh}"));
        }
        if let Some(prev_b) = cur_bucket {
            if !lines.is_empty() {
                self.bucket_hashes[prev_b] = short_hash(&lines.join("\n"));
            }
        }
        self.root_hash = short_hash(&self.bucket_hashes.join("|"));
        Ok(())
    }

    /// Incrementally refresh only the dirty buckets via covering-index queries.
    fn refresh_buckets(&mut self, dirty: &HashSet<usize>) -> Result<()> {
        if dirty.is_empty() {
            return Ok(());
        }
        let mut stmt = self.conn.prepare(
            "SELECT key, rec_hash FROM sync_records WHERE bucket = ?1 ORDER BY key ASC",
        )?;
        for &b in dirty {
            if b >= NUM_BUCKETS {
                continue;
            }
            let mut rows = stmt.query(params![b as i64])?;
            let mut lines: Vec<String> = Vec::new();
            while let Some(row) = rows.next()? {
                let key: String = row.get(0)?;
                let rh: String = row.get(1)?;
                lines.push(format!("{key}={rh}"));
            }
            self.bucket_hashes[b] = if lines.is_empty() {
                String::new()
            } else {
                short_hash(&lines.join("\n"))
            };
        }
        self.root_hash = short_hash(&self.bucket_hashes.join("|"));
        Ok(())
    }

    pub fn root_hash(&self) -> &str {
        &self.root_hash
    }

    pub fn bucket_hashes(&self) -> &[String; NUM_BUCKETS] {
        &self.bucket_hashes
    }

    /// Fetch `(key -> rec_hash)` for a single Merkle bucket via covering-index scan.
    pub fn bucket_entries(&self, bucket: usize) -> HashMap<String, String> {
        let mut map = HashMap::new();
        if bucket >= NUM_BUCKETS {
            return map;
        }
        let Ok(mut stmt) = self
            .conn
            .prepare("SELECT key, rec_hash FROM sync_records WHERE bucket = ?1")
        else {
            return map;
        };
        let Ok(mut rows) = stmt.query(params![bucket as i64]) else {
            return map;
        };
        while let Ok(Some(row)) = rows.next() {
            if let (Ok(k), Ok(h)) = (row.get::<_, String>(0), row.get::<_, String>(1)) {
                map.insert(k, h);
            }
        }
        map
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

    pub fn save_local_book(&self, content_hash: &str, lb: &LocalBookState) -> Result<()> {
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

    pub fn update_local_book<F: FnOnce(&mut LocalBookState)>(
        &self,
        content_hash: &str,
        f: F,
    ) -> Result<LocalBookState> {
        let mut lb = self.local_book(content_hash);
        f(&mut lb);
        self.save_local_book(content_hash, &lb)?;
        Ok(lb)
    }

    pub fn save_peer_meta(&self, peer_id: &str, pm: &PeerMeta) -> Result<()> {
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

    pub fn update_peer_meta<F: FnOnce(&mut PeerMeta)>(
        &self,
        peer_id: &str,
        f: F,
    ) -> Result<PeerMeta> {
        let mut pm = self.peer_meta(peer_id);
        f(&mut pm);
        self.save_peer_meta(peer_id, &pm)?;
        Ok(pm)
    }

    pub fn record_cover_mime(&mut self, cover_hash: &str, mime_type: &str) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO cover_blobs (cover_hash, mime_type) VALUES (?1, ?2)",
            params![cover_hash, mime_type],
        )?;
        Ok(())
    }

    pub fn cover_mime(&self, cover_hash: &str) -> String {
        self.conn
            .query_row(
                "SELECT mime_type FROM cover_blobs WHERE cover_hash = ?1",
                params![cover_hash],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or_else(|| "image/webp".to_string())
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

    /// Ensure `gc_state.group_id` is initialized if active peers exist and seed
    /// `seen_matrix[self_id]` by streaming only `hlc` JSON from SQLite.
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
        let mut max_self_hlc = self.last_local_hlc.clone();
        {
            let mut stmt = self.conn.prepare("SELECT hlc FROM sync_records")?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let hlc_json: String = row.get(0)?;
                let Ok(hlc) = serde_json::from_str::<Hlc>(&hlc_json) else {
                    continue;
                };
                if hlc.node == self_id {
                    max_self_hlc = hlc_max(Some(&max_self_hlc), Some(&hlc));
                }
                if !hlc.node.is_empty() && !hlc_is_zero(&hlc) {
                    if record_self_local_write(&mut self.gc_state, self_id, &hlc) {
                        changed = true;
                    }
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

    pub fn get_record(&self, key: &str) -> Option<SyncRecord> {
        let (hlc_json, val_json): (String, String) = self
            .conn
            .query_row(
                "SELECT hlc, value FROM sync_records WHERE key = ?1",
                params![key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .ok()??;
        parse_record_row(key.to_string(), &hlc_json, &val_json)
    }

    fn load_records_by_prefix(&self, prefix: &str) -> Vec<SyncRecord> {
        let upper = prefix_upper_bound(prefix);
        let Ok(mut stmt) = self.conn.prepare(
            "SELECT key, hlc, value FROM sync_records WHERE key >= ?1 AND key < ?2",
        ) else {
            return Vec::new();
        };
        let Ok(mut rows) = stmt.query(params![prefix, upper]) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        while let Ok(Some(row)) = rows.next() {
            if let (Ok(k), Ok(h), Ok(v)) = (
                row.get::<_, String>(0),
                row.get::<_, String>(1),
                row.get::<_, String>(2),
            ) {
                if let Some(rec) = parse_record_row(k, &h, &v) {
                    out.push(rec);
                }
            }
        }
        out
    }

    fn load_keys_by_prefix(&self, prefix: &str) -> Vec<String> {
        let upper = prefix_upper_bound(prefix);
        let Ok(mut stmt) = self
            .conn
            .prepare("SELECT key FROM sync_records WHERE key >= ?1 AND key < ?2")
        else {
            return Vec::new();
        };
        let Ok(mut rows) = stmt.query(params![prefix, upper]) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        while let Ok(Some(row)) = rows.next() {
            if let Ok(k) = row.get::<_, String>(0) {
                out.push(k);
            }
        }
        out
    }

    pub fn records_since_seq(&self, since_seq: u64, limit: usize) -> (Vec<SyncRecord>, bool) {
        let fetch_limit = (limit.saturating_add(1)) as i64;
        let Ok(mut stmt) = self.conn.prepare(
            "SELECT key, hlc, value FROM sync_records WHERE seq > ?1 ORDER BY seq ASC LIMIT ?2",
        ) else {
            return (Vec::new(), false);
        };
        let Ok(mut rows) = stmt.query(params![since_seq as i64, fetch_limit]) else {
            return (Vec::new(), false);
        };
        let mut out = Vec::with_capacity(limit.min(256));
        while let Ok(Some(row)) = rows.next() {
            if out.len() >= limit {
                return (Vec::new(), true);
            }
            if let (Ok(k), Ok(h), Ok(v)) = (
                row.get::<_, String>(0),
                row.get::<_, String>(1),
                row.get::<_, String>(2),
            ) {
                if let Some(rec) = parse_record_row(k, &h, &v) {
                    out.push(rec);
                }
            }
        }
        (out, false)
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

        // Collect purged book delete records ONLY for books touched by the incoming batch
        let touched_books: HashSet<String> = dedup
            .keys()
            .filter_map(|k| book_content_hash_from_key(k).map(|s| s.to_string()))
            .collect();
        let mut purged_deletes: HashMap<String, SyncRecord> = HashMap::new();
        for ch in &touched_books {
            let del_key = key_book_delete(ch);
            let local_del = self.get_record(&del_key);
            let winner = match (local_del.as_ref(), dedup.get(del_key.as_str())) {
                (l, Some(r)) => Some(merge_sync_record(l, r).0),
                (Some(l), None) => Some(l.clone()),
                (None, None) => None,
            };
            if let Some(w) = winner {
                if w.value.get("purged").and_then(|b| b.as_bool()).unwrap_or(false) {
                    purged_deletes.insert(ch.clone(), w);
                }
            }
        }

        let mut changed_records = Vec::new();
        let mut dirty_buckets = HashSet::new();
        let tx = self.conn.transaction()?;
        {
            let mut sel_stmt =
                tx.prepare("SELECT hlc, value FROM sync_records WHERE key = ?1")?;
            let mut put_stmt = tx.prepare(
                "INSERT OR REPLACE INTO sync_records (key, seq, bucket, rec_hash, hlc, value) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;

            for (_, candidate) in dedup {
                let local: Option<SyncRecord> = sel_stmt
                    .query_row(params![&candidate.key], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })
                    .optional()?
                    .and_then(|(h, v)| parse_record_row(candidate.key.clone(), &h, &v));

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

                let (merged, changed) = merge_sync_record(local.as_ref(), &candidate);
                if changed {
                    self.next_seq += 1;
                    let seq = self.next_seq;
                    let bucket = bucket_for_key(&merged.key);
                    let rec_hash = hash_sync_record(&merged);
                    let hlc_json = serde_json::to_string(&merged.hlc)?;
                    let val_json = serde_json::to_string(&merged.value)?;
                    put_stmt.execute(params![
                        merged.key,
                        seq as i64,
                        bucket as i64,
                        rec_hash,
                        hlc_json,
                        val_json
                    ])?;
                    dirty_buckets.insert(bucket);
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
        self.refresh_buckets(&dirty_buckets)?;
        Ok(changed_records)
    }

    pub fn delete_records_batch(&mut self, keys: &[String]) -> Result<usize> {
        if keys.is_empty() {
            return Ok(0);
        }
        let mut deleted = 0usize;
        let mut dirty_buckets = HashSet::new();
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare("DELETE FROM sync_records WHERE key = ?1")?;
            for k in keys {
                let n = stmt.execute(params![k])?;
                if n > 0 {
                    dirty_buckets.insert(bucket_for_key(k));
                    deleted += n;
                }
            }
        }
        tx.commit()?;
        self.refresh_buckets(&dirty_buckets)?;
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
        self.next_seq = 0;

        {
            let mut stmt = tx.prepare(
                "INSERT OR REPLACE INTO sync_records (key, seq, bucket, rec_hash, hlc, value) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            for rec in incoming {
                if rec.key.is_empty() {
                    continue;
                }
                self.next_seq += 1;
                let seq = self.next_seq;
                let bucket = bucket_for_key(&rec.key);
                let rec_hash = hash_sync_record(rec);
                let hlc_json = serde_json::to_string(&rec.hlc)?;
                let val_json = serde_json::to_string(&rec.value)?;
                stmt.execute(params![
                    rec.key,
                    seq as i64,
                    bucket as i64,
                    rec_hash,
                    hlc_json,
                    val_json
                ])?;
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
        self.recompute_all_bucket_hashes()?;

        // Clean up local_books and on-disk book files no longer in the snapshot
        let live_books: HashSet<String> = self.all_book_hashes().into_iter().collect();
        let stale_books: Vec<String> = self
            .all_local_book_hashes()
            .into_iter()
            .filter(|ch| !live_books.contains(ch))
            .collect();
        for ch in &stale_books {
            let _ = self.delete_local_book(ch);
        }
        let _ = self.prune_stale_peer_meta();
        let _ = self.gc_unreferenced_blobs();
        Ok(stale_books)
    }

    fn all_local_book_hashes(&self) -> Vec<String> {
        let Ok(mut stmt) = self.conn.prepare("SELECT content_hash FROM local_books") else {
            return Vec::new();
        };
        let Ok(mut rows) = stmt.query([]) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        while let Ok(Some(row)) = rows.next() {
            if let Ok(ch) = row.get::<_, String>(0) {
                out.push(ch);
            }
        }
        out
    }

    fn all_peer_meta_ids(&self) -> Vec<String> {
        let Ok(mut stmt) = self.conn.prepare("SELECT peer_id FROM peer_meta") else {
            return Vec::new();
        };
        let Ok(mut rows) = stmt.query([]) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        while let Ok(Some(row)) = rows.next() {
            if let Ok(pid) = row.get::<_, String>(0) {
                out.push(pid);
            }
        }
        out
    }

    /// Delete `peer_meta` rows (including `last_seen_at`) for peers that are no longer
    /// active and no longer present in `gc_state.seen_matrix`.
    pub fn prune_stale_peer_meta(&mut self) -> Result<usize> {
        let stale: Vec<String> = self
            .all_peer_meta_ids()
            .into_iter()
            .filter(|pid| {
                !self.is_device_active(pid) && !self.gc_state.seen_matrix.contains_key(pid)
            })
            .collect();
        if stale.is_empty() {
            return Ok(0);
        }
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare("DELETE FROM peer_meta WHERE peer_id = ?1")?;
            for pid in &stale {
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
        let prev = self.get_record(&key);
        let hlc = hlc_tick_monotonic(
            Some(&self.last_local_hlc),
            prev.as_ref().map(|r| &r.hlc),
            node_id,
            now_ms(),
        );
        let rec = SyncRecord {
            key,
            hlc,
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

    fn max_hlc_for_book(&self, content_hash: &str, initial: Hlc) -> Hlc {
        let mut max_hlc = initial;
        for pfx in [
            format!("book:{content_hash}:"),
            format!("pos:{content_hash}:"),
            format!("bm:{content_hash}:"),
        ] {
            let upper = prefix_upper_bound(&pfx);
            if let Ok(mut stmt) = self
                .conn
                .prepare("SELECT hlc FROM sync_records WHERE key >= ?1 AND key < ?2")
            {
                if let Ok(mut rows) = stmt.query(params![pfx, upper]) {
                    while let Ok(Some(row)) = rows.next() {
                        if let Ok(hlc_json) = row.get::<_, String>(0) {
                            if let Ok(h) = serde_json::from_str::<Hlc>(&hlc_json) {
                                max_hlc = hlc_max(Some(&max_hlc), Some(&h));
                            }
                        }
                    }
                }
            }
        }
        max_hlc
    }

    /// Run causal-stability compaction without loading all `sync_records` into RAM:
    /// 1. Advance `gc_floor` from `seen_matrix` across all active devices.
    /// 2. Step-1 book purge: mark fully-acked stable deleted books as `{ purged: true }`.
    /// 3. Stream `sync_records` row-by-row to identify & delete purged aux keys and stable tombstones.
    /// 4. Clean up orphaned `local_books` rows and unreferenced cover/font blobs.
    pub fn run_compaction(&mut self, self_id: &str) -> Result<(Vec<SyncRecord>, usize)> {
        let active = self.active_device_ids();
        let retired = self.retired_device_ids();
        let pruned_changed = prune_retired_seen_rows(&mut self.gc_state, &retired, self_id);
        let (stable, floor_changed) = advance_gc_floor(&mut self.gc_state, &active);

        // Step 1: inspect ONLY `book:` prefix records for eligible deleted books
        let book_records = self.load_records_by_prefix("book:");
        let ready_books: Vec<(String, Value, Hlc)> = {
            find_books_ready_for_purge_step1(book_records.iter(), &active, &stable)
                .into_iter()
                .map(|(ch, del_rec)| {
                    let mut val = del_rec.value.clone();
                    if let Some(obj) = val.as_object_mut() {
                        obj.insert("purged".to_string(), json!(true));
                    }
                    let max_book_hlc = self.max_hlc_for_book(&ch, del_rec.hlc.clone());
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

        // Step 2: collect purged book delete records via `book:` prefix, then stream all rows
        let mut purged_books: HashMap<String, SyncRecord> = HashMap::new();
        for rec in self.load_records_by_prefix("book:") {
            if let Some(ParsedKey::Book {
                content_hash,
                field: "delete",
            }) = parse_sync_key(&rec.key)
            {
                if rec.value.get("purged").and_then(|b| b.as_bool()).unwrap_or(false) {
                    purged_books.insert(content_hash.to_string(), rec);
                }
            }
        }

        let to_delete = {
            let mut stmt = self
                .conn
                .prepare("SELECT key, hlc, value FROM sync_records")?;
            let mut rows = stmt.query([])?;
            let mut del_keys = Vec::new();
            while let Some(row) = rows.next()? {
                let key: String = row.get(0)?;
                let hlc_json: String = row.get(1)?;
                let val_json: String = row.get(2)?;
                let Some(r) = parse_record_row(key, &hlc_json, &val_json) else {
                    continue;
                };
                if let Some(ch) = book_content_hash_from_key(&r.key) {
                    if let Some(del_rec) = purged_books.get(ch) {
                        if is_book_auxiliary_key(&r.key, ch)
                            && hlc_compare(Some(&r.hlc), Some(&del_rec.hlc))
                                != std::cmp::Ordering::Greater
                        {
                            del_keys.push(r.key);
                            continue;
                        }
                    }
                }
                if is_purgeable_tombstone(&r)
                    && is_hlc_at_or_below_floor(&r.hlc, &self.gc_state.gc_floor)
                {
                    del_keys.push(r.key);
                }
            }
            del_keys
        };

        let deleted_count = self.delete_records_batch(&to_delete)?;

        if deleted_count > 0 || !step1_written.is_empty() || floor_changed || pruned_changed {
            let live_books: HashSet<String> = self.all_book_hashes().into_iter().collect();
            for ch in self.all_local_book_hashes() {
                if !live_books.contains(&ch) {
                    let _ = self.delete_local_book(&ch);
                }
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
        self.load_records_by_prefix("dev:")
            .into_iter()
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
        let Ok(mut stmt) = self.conn.prepare("SELECT key, hlc, value FROM sync_records") else {
            return 0;
        };
        let Ok(mut rows) = stmt.query([]) else {
            return 0;
        };
        let mut count = 0usize;
        while let Ok(Some(row)) = rows.next() {
            let (Ok(k), Ok(h), Ok(v)) = (
                row.get::<_, String>(0),
                row.get::<_, String>(1),
                row.get::<_, String>(2),
            ) else {
                continue;
            };
            let Some(r) = parse_record_row(k, &h, &v) else {
                continue;
            };
            let is_tomb = is_purgeable_tombstone(&r)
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
                );
            if is_tomb {
                count += 1;
            }
        }
        count
    }

    /// Remove orphaned `books/<hash>.part` files whose book no longer exists,
    /// is globally deleted, is hidden locally, or already has its final file on disk.
    pub fn gc_orphaned_part_files(&self) -> usize {
        let books_dir = self.data_dir.join("books");
        let Ok(entries) = std::fs::read_dir(&books_dir) else {
            return 0;
        };

        let mut resumable_books: HashSet<String> = HashSet::new();
        for ch in self.all_book_hashes() {
            if self.get_record(&key_book_meta(&ch)).is_none() {
                continue;
            }
            if self.book_is_globally_deleted(&ch) {
                continue;
            }
            let lb = self.local_book(&ch);
            if lb.hidden_locally || books_dir.join(&ch).is_file() {
                continue;
            }
            resumable_books.insert(ch);
        }

        let mut removed_parts = 0usize;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let Some(stem) = name.strip_suffix(".part") else {
                continue;
            };
            if !resumable_books.contains(stem) && entry.path().is_file() {
                if std::fs::remove_file(entry.path()).is_ok() {
                    removed_parts += 1;
                }
            }
        }
        removed_parts
    }

    /// Garbage-collect on-disk covers, fonts, and orphaned `.part` downloads that
    /// are no longer referenced by any live record.
    pub fn gc_unreferenced_blobs(&mut self) -> Result<(usize, usize, usize)> {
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

        let stale_mimes: Vec<String> = {
            let mut stmt = self.conn.prepare("SELECT cover_hash FROM cover_blobs")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            rows.filter_map(|r| r.ok())
                .filter(|h| !live_covers.contains(h))
                .collect()
        };
        for h in stale_mimes {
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

        let removed_parts = self.gc_orphaned_part_files();
        Ok((removed_covers, removed_fonts, removed_parts))
    }

    // -------------------------------------------------------------------------
    // Domain Projection Queries over `sync_records` (Indexed SQLite Lookups)
    // -------------------------------------------------------------------------

    pub fn is_device_active(&self, device_id: &str) -> bool {
        self.get_record(&key_dev_member(device_id))
            .and_then(|r| r.value.get("active").and_then(|b| b.as_bool()))
            .unwrap_or(false)
    }

    pub fn device_name_for(&self, device_id: &str) -> String {
        self.get_record(&key_dev_profile(device_id))
            .and_then(|r| {
                r.value
                    .get("name")
                    .and_then(|s| s.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| "Paired Device".to_string())
    }

    pub fn device_color_for(&self, device_id: &str) -> String {
        self.get_record(&key_dev_profile(device_id))
            .and_then(|r| {
                r.value
                    .get("color")
                    .and_then(|s| s.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_default()
    }

    pub fn device_is_gateway(&self, device_id: &str) -> bool {
        self.get_record(&key_dev_profile(device_id))
            .and_then(|r| r.value.get("isGateway").and_then(|b| b.as_bool()))
            .unwrap_or(false)
    }

    pub fn device_relay_url(&self, device_id: &str) -> String {
        let pm = self.peer_meta(device_id);
        if !pm.relay_hint.is_empty() {
            return pm.relay_hint;
        }
        self.get_record(&key_dev_relay(device_id))
            .and_then(|r| {
                r.value
                    .get("relayUrl")
                    .and_then(|s| s.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_default()
    }

    pub fn all_device_ids(&self) -> Vec<String> {
        let mut ids = HashSet::new();
        for key in self.load_keys_by_prefix("dev:") {
            if let Some(ParsedKey::Device { device_id, .. }) = parse_sync_key(&key) {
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

    pub fn book_is_purged(&self, content_hash: &str) -> bool {
        self.get_record(&key_book_delete(content_hash))
            .and_then(|r| r.value.get("purged").and_then(|b| b.as_bool()))
            .unwrap_or(false)
    }

    pub fn all_book_hashes(&self) -> Vec<String> {
        let mut set = HashSet::new();
        for key in self.load_keys_by_prefix("book:") {
            if let Some(ParsedKey::Book {
                content_hash,
                field: "meta",
            }) = parse_sync_key(&key)
            {
                if !self.book_is_purged(content_hash) {
                    set.insert(content_hash.to_string());
                }
            }
        }
        let mut list: Vec<String> = set.into_iter().collect();
        list.sort();
        list
    }

    pub fn book_title(&self, content_hash: &str) -> String {
        self.get_record(&key_book_meta(content_hash))
            .and_then(|r| {
                r.value
                    .get("title")
                    .and_then(|s| s.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| "Untitled".to_string())
    }

    pub fn book_file_name(&self, content_hash: &str) -> String {
        self.get_record(&key_book_meta(content_hash))
            .and_then(|r| {
                r.value
                    .get("fileName")
                    .and_then(|s| s.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| "book.epub".to_string())
    }

    pub fn book_mime_type(&self, content_hash: &str) -> String {
        self.get_record(&key_book_meta(content_hash))
            .and_then(|r| {
                r.value
                    .get("mimeType")
                    .and_then(|s| s.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_default()
    }

    pub fn book_cover_hash(&self, content_hash: &str) -> Option<String> {
        self.get_record(&key_book_cover(content_hash)).and_then(|r| {
            r.value
                .get("coverHash")
                .and_then(|s| s.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
        })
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
                r.value
                    .get("acked")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
                    && r.value.get("proposalKey").and_then(|s| s.as_str()) == Some(proposal_key)
            })
    }

    pub fn local_book(&self, content_hash: &str) -> LocalBookState {
        let Ok(opt) = self
            .conn
            .query_row(
                "SELECT has_file, hidden_locally, dismissed_proposals FROM local_books WHERE content_hash = ?1",
                params![content_hash],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()
        else {
            return LocalBookState::default();
        };
        let Some((has_file, hidden, dismissed_json)) = opt else {
            return LocalBookState::default();
        };
        LocalBookState {
            has_file: has_file != 0,
            hidden_locally: hidden != 0,
            dismissed_proposals: serde_json::from_str(&dismissed_json).unwrap_or_default(),
        }
    }

    pub fn peer_meta(&self, peer_id: &str) -> PeerMeta {
        let Ok(opt) = self
            .conn
            .query_row(
                "SELECT last_seen_at, relay_hint, available_files, local_files_hash, last_remote_seq FROM peer_meta WHERE peer_id = ?1",
                params![peer_id],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<i64>>(4)?,
                    ))
                },
            )
            .optional()
        else {
            return PeerMeta::default();
        };
        let Some((last_seen, relay_hint, files_json, files_hash, seq_opt)) = opt else {
            return PeerMeta::default();
        };
        PeerMeta {
            last_seen_at: last_seen.max(0) as u64,
            relay_hint,
            available_files: serde_json::from_str(&files_json).unwrap_or_default(),
            local_files_hash: files_hash,
            last_remote_seq: seq_opt.filter(|&s| s >= 0).map(|s| s as u64),
        }
    }

    pub fn all_peer_available_files(&self) -> HashMap<String, HashSet<String>> {
        let mut out = HashMap::new();
        let Ok(mut stmt) = self
            .conn
            .prepare("SELECT peer_id, available_files FROM peer_meta")
        else {
            return out;
        };
        let Ok(mut rows) = stmt.query([]) else {
            return out;
        };
        while let Ok(Some(row)) = rows.next() {
            if let (Ok(pid), Ok(files_json)) =
                (row.get::<_, String>(0), row.get::<_, String>(1))
            {
                let set: HashSet<String> = serde_json::from_str(&files_json).unwrap_or_default();
                out.insert(pid, set);
            }
        }
        out
    }

    pub fn shared_gateway_url(&self) -> String {
        self.get_record(&key_group_config())
            .and_then(|r| {
                r.value
                    .get("gatewayUrl")
                    .and_then(|s| s.as_str())
                    .map(|s| s.trim().to_string())
            })
            .unwrap_or_default()
    }

    pub fn shared_stun_servers(&self) -> Option<String> {
        self.get_record(&key_group_config()).and_then(|r| {
            r.value
                .get("stunServers")
                .and_then(|s| s.as_str())
                .map(|s| s.to_string())
        })
    }

    pub fn active_themes_count(&self) -> usize {
        self.load_records_by_prefix("theme:")
            .into_iter()
            .filter(|r| {
                !r.value
                    .get("deleted")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
            })
            .count()
    }

    pub fn active_fonts_count(&self) -> usize {
        self.load_records_by_prefix("font:")
            .into_iter()
            .filter(|r| {
                !r.value
                    .get("deleted")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
            })
            .count()
    }

    pub fn active_font_blob_hashes(&self) -> Vec<String> {
        let mut out = Vec::new();
        for rec in self.load_records_by_prefix("font:") {
            if !rec
                .value
                .get("deleted")
                .and_then(|b| b.as_bool())
                .unwrap_or(false)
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

    pub fn set_active_pairing(&self, secret: &str, expires_at: u64) -> Result<()> {
        let json = serde_json::to_string(&StoredPairingSession {
            secret: secret.to_string(),
            expires_at,
        })?;
        self.conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('active_pairing', ?1)",
            params![json],
        )?;
        Ok(())
    }

    pub fn get_active_pairing(&self) -> Result<Option<StoredPairingSession>> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'active_pairing'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw.and_then(|s| serde_json::from_str::<StoredPairingSession>(&s).ok()))
    }

    pub fn clear_active_pairing(&self) -> Result<()> {
        self.conn
            .execute("DELETE FROM meta WHERE key = 'active_pairing'", [])?;
        Ok(())
    }

    pub fn set_runtime_transport(&self, cfg: &RuntimeTransportConfig) -> Result<()> {
        let json = serde_json::to_string(cfg)?;
        self.conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('runtime_transport', ?1)",
            params![json],
        )?;
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Secret Key & On-Disk Binary Blobs
    // -------------------------------------------------------------------------

    pub fn load_or_create_secret_key(&self) -> Result<SecretKey> {
        load_or_create_secret_key_in_dir(&self.data_dir)
    }

    pub fn book_path(&self, content_hash: &str) -> Result<PathBuf> {
        validate_hash(content_hash)?;
        Ok(self.data_dir.join("books").join(content_hash))
    }

    pub fn book_part_path(&self, content_hash: &str) -> Result<PathBuf> {
        validate_hash(content_hash)?;
        Ok(self
            .data_dir
            .join("books")
            .join(format!("{content_hash}.part")))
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
        self.cover_path(cover_hash)
            .map(|p| p.is_file())
            .unwrap_or(false)
    }

    pub fn has_font_on_disk(&self, blob_hash: &str) -> bool {
        self.font_path(blob_hash)
            .map(|p| p.is_file())
            .unwrap_or(false)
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
        let part_path = self.book_part_path(content_hash)?;
        if part_path.exists() {
            std::fs::remove_file(&part_path)?;
        }
        Ok(())
    }

    pub fn delete_local_book(&self, content_hash: &str) -> Result<()> {
        let _ = self.delete_book_file(content_hash);
        self.conn.execute(
            "DELETE FROM local_books WHERE content_hash = ?1",
            params![content_hash],
        )?;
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
        let Ok(mut stmt) = self.conn.prepare(
            "SELECT content_hash FROM local_books WHERE has_file != 0 AND hidden_locally = 0",
        ) else {
            return Vec::new();
        };
        let Ok(mut rows) = stmt.query([]) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        while let Ok(Some(row)) = rows.next() {
            if let Ok(ch) = row.get::<_, String>(0) {
                out.push(ch);
            }
        }
        out
    }
}

fn validate_hash(hash: &str) -> Result<()> {
    if hash.is_empty() || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("Invalid hash: {hash}");
    }
    Ok(())
}

fn load_existing_secret_key(data_dir: &Path) -> Result<SecretKey> {
    let key_path = data_dir.join("secret.key");
    let bytes = std::fs::read(&key_path)
        .with_context(|| format!("Failed to read {}", key_path.display()))?;
    let arr: [u8; 32] = bytes
        .try_into()
        .map_err(|_| anyhow::anyhow!("{} must be exactly 32 bytes", key_path.display()))?;
    Ok(SecretKey::from_bytes(&arr))
}

fn load_or_create_secret_key_in_dir(data_dir: &Path) -> Result<SecretKey> {
    let key_path = data_dir.join("secret.key");
    if key_path.exists() {
        return load_existing_secret_key(data_dir);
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

/// Returns true once the running gateway has initialized `secret.key` and
/// recorded `meta['runtime_transport']` in `state.db`.
pub fn has_runtime_transport_in_db(data_dir: &Path) -> bool {
    if !data_dir.join("secret.key").is_file() {
        return false;
    }
    let db_path = data_dir.join("state.db");
    if !db_path.is_file() {
        return false;
    }
    let Ok(conn) = Connection::open(&db_path) else {
        return false;
    };
    let _ = conn.busy_timeout(Duration::from_millis(500));
    conn.query_row(
        "SELECT 1 FROM meta WHERE key = 'runtime_transport'",
        [],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .ok()
    .flatten()
    .is_some()
}

/// Generate a fresh pairing session and persist it directly into `state.db`'s
/// `meta['active_pairing']` so an already-running `ebookreader-gateway run`
/// instance can validate and complete the incoming `PAIR_REQUEST` without
/// touching the daemon's in-memory sync caches or files.
pub fn create_pairing_code_in_db(data_dir: &Path, ttl_ms: u64) -> Result<String> {
    let key = load_existing_secret_key(data_dir)?;
    let endpoint_id = key.public().to_string();

    let db_path = data_dir.join("state.db");
    let conn = Connection::open(&db_path)
        .with_context(|| format!("Failed to open SQLite DB {}", db_path.display()))?;
    conn.busy_timeout(SQLITE_BUSY_TIMEOUT)?;

    let device_name: String = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'device_name'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "EbookReader Gateway".to_string());

    let transport: RuntimeTransportConfig = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'runtime_transport'",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| {
            let relay_url = conn
                .query_row(
                    "SELECT value FROM sync_records WHERE key = ?1",
                    params![key_dev_relay(&endpoint_id)],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten()
                .and_then(|v| serde_json::from_str::<Value>(&v).ok())
                .and_then(|v| {
                    v.get("relayUrl")
                        .and_then(|s| s.as_str())
                        .map(|s| s.to_string())
                })
                .unwrap_or_default();
            RuntimeTransportConfig {
                relay_url,
                custom_relay: false,
                local_gateway_url: String::new(),
            }
        });

    let (gw_url, gw_shared) = if !transport.local_gateway_url.trim().is_empty() {
        (transport.local_gateway_url.trim().to_string(), false)
    } else {
        let shared = conn
            .query_row(
                "SELECT value FROM sync_records WHERE key = ?1",
                params![key_group_config()],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            .and_then(|v| serde_json::from_str::<Value>(&v).ok())
            .and_then(|v| {
                v.get("gatewayUrl")
                    .and_then(|s| s.as_str())
                    .map(|s| s.trim().to_string())
            })
            .unwrap_or_default();
        if shared.is_empty() {
            (String::new(), false)
        } else {
            (shared, true)
        }
    };

    let mut buf = [0u8; 16];
    rand::rng().fill_bytes(&mut buf);
    let secret = URL_SAFE_NO_PAD.encode(buf);
    let expires_at = now_ms() + ttl_ms;

    let session_json = serde_json::to_string(&StoredPairingSession {
        secret: secret.clone(),
        expires_at,
    })?;
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('active_pairing', ?1)",
        params![session_json],
    )?;

    Ok(encode_pairing_code(
        &endpoint_id,
        &transport.relay_url,
        &secret,
        &device_name,
        true,
        transport.custom_relay,
        &gw_url,
        gw_shared,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{compute_sync_state_hashes, key_bookmark};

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

    fn all_records_for_test(store: &Store) -> Vec<SyncRecord> {
        let mut stmt = store
            .conn
            .prepare("SELECT key, hlc, value FROM sync_records")
            .unwrap();
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .unwrap();
        rows.filter_map(|r| r.ok())
            .filter_map(|(k, h, v)| parse_record_row(k, &h, &v))
            .collect()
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

            // Overflow detection when more than `limit` records exist
            let (delta_ov, overflow2) = store.records_since_seq(0, 1);
            assert!(overflow2);
            assert!(delta_ov.is_empty());

            // Verify incremental Merkle root_hash & bucket_hashes match full recomputation
            let all = all_records_for_test(&store);
            let expected = compute_sync_state_hashes(all.iter());
            assert_eq!(store.root_hash(), expected.root_hash);
            assert_eq!(store.bucket_hashes().as_slice(), expected.bucket_hashes.as_slice());
            for (b, expected_map) in expected.buckets.iter().enumerate() {
                assert_eq!(&store.bucket_entries(b), expected_map);
            }
        }

        // Reopen and verify seq, Merkle hashes, & relay clearing
        {
            let mut store = Store::open(dir.clone(), None).unwrap();
            assert_eq!(store.current_seq(), 2);
            assert!(store.is_device_active("devA"));
            let all_before = all_records_for_test(&store);
            assert_eq!(
                store.root_hash(),
                compute_sync_state_hashes(all_before.iter()).root_hash
            );
            store
                .put_local_record(key_dev_relay("devA"), "devA", json!({ "relayUrl": "" }))
                .unwrap();
            assert_eq!(store.current_seq(), 3);
            assert_eq!(store.device_relay_url("devA"), "");
            let all_after = all_records_for_test(&store);
            assert_eq!(
                store.root_hash(),
                compute_sync_state_hashes(all_after.iter()).root_hash
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_v2_sqlite_tables_into_v5_indexed_sync_records() {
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

        // Verify v5 migration dropped all legacy v2 tables, populated rec_hash/bucket, and matches full hash
        let schema_ver: String = store
            .conn
            .query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(schema_ver, STATE_SCHEMA_VERSION.to_string());
        for legacy in [
            "devices",
            "books",
            "positions",
            "bookmarks",
            "themes",
            "fonts",
            "device_settings",
        ] {
            let exists = store
                .conn
                .query_row(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    params![legacy],
                    |_| Ok(()),
                )
                .is_ok();
            assert!(!exists, "legacy table {legacy} should have been dropped");
        }
        let all = all_records_for_test(&store);
        assert_eq!(
            store.root_hash(),
            compute_sync_state_hashes(all.iter()).root_hash
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_v4_sqlite_sync_records_to_v5_bucket_and_rec_hash() {
        let dir = temp_dir("migrate-v4");
        let db_path = dir.join("state.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "
                CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE sync_records (
                    key TEXT PRIMARY KEY,
                    seq INTEGER NOT NULL,
                    hlc TEXT NOT NULL,
                    value TEXT NOT NULL
                );
                CREATE INDEX idx_sync_records_seq ON sync_records(seq);
                ",
            )
            .unwrap();
            conn.execute("INSERT INTO meta VALUES ('schema_version', '4')", [])
                .unwrap();
            conn.execute(
                "INSERT INTO sync_records (key, seq, hlc, value) VALUES (?1, 1, ?2, ?3)",
                params![
                    key_dev_member("devA"),
                    r#"{"wall":1000,"counter":0,"node":"devA"}"#,
                    r#"{"active":true}"#
                ],
            )
            .unwrap();
        }

        let store = Store::open(dir.clone(), None).unwrap();
        assert!(store.is_device_active("devA"));
        let all = all_records_for_test(&store);
        let expected = compute_sync_state_hashes(all.iter());
        assert_eq!(store.root_hash(), expected.root_hash);
        assert_eq!(store.bucket_hashes().as_slice(), expected.bucket_hashes.as_slice());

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
                key_book_meta("beef02"),
                "gw",
                json!({ "title": "Gone", "author": "", "fileName": "b.epub", "fileSize": 10, "mimeType": "", "addedAt": 100 }),
            )
            .unwrap();
        // Give beef02 an on-disk file and local_books row to verify Step 1 deletes them immediately
        std::fs::write(store.book_path("beef02").unwrap(), b"epubbytes").unwrap();
        store
            .save_local_book(
                "beef02",
                &LocalBookState {
                    has_file: true,
                    hidden_locally: true,
                    dismissed_proposals: HashMap::new(),
                },
            )
            .unwrap();
        let del_rec = store
            .put_local_record(
                key_book_delete("beef02"),
                "gw",
                json!({ "proposedBy": "gw", "proposedAt": 200, "cancelledAt": 0 }),
            )
            .unwrap()
            .unwrap();
        let ack_a = SyncRecord {
            key: key_book_delack("beef02", "devA"),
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

        // Round 1: bookmark is purged, beef02 transitions to Step 1 (purged: true),
        // auxiliary keys + local_books row + on-disk book file drop immediately while delete tombstone stays
        let (step1, deleted1) = store.run_compaction("gw").unwrap();
        assert_eq!(step1.len(), 1);
        assert!(deleted1 >= 2);
        assert!(store.get_record(&key_bookmark("book1", "cfi1")).is_none());
        assert!(store.get_record(&key_book_meta("beef02")).is_none());
        assert!(store.get_record(&key_book_delete("beef02")).is_some());
        assert!(!store.book_path("beef02").unwrap().exists());
        let lb_count_after_step1: i64 = store
            .conn
            .query_row(
                "SELECT COUNT(*) FROM local_books WHERE content_hash = 'beef02'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(lb_count_after_step1, 0);
        assert!(!store.all_book_hashes().contains(&"beef02".to_string()));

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

        // Round 2: devA observes step1's purged delete record -> Step 2 drops beef02:delete too
        store
            .gc_state_mut()
            .seen_matrix
            .entry("devA".into())
            .or_default()
            .insert("gw".into(), step1[0].hlc.clone());
        let (_step1b, deleted2) = store.run_compaction("gw").unwrap();
        assert_eq!(deleted2, 1);
        assert!(store.get_record(&key_book_delete("beef02")).is_none());

        // Merkle hash still matches full recomputation after compaction deletes
        let all_after = all_records_for_test(&store);
        assert_eq!(
            store.root_hash(),
            compute_sync_state_hashes(all_after.iter()).root_hash
        );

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
        assert!(
            stored_json.contains("\"nodes\""),
            "expected compact gc_state in SQLite, got: {stored_json}"
        );
        assert!(
            stored_json.contains("\"base\""),
            "expected base timestamp in compact gc_state, got: {stored_json}"
        );
        assert!(!stored_json.contains("\"seenMatrix\""));
        drop(store);

        let mut reopened = Store::open(dir.clone(), Some("GW".into())).unwrap();
        assert_eq!(reopened.gc_state(), &expected_gc);

        // Retiring devA prunes devA's seen_matrix row and stale peer_meta (last_seen_at) while keeping gc_floor
        reopened
            .update_peer_meta("devA", |pm| pm.last_seen_at = 12345)
            .unwrap();
        reopened
            .put_local_record(key_dev_member("devA"), "gw", json!({ "active": false }))
            .unwrap();
        reopened.run_compaction("gw").unwrap();
        assert!(!reopened.gc_state().seen_matrix.contains_key("devA"));
        assert!(reopened.gc_state().gc_floor.contains_key("devA"));
        let pm_count: i64 = reopened
            .conn
            .query_row(
                "SELECT COUNT(*) FROM peer_meta WHERE peer_id = 'devA'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pm_count, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sweeps_orphaned_part_files_and_preserves_resumable_live_parts() {
        let dir = temp_dir("part-gc");
        let mut store = Store::open(dir.clone(), Some("GW".into())).unwrap();

        // 1. Live book without final file -> its .part MUST be preserved for resume
        store
            .put_local_record(
                key_book_meta("1111"),
                "gw",
                json!({ "title": "Downloading", "author": "", "fileName": "a.epub", "fileSize": 100, "mimeType": "", "addedAt": 100 }),
            )
            .unwrap();
        let live_part = store.book_part_path("1111").unwrap();
        std::fs::write(&live_part, b"partial").unwrap();

        // 2. Live book that already has its completed file -> stale .part MUST be swept
        store
            .put_local_record(
                key_book_meta("2222"),
                "gw",
                json!({ "title": "Done", "author": "", "fileName": "b.epub", "fileSize": 100, "mimeType": "", "addedAt": 100 }),
            )
            .unwrap();
        std::fs::write(store.book_path("2222").unwrap(), b"fullbook").unwrap();
        let done_part = store.book_part_path("2222").unwrap();
        std::fs::write(&done_part, b"stale").unwrap();

        // 3. Globally deleted book -> .part MUST be swept
        store
            .put_local_record(
                key_book_meta("3333"),
                "gw",
                json!({ "title": "Deleted", "author": "", "fileName": "c.epub", "fileSize": 100, "mimeType": "", "addedAt": 100 }),
            )
            .unwrap();
        store
            .put_local_record(
                key_book_delete("3333"),
                "gw",
                json!({ "proposedBy": "gw", "proposedAt": 200, "cancelledAt": 0 }),
            )
            .unwrap();
        let deleted_part = store.book_part_path("3333").unwrap();
        std::fs::write(&deleted_part, b"del").unwrap();

        // 4. Unknown book hash -> .part MUST be swept
        let unknown_part = store.book_part_path("deadbeef").unwrap();
        std::fs::write(&unknown_part, b"orphan").unwrap();

        let (_, _, removed_parts) = store.gc_unreferenced_blobs().unwrap();
        assert_eq!(removed_parts, 3);
        assert!(live_part.exists(), "resumable .part for live book must be kept");
        assert!(!done_part.exists());
        assert!(!deleted_part.exists());
        assert!(!unknown_part.exists());

        // 5. delete_book_file also removes the book's .part file
        store.delete_book_file("1111").unwrap();
        assert!(!live_part.exists());

        // 6. Store::open sweeps orphaned .part files left on disk from prior crashes
        let crash_part = store.book_part_path("cafe").unwrap();
        std::fs::write(&crash_part, b"crash").unwrap();
        drop(store);

        let _reopened = Store::open(dir.clone(), None).unwrap();
        assert!(!crash_part.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
