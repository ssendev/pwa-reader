use std::cmp::Ordering;
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const PROTOCOL_VERSION: u32 = 9;
pub const NUM_BUCKETS: usize = 64;
pub const PAIRING_PREFIX: &str = "reader-pair:v2:";

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn short_hash(s: &str) -> String {
    sha256_hex(s.as_bytes())[..16].to_string()
}

pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Deterministic canonical JSON identical to JS `canonicalJson`:
/// - Object keys sorted by UTF-8 (Unicode code-point) order
/// - Whole-number floats (e.g. `0.0`, `-0.0`, `1.0`) serialized as integers matching JS
/// - Non-finite numbers serialized as `null`
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    "null".to_string()
                } else if f == 0.0 {
                    "0".to_string()
                } else if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
                    (f as i64).to_string()
                } else {
                    serde_json::to_string(&f).unwrap_or_else(|_| "null".to_string())
                }
            } else {
                "null".to_string()
            }
        }
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string()),
        Value::Array(arr) => {
            let mut out = String::from("[");
            for (i, item) in arr.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json(item));
            }
            out.push(']');
            out
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = String::from("{");
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_string()));
                out.push(':');
                out.push_str(&canonical_json(&map[k]));
            }
            out.push('}');
            out
        }
    }
}

/// Deterministic FNV-1a 32-bit bucket assignment on UTF-8 bytes (0..NUM_BUCKETS-1).
/// Identical to JS `bucketForKey`.
pub fn bucket_for_key(key: &str) -> usize {
    let mut hash: u32 = 0x811c9dc5;
    for &b in key.as_bytes() {
        hash ^= b as u32;
        hash = hash.wrapping_mul(0x01000193);
    }
    (hash as usize) % NUM_BUCKETS
}

// -----------------------------------------------------------------------------
// HLC Clock
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Hlc {
    #[serde(default)]
    pub wall: u64,
    #[serde(default)]
    pub counter: u64,
    #[serde(default)]
    pub node: String,
}

pub fn hlc_compare(a: Option<&Hlc>, b: Option<&Hlc>) -> Ordering {
    let aw = a.map(|h| h.wall).unwrap_or(0);
    let bw = b.map(|h| h.wall).unwrap_or(0);
    if aw != bw {
        return aw.cmp(&bw);
    }
    let ac = a.map(|h| h.counter).unwrap_or(0);
    let bc = b.map(|h| h.counter).unwrap_or(0);
    if ac != bc {
        return ac.cmp(&bc);
    }
    let an = a.map(|h| h.node.as_str()).unwrap_or("");
    let bn = b.map(|h| h.node.as_str()).unwrap_or("");
    an.cmp(bn)
}

pub fn hlc_str(h: Option<&Hlc>) -> String {
    match h {
        Some(h) => format!("{}:{}:{}", h.wall, h.counter, h.node),
        None => "0:0:".to_string(),
    }
}

pub fn hlc_tick(prev: Option<&Hlc>, node_id: &str, now: u64) -> Hlc {
    let prev_wall = prev.map(|h| h.wall).unwrap_or(0);
    if now > prev_wall {
        Hlc {
            wall: now,
            counter: 0,
            node: node_id.to_string(),
        }
    } else {
        Hlc {
            wall: prev_wall,
            counter: prev.map(|h| h.counter).unwrap_or(0) + 1,
            node: node_id.to_string(),
        }
    }
}

// -----------------------------------------------------------------------------
// Unified LWW-KV Sync Record Primitive
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRecord {
    pub key: String,
    #[serde(default)]
    pub hlc: Hlc,
    #[serde(default)]
    pub value: Value,
}

/// Universal, provably convergent CRDT merge for ANY synced record.
/// Commutative, associative, and idempotent across all keys and values:
/// higher HLC wins; equal HLC breaks ties deterministically via `canonical_json`.
pub fn merge_sync_record(
    local: Option<&SyncRecord>,
    remote: &SyncRecord,
) -> (SyncRecord, bool) {
    let Some(l) = local else {
        return (remote.clone(), true);
    };
    match hlc_compare(Some(&remote.hlc), Some(&l.hlc)) {
        Ordering::Greater => (remote.clone(), true),
        Ordering::Less => (l.clone(), false),
        Ordering::Equal => {
            if canonical_json(&remote.value) > canonical_json(&l.value) {
                (remote.clone(), true)
            } else {
                (l.clone(), false)
            }
        }
    }
}

pub fn record_canonical_str(rec: &SyncRecord) -> String {
    format!(
        "{}|{}|{}",
        rec.key,
        hlc_str(Some(&rec.hlc)),
        canonical_json(&rec.value)
    )
}

pub fn hash_sync_record(rec: &SyncRecord) -> String {
    short_hash(&record_canonical_str(rec))
}

pub fn compute_local_files_hash(hashes: &[String]) -> String {
    if hashes.is_empty() {
        return String::new();
    }
    let mut unique: Vec<&str> = hashes
        .iter()
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .collect();
    if unique.is_empty() {
        return String::new();
    }
    unique.sort();
    unique.dedup();
    short_hash(&unique.join("\n"))
}

#[derive(Debug, Clone)]
pub struct SyncStateHashes {
    pub root_hash: String,
    pub bucket_hashes: Vec<String>,
    pub buckets: Vec<HashMap<String, String>>,
}

pub fn compute_sync_state_hashes<'a>(
    records: impl Iterator<Item = &'a SyncRecord>,
) -> SyncStateHashes {
    let mut bucket_entries: Vec<Vec<(String, String)>> = vec![Vec::new(); NUM_BUCKETS];
    for rec in records {
        if rec.key.is_empty() {
            continue;
        }
        let h = hash_sync_record(rec);
        let b = bucket_for_key(&rec.key);
        bucket_entries[b].push((rec.key.clone(), h));
    }

    let mut bucket_hashes = Vec::with_capacity(NUM_BUCKETS);
    let mut buckets = Vec::with_capacity(NUM_BUCKETS);
    for mut entries in bucket_entries {
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        let mut map = HashMap::with_capacity(entries.len());
        let mut lines = Vec::with_capacity(entries.len());
        for (k, h) in entries {
            lines.push(format!("{k}={h}"));
            map.insert(k, h);
        }
        let bh = if lines.is_empty() {
            String::new()
        } else {
            short_hash(&lines.join("\n"))
        };
        bucket_hashes.push(bh);
        buckets.push(map);
    }

    let root_hash = short_hash(&bucket_hashes.join("|"));
    SyncStateHashes {
        root_hash,
        bucket_hashes,
        buckets,
    }
}

// -----------------------------------------------------------------------------
// Key Schema Helpers
// -----------------------------------------------------------------------------

pub fn key_dev_member(device_id: &str) -> String {
    format!("dev:{device_id}:member")
}
pub fn key_dev_profile(device_id: &str) -> String {
    format!("dev:{device_id}:profile")
}
pub fn key_dev_relay(device_id: &str) -> String {
    format!("dev:{device_id}:relay")
}
pub fn key_book_meta(content_hash: &str) -> String {
    format!("book:{content_hash}:meta")
}
pub fn key_book_completed(content_hash: &str) -> String {
    format!("book:{content_hash}:completed")
}
pub fn key_book_cover(content_hash: &str) -> String {
    format!("book:{content_hash}:cover")
}
pub fn key_book_delete(content_hash: &str) -> String {
    format!("book:{content_hash}:delete")
}
pub fn key_book_delack(content_hash: &str, device_id: &str) -> String {
    format!("book:{content_hash}:delack:{device_id}")
}
pub fn key_position(content_hash: &str, device_id: &str) -> String {
    format!("pos:{content_hash}:{device_id}")
}
pub fn key_bookmark(content_hash: &str, cfi: &str) -> String {
    format!("bm:{content_hash}:{cfi}")
}
pub fn key_theme(id: &str) -> String {
    format!("theme:{id}")
}
pub fn key_font(id: &str) -> String {
    format!("font:{id}")
}
pub fn key_settings(device_id: &str) -> String {
    format!("settings:{device_id}")
}
pub fn key_group_config() -> String {
    "group:config".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedKey<'a> {
    Device { device_id: &'a str, field: &'a str },
    Book { content_hash: &'a str, field: &'a str },
    BookDelAck { content_hash: &'a str, device_id: &'a str },
    Position { content_hash: &'a str, device_id: &'a str },
    Bookmark { content_hash: &'a str, cfi: &'a str },
    Theme { id: &'a str },
    Font { id: &'a str },
    Settings { device_id: &'a str },
    GroupConfig,
}

pub fn parse_sync_key(key: &str) -> Option<ParsedKey<'_>> {
    if key == "group:config" {
        return Some(ParsedKey::GroupConfig);
    }
    if let Some(rest) = key.strip_prefix("dev:") {
        let (device_id, field) = rest.split_once(':')?;
        if !device_id.is_empty() && matches!(field, "member" | "profile" | "relay") {
            return Some(ParsedKey::Device { device_id, field });
        }
        return None;
    }
    if let Some(rest) = key.strip_prefix("book:") {
        let (content_hash, tail) = rest.split_once(':')?;
        if content_hash.is_empty() {
            return None;
        }
        if matches!(tail, "meta" | "completed" | "cover" | "delete") {
            return Some(ParsedKey::Book {
                content_hash,
                field: tail,
            });
        }
        if let Some(device_id) = tail.strip_prefix("delack:") {
            if !device_id.is_empty() {
                return Some(ParsedKey::BookDelAck {
                    content_hash,
                    device_id,
                });
            }
        }
        return None;
    }
    if let Some(rest) = key.strip_prefix("pos:") {
        let (content_hash, device_id) = rest.split_once(':')?;
        if !content_hash.is_empty() && !device_id.is_empty() {
            return Some(ParsedKey::Position {
                content_hash,
                device_id,
            });
        }
        return None;
    }
    if let Some(rest) = key.strip_prefix("bm:") {
        let (content_hash, cfi) = rest.split_once(':')?;
        if !content_hash.is_empty() && !cfi.is_empty() {
            return Some(ParsedKey::Bookmark { content_hash, cfi });
        }
        return None;
    }
    if let Some(id) = key.strip_prefix("theme:") {
        return (!id.is_empty()).then_some(ParsedKey::Theme { id });
    }
    if let Some(id) = key.strip_prefix("font:") {
        return (!id.is_empty()).then_some(ParsedKey::Font { id });
    }
    if let Some(device_id) = key.strip_prefix("settings:") {
        return (!device_id.is_empty()).then_some(ParsedKey::Settings { device_id });
    }
    None
}

// -----------------------------------------------------------------------------
// Pairing Wire Device & Pairing Code v2 (Protocol v9)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WirePairDevice {
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub relay_url: String,
    #[serde(default)]
    pub is_gateway: bool,
}

#[derive(Debug, Clone)]
pub struct PairingTicket {
    pub endpoint_id: String,
    pub relay_url: String,
    pub secret: String,
    pub device_name: String,
    pub device_color: String,
    pub is_gateway: bool,
    #[allow(dead_code)]
    pub gateway_url: String,
    #[allow(dead_code)]
    pub gateway_shared: bool,
}

#[derive(Serialize, Deserialize)]
struct PairingPayload {
    v: u32,
    id: String,
    #[serde(default)]
    r: String,
    s: String,
    #[serde(default)]
    n: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    c: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    g: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    cr: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    gw: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    gwl: String,
}

pub fn parse_pairing_code(raw: &str) -> Result<PairingTicket> {
    let trimmed: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    if trimmed.starts_with("reader-pair:v1:") {
        bail!("This is a v1 sync code — please update the other device to sync v{PROTOCOL_VERSION}");
    }
    let Some(b64) = trimmed.strip_prefix(PAIRING_PREFIX) else {
        bail!("Invalid sync code format (expected {PAIRING_PREFIX}...)");
    };
    let bytes = URL_SAFE_NO_PAD
        .decode(b64)
        .context("Could not base64-decode sync code")?;
    let payload: PairingPayload =
        serde_json::from_slice(&bytes).context("Could not parse sync code JSON")?;
    if payload.v != PROTOCOL_VERSION || payload.id.is_empty() || payload.s.is_empty() {
        bail!("Incomplete or unsupported sync code (expected v{PROTOCOL_VERSION})");
    }
    let (gateway_url, gateway_shared) = if !payload.gwl.is_empty() {
        (payload.gwl, false)
    } else if !payload.gw.is_empty() {
        (payload.gw, true)
    } else {
        (String::new(), false)
    };
    Ok(PairingTicket {
        endpoint_id: payload.id,
        relay_url: payload.r,
        secret: payload.s,
        device_name: if payload.n.is_empty() {
            "Peer Device".to_string()
        } else {
            payload.n
        },
        device_color: payload.c,
        is_gateway: payload.g,
        gateway_url,
        gateway_shared,
    })
}

pub fn encode_pairing_code(
    endpoint_id: &str,
    relay_url: &str,
    secret: &str,
    device_name: &str,
    is_gateway: bool,
    custom_relay: bool,
    gateway_url: &str,
    gateway_shared: bool,
) -> String {
    let gw_trimmed = gateway_url.trim();
    let (gw, gwl) = if gw_trimmed.is_empty() {
        (String::new(), String::new())
    } else if gateway_shared {
        (gw_trimmed.to_string(), String::new())
    } else {
        (String::new(), gw_trimmed.to_string())
    };
    let payload = PairingPayload {
        v: PROTOCOL_VERSION,
        id: endpoint_id.to_string(),
        r: relay_url.to_string(),
        s: secret.to_string(),
        n: device_name.to_string(),
        c: String::new(),
        g: is_gateway,
        cr: custom_relay,
        gw,
        gwl,
    };
    let json = serde_json::to_vec(&payload).expect("PairingPayload serialization");
    format!("{PAIRING_PREFIX}{}", URL_SAFE_NO_PAD.encode(json))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonical_json_normalizes_keys_and_whole_floats() {
        let v = json!({
            "z": 0.0,
            "a": 1.0,
            "m": 0.42,
            "nested": { "b": true, "a": null },
            "emoji": "😀",
            "cjk": "，"
        });
        assert_eq!(
            canonical_json(&v),
            r#"{"a":1,"cjk":"，","emoji":"😀","m":0.42,"nested":{"a":null,"b":true},"z":0}"#
        );
    }

    #[test]
    fn merge_sync_record_is_commutative_associative_idempotent() {
        let hlc = Hlc {
            wall: 1000,
            counter: 0,
            node: "devA".into(),
        };
        let a = SyncRecord {
            key: "theme:t1".into(),
            hlc: hlc.clone(),
            value: json!({ "name": "Alpha", "deleted": false }),
        };
        let b = SyncRecord {
            key: "theme:t1".into(),
            hlc: hlc.clone(),
            value: json!({ "name": "Beta", "deleted": true }),
        };
        let c = SyncRecord {
            key: "theme:t1".into(),
            hlc: Hlc {
                wall: 1000,
                counter: 1,
                node: "devB".into(),
            },
            value: json!({ "name": "Gamma", "deleted": false }),
        };

        let (ab, _) = merge_sync_record(Some(&a), &b);
        let (ba, _) = merge_sync_record(Some(&b), &a);
        assert_eq!(record_canonical_str(&ab), record_canonical_str(&ba));

        let (ab_c, _) = merge_sync_record(Some(&ab), &c);
        let (bc, _) = merge_sync_record(Some(&b), &c);
        let (a_bc, _) = merge_sync_record(Some(&a), &bc);
        assert_eq!(record_canonical_str(&ab_c), record_canonical_str(&a_bc));

        let (idem, changed) = merge_sync_record(Some(&ab_c), &ab_c);
        assert!(!changed);
        assert_eq!(record_canonical_str(&idem), record_canonical_str(&ab_c));
    }

    #[test]
    fn pairing_code_v9_roundtrip() {
        let code = encode_pairing_code(
            "abc",
            "https://relay.example",
            "sec",
            "Gateway",
            true,
            true,
            "wss://gw.example/ws",
            true,
        );
        assert!(code.starts_with(PAIRING_PREFIX));
        let parsed = parse_pairing_code(&code).unwrap();
        assert_eq!(parsed.endpoint_id, "abc");
        assert!(parsed.is_gateway);
        assert_eq!(parsed.gateway_url, "wss://gw.example/ws");
        assert!(parsed.gateway_shared);
    }

    #[test]
    fn rich_fixture_cross_language_parity_hash() {
        let records = vec![
            SyncRecord {
                key: key_dev_member("devA"),
                hlc: Hlc { wall: 1000, counter: 0, node: "devA".into() },
                value: json!({ "active": true }),
            },
            SyncRecord {
                key: key_dev_profile("devA"),
                hlc: Hlc { wall: 1000, counter: 0, node: "devA".into() },
                value: json!({ "name": "Reader A", "color": "#2e7d32", "isGateway": false }),
            },
            SyncRecord {
                key: key_dev_relay("devA"),
                hlc: Hlc { wall: 1100, counter: 0, node: "devA".into() },
                value: json!({ "relayUrl": "https://relay.example/" }),
            },
            SyncRecord {
                key: key_dev_relay("devB"),
                hlc: Hlc { wall: 1200, counter: 0, node: "devB".into() },
                value: json!({ "relayUrl": "" }),
            },
            SyncRecord {
                key: key_book_meta("bookhash1"),
                hlc: Hlc { wall: 2000, counter: 0, node: "devA".into() },
                value: json!({
                    "title": "Dune",
                    "author": "Frank Herbert",
                    "fileName": "dune.epub",
                    "fileSize": 12345,
                    "mimeType": "application/epub+zip",
                    "addedAt": 2000
                }),
            },
            SyncRecord {
                key: key_book_completed("bookhash1"),
                hlc: Hlc { wall: 2500, counter: 1, node: "devA".into() },
                value: json!({ "completed": true }),
            },
            SyncRecord {
                key: key_book_cover("bookhash1"),
                hlc: Hlc { wall: 2000, counter: 0, node: "devA".into() },
                value: json!({ "coverHash": "coverhash1" }),
            },
            SyncRecord {
                key: key_position("bookhash1", "devA"),
                hlc: Hlc { wall: 2100, counter: 0, node: "devA".into() },
                value: json!({
                    "cfi": "epubcfi(/6/4!/4/2)",
                    "fraction": 0.42,
                    "chapter": "Ch 2",
                    "locationLabel": "10 / 24",
                    "readAt": 2100
                }),
            },
            SyncRecord {
                key: key_bookmark("bookhash1", "epubcfi(/6/4!/4/2[，])"),
                hlc: Hlc { wall: 2200, counter: 0, node: "devA".into() },
                value: json!({
                    "label": "CJK",
                    "chapter": "Ch 2",
                    "fraction": 0.0,
                    "createdAt": 2200,
                    "deleted": false
                }),
            },
            SyncRecord {
                key: key_bookmark("bookhash1", "epubcfi(/6/4!/4/2[😀])"),
                hlc: Hlc { wall: 2201, counter: 0, node: "devA".into() },
                value: json!({
                    "label": "Emoji",
                    "chapter": "Ch 2",
                    "fraction": 1.0,
                    "createdAt": 2201,
                    "deleted": false
                }),
            },
            SyncRecord {
                key: key_group_config(),
                hlc: Hlc { wall: 1500, counter: 0, node: "devA".into() },
                value: json!({
                    "stunServers": "stun:stun.example:3478",
                    "gatewayUrl": "wss://gw.example/ws"
                }),
            },
        ];

        let h = compute_sync_state_hashes(records.iter());
        println!(
            "RICH_PARITY_V9 root={} b0={} b_cjk={} b_emoji={}",
            h.root_hash,
            h.bucket_hashes[0],
            bucket_for_key("bm:bookhash1:epubcfi(/6/4!/4/2[，])"),
            bucket_for_key("bm:bookhash1:epubcfi(/6/4!/4/2[😀])")
        );
    }
}
