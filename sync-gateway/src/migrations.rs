//! Dedicated SQLite & filesystem migration runner for `ebookreader-gateway`.
//!
//! All schema creation, historical migrations (v2 -> v3 -> v4), and future
//! migrations live exclusively in this module. Once `run_migrations()` returns,
//! `state.db` is guaranteed to be at `CURRENT_SCHEMA_VERSION` with no legacy
//! tables or keys remaining.

use std::collections::HashMap;
use std::path::Path;

use anyhow::{Result, bail};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

use crate::model::{
    Hlc, SyncRecord, bucket_for_key, hash_sync_record, key_book_completed, key_book_cover,
    key_book_delack, key_book_delete, key_book_meta, key_bookmark, key_dev_member, key_dev_profile,
    key_dev_relay, key_font, key_group_config, key_position, key_settings, key_theme,
    merge_sync_record, now_ms,
};

pub const CURRENT_SCHEMA_VERSION: u32 = 5;

const LEGACY_V2_TABLES: &[&str] = &[
    "devices",
    "books",
    "positions",
    "bookmarks",
    "themes",
    "fonts",
    "device_settings",
];

pub fn init_current_schema(conn: &Connection) -> Result<()> {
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
            bucket INTEGER NOT NULL DEFAULT 0,
            rec_hash TEXT NOT NULL DEFAULT '',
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

/// Ensure `state.db` is upgraded to `CURRENT_SCHEMA_VERSION`.
///
/// Fast path: when `schema_version == CURRENT_SCHEMA_VERSION`, does a single
/// `meta` lookup and returns immediately.
pub fn run_migrations(conn: &Connection, data_dir: &Path) -> Result<()> {
    init_current_schema(conn)?;

    let schema_ver: u32 = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'schema_version'",
            [],
            |r| r.get::<_, String>(0),
        )
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    if schema_ver == CURRENT_SCHEMA_VERSION {
        ensure_v5_covering_index(conn)?;
        return Ok(());
    }
    if schema_ver > CURRENT_SCHEMA_VERSION {
        bail!(
            "state.db schema_version {schema_ver} is newer than supported version {CURRENT_SCHEMA_VERSION}"
        );
    }

    if schema_ver == 0 {
        ensure_v5_covering_index(conn)?;
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?1)",
            params![CURRENT_SCHEMA_VERSION.to_string()],
        )?;
        return Ok(());
    }

    let mut cur = schema_ver;
    if cur < 3 {
        migrate_v2_to_v3(conn, data_dir)?;
        cur = 3;
    }
    if cur < 4 {
        migrate_v3_to_v4(conn)?;
        cur = 4;
    }
    if cur < 5 {
        migrate_v4_to_v5(conn)?;
        cur = 5;
    }

    debug_assert_eq!(cur, CURRENT_SCHEMA_VERSION);
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?1)",
        params![CURRENT_SCHEMA_VERSION.to_string()],
    )?;
    Ok(())
}

fn ensure_v5_covering_index(conn: &Connection) -> Result<()> {
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_sync_records_bucket_key_hash ON sync_records(bucket, key, rec_hash)",
        [],
    )?;
    Ok(())
}

fn column_exists(conn: &Connection, table: &str, col: &str) -> Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        if name == col {
            return Ok(true);
        }
    }
    Ok(false)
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

fn migrate_v2_to_v3(conn: &Connection, data_dir: &Path) -> Result<()> {
    let existing_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM sync_records", [], |r| r.get(0))?;
    if existing_count > 0 {
        return Ok(());
    }

    let now = now_ms();
    let mut recs: HashMap<String, SyncRecord> = HashMap::new();
    let mut insert_rec = |rec: SyncRecord| {
        if let Some(prev) = recs.get(&rec.key) {
            let (merged, _) = merge_sync_record(Some(prev), &rec);
            recs.insert(rec.key, merged);
        } else {
            recs.insert(rec.key.clone(), rec);
        }
    };

    let mut peer_rows: Vec<(String, u64, String)> = Vec::new();
    let mut local_book_rows: Vec<(String, bool, bool, String)> = Vec::new();
    let mut cover_mime_rows: Vec<(String, String)> = Vec::new();

    for (_, v) in load_legacy_json_table(conn, "devices")? {
        let Some(dev_id) = v.get("deviceId").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
            continue;
        };
        let added_at = v.get("addedAt").and_then(|n| n.as_u64()).unwrap_or(0);
        let removed_at = v.get("removedAt").and_then(|n| n.as_u64()).unwrap_or(0);
        let active = added_at > removed_at;
        insert_rec(SyncRecord {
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
        insert_rec(SyncRecord {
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
            insert_rec(SyncRecord {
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
        peer_rows.push((dev_id.to_string(), last_seen, relay.to_string()));
    }

    for (_, v) in load_legacy_json_table(conn, "books")? {
        let Some(ch) = v.get("contentHash").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
            continue;
        };
        let added_at = v.get("addedAt").and_then(|n| n.as_u64()).unwrap_or(now);
        let meta_hlc: Hlc = v
            .get("metaHlc")
            .and_then(|h| serde_json::from_value(h.clone()).ok())
            .unwrap_or(Hlc {
                wall: added_at,
                counter: 0,
                node: "migrated".into(),
            });
        insert_rec(SyncRecord {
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
            insert_rec(SyncRecord {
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
            insert_rec(SyncRecord {
                key: key_book_cover(ch),
                hlc: cover_hlc,
                value: json!({ "coverHash": cover_hash }),
            });
        }
        if let Some(cov_h) = cover_hash {
            let old_path = data_dir.join("covers").join(ch);
            let new_path = data_dir.join("covers").join(cov_h);
            if old_path.is_file() {
                if !new_path.is_file() {
                    let _ = std::fs::copy(&old_path, &new_path);
                }
                if ch != cov_h {
                    let _ = std::fs::remove_file(&old_path);
                }
                let mime = v
                    .get("coverMimeType")
                    .and_then(|s| s.as_str())
                    .unwrap_or("image/webp");
                cover_mime_rows.push((cov_h.to_string(), mime.to_string()));
            }
        }
        if let Some(ds) = v.get("deleteState").filter(|d| d.is_object()) {
            let proposed_by = ds.get("proposedBy").and_then(|s| s.as_str()).unwrap_or("");
            let proposed_at = ds.get("proposedAt").and_then(|n| n.as_u64()).unwrap_or(0);
            let cancelled_at = ds.get("cancelledAt").and_then(|n| n.as_u64()).unwrap_or(0);
            if proposed_at > 0 || cancelled_at > 0 {
                insert_rec(SyncRecord {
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
                                insert_rec(SyncRecord {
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
        local_book_rows.push((
            ch.to_string(),
            v.get("hasFile").and_then(|b| b.as_bool()).unwrap_or(false),
            v.get("hiddenLocally").and_then(|b| b.as_bool()).unwrap_or(false),
            serde_json::to_string(&dismissed)?,
        ));
    }

    for (_, v) in load_legacy_json_table(conn, "positions")? {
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
        insert_rec(SyncRecord {
            key: key_position(ch, dev),
            hlc,
            value: val,
        });
    }

    for (_, v) in load_legacy_json_table(conn, "bookmarks")? {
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
        insert_rec(SyncRecord {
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

    for (_, v) in load_legacy_json_table(conn, "themes")? {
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
        insert_rec(SyncRecord {
            key: key_theme(id),
            hlc,
            value: Value::Object(obj),
        });
    }

    for (_, v) in load_legacy_json_table(conn, "fonts")? {
        let Some(id) = v.get("id").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
            continue;
        };
        let hlc: Hlc = v
            .get("hlc")
            .and_then(|h| serde_json::from_value(h.clone()).ok())
            .unwrap_or_default();
        insert_rec(SyncRecord {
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

    for (_, v) in load_legacy_json_table(conn, "device_settings")? {
        let Some(dev) = v.get("deviceId").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) else {
            continue;
        };
        let hlc: Hlc = v
            .get("hlc")
            .and_then(|h| serde_json::from_value(h.clone()).ok())
            .unwrap_or_default();
        insert_rec(SyncRecord {
            key: key_settings(dev),
            hlc,
            value: v.get("settings").cloned().unwrap_or_else(|| json!({})),
        });
    }

    let legacy_gc: Option<Value> = conn
        .query_row("SELECT value FROM meta WHERE key = 'group_config'", [], |r| {
            r.get::<_, String>(0)
        })
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    if let Some(gc) = legacy_gc {
        let hlc: Hlc = gc
            .get("hlc")
            .and_then(|h| serde_json::from_value(h.clone()).ok())
            .unwrap_or_default();
        insert_rec(SyncRecord {
            key: key_group_config(),
            hlc,
            value: json!({
                "stunServers": gc.get("stunServers").and_then(|s| s.as_str()).unwrap_or("").trim(),
                "gatewayUrl": gc.get("gatewayUrl").and_then(|s| s.as_str()).unwrap_or("").trim(),
            }),
        });
    }

    let tx = conn.unchecked_transaction()?;
    let mut next_seq: u64 = 0;
    {
        let has_bucket = column_exists(&tx, "sync_records", "bucket")?;
        let mut stmt = if has_bucket {
            tx.prepare(
                "INSERT OR REPLACE INTO sync_records (key, seq, bucket, rec_hash, hlc, value) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?
        } else {
            tx.prepare(
                "INSERT OR REPLACE INTO sync_records (key, seq, hlc, value) VALUES (?1, ?2, ?3, ?4)",
            )?
        };
        let mut keys: Vec<String> = recs.keys().cloned().collect();
        keys.sort();
        for k in keys {
            if let Some(rec) = recs.remove(&k) {
                next_seq += 1;
                if has_bucket {
                    let b = bucket_for_key(&rec.key) as i64;
                    let rh = hash_sync_record(&rec);
                    stmt.execute(params![
                        rec.key,
                        next_seq as i64,
                        b,
                        rh,
                        serde_json::to_string(&rec.hlc)?,
                        serde_json::to_string(&rec.value)?,
                    ])?;
                } else {
                    stmt.execute(params![
                        rec.key,
                        next_seq as i64,
                        serde_json::to_string(&rec.hlc)?,
                        serde_json::to_string(&rec.value)?,
                    ])?;
                }
            }
        }
    }
    for (ch, has_file, hidden, dismissed) in local_book_rows {
        tx.execute(
            "INSERT OR REPLACE INTO local_books (content_hash, has_file, hidden_locally, dismissed_proposals) VALUES (?1, ?2, ?3, ?4)",
            params![ch, if has_file { 1i64 } else { 0i64 }, if hidden { 1i64 } else { 0i64 }, dismissed],
        )?;
    }
    for (pid, last_seen, relay_hint) in peer_rows {
        tx.execute(
            "INSERT OR REPLACE INTO peer_meta (peer_id, last_seen_at, relay_hint) VALUES (?1, ?2, ?3)",
            params![pid, last_seen as i64, relay_hint],
        )?;
    }
    for (cov_h, mime) in cover_mime_rows {
        tx.execute(
            "INSERT OR REPLACE INTO cover_blobs (cover_hash, mime_type) VALUES (?1, ?2)",
            params![cov_h, mime],
        )?;
    }
    tx.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('next_seq', ?1)",
        params![next_seq.to_string()],
    )?;
    tx.commit()?;
    Ok(())
}

/// v3 -> v4: Drop all legacy v2 tables and obsolete `meta` keys, then VACUUM
/// to reclaim disk space.
fn migrate_v3_to_v4(conn: &Connection) -> Result<()> {
    let mut dropped_any = false;
    let tx = conn.unchecked_transaction()?;
    for table in LEGACY_V2_TABLES {
        if table_exists(&tx, table) {
            tx.execute(&format!("DROP TABLE IF EXISTS {table}"), [])?;
            dropped_any = true;
        }
    }
    let removed_meta = tx.execute("DELETE FROM meta WHERE key = 'group_config'", [])?;
    tx.commit()?;
    if dropped_any || removed_meta > 0 {
        let _ = conn.execute("VACUUM", []);
    }
    Ok(())
}

/// v4 -> v5: Add `bucket` and `rec_hash` columns + covering index on `sync_records`
/// so Merkle bucket hashing runs via index-only scans with O(1) RAM footprint.
fn migrate_v4_to_v5(conn: &Connection) -> Result<()> {
    if !column_exists(conn, "sync_records", "bucket")? {
        conn.execute(
            "ALTER TABLE sync_records ADD COLUMN bucket INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !column_exists(conn, "sync_records", "rec_hash")? {
        conn.execute(
            "ALTER TABLE sync_records ADD COLUMN rec_hash TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }

    // Backfill bucket and rec_hash for any existing rows where rec_hash is empty
    let updates: Vec<(String, i64, String)> = {
        let mut stmt = conn.prepare(
            "SELECT key, hlc, value FROM sync_records WHERE rec_hash = ''",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (key, hlc_json, val_json) = row?;
            if let (Ok(hlc), Ok(value)) = (
                serde_json::from_str::<Hlc>(&hlc_json),
                serde_json::from_str::<Value>(&val_json),
            ) {
                let b = bucket_for_key(&key) as i64;
                let rec = SyncRecord {
                    key: key.clone(),
                    hlc,
                    value,
                };
                let rh = hash_sync_record(&rec);
                out.push((key, b, rh));
            }
        }
        out
    };

    if !updates.is_empty() {
        let tx = conn.unchecked_transaction()?;
        {
            let mut stmt = tx.prepare(
                "UPDATE sync_records SET bucket = ?1, rec_hash = ?2 WHERE key = ?3",
            )?;
            for (key, b, rh) in updates {
                stmt.execute(params![b, rh, key])?;
            }
        }
        tx.commit()?;
    }

    ensure_v5_covering_index(conn)?;
    Ok(())
}
