use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const PROTOCOL_VERSION: u32 = 17;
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

pub fn hlc_is_zero(h: &Hlc) -> bool {
    h.wall == 0 && h.counter == 0 && h.node.is_empty()
}

pub fn hlc_max(a: Option<&Hlc>, b: Option<&Hlc>) -> Hlc {
    match (a, b) {
        (Some(x), Some(y)) => {
            if hlc_compare(Some(x), Some(y)) != Ordering::Less {
                x.clone()
            } else {
                y.clone()
            }
        }
        (Some(x), None) => x.clone(),
        (None, Some(y)) => y.clone(),
        (None, None) => Hlc::default(),
    }
}

pub fn hlc_min(a: &Hlc, b: &Hlc) -> Hlc {
    if hlc_compare(Some(a), Some(b)) != Ordering::Greater {
        a.clone()
    } else {
        b.clone()
    }
}

pub fn hlc_tick_monotonic(
    last_local: Option<&Hlc>,
    key_hlc: Option<&Hlc>,
    node_id: &str,
    now: u64,
) -> Hlc {
    let base = hlc_max(last_local, key_hlc);
    let base_opt = (!hlc_is_zero(&base)).then_some(&base);
    hlc_tick(base_opt, node_id, now)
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
// Out-of-Band Causal Stability GC & Generation Rollover (Protocol v10)
// -----------------------------------------------------------------------------

pub type HlcMap = HashMap<String, Hlc>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GcState {
    #[serde(default)]
    pub group_id: String,
    #[serde(rename = "gen", default = "default_gen")]
    pub generation: u64,
    #[serde(default)]
    pub gen_id: String,
    #[serde(default)]
    pub seen_matrix: HashMap<String, HlcMap>,
    #[serde(default)]
    pub gc_floor: HlcMap,
}

fn default_gen() -> u64 {
    1
}

impl Default for GcState {
    fn default() -> Self {
        Self {
            group_id: String::new(),
            generation: 1,
            gen_id: String::new(),
            seen_matrix: HashMap::new(),
            gc_floor: HashMap::new(),
        }
    }
}

pub fn derive_initial_group_id(active_device_ids: &[String]) -> String {
    let mut sorted: Vec<&str> = active_device_ids
        .iter()
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .collect();
    sorted.sort();
    sorted.dedup();
    let Some(first) = sorted.first() else {
        return String::new();
    };
    short_hash(&format!("group-v10:{first}"))
}

pub fn gen_compare(a_gen: u64, a_gen_id: &str, b_gen: u64, b_gen_id: &str) -> Ordering {
    a_gen.cmp(&b_gen).then_with(|| a_gen_id.cmp(b_gen_id))
}

pub fn normalize_gc_state(raw: &GcState) -> GcState {
    let mut seen_matrix: HashMap<String, HlcMap> = HashMap::new();
    for (dev_id, vec) in &raw.seen_matrix {
        if dev_id.is_empty() {
            continue;
        }
        let mut clean_vec = HlcMap::new();
        for (origin, hlc) in vec {
            if !origin.is_empty() && !hlc_is_zero(hlc) {
                clean_vec.insert(
                    origin.clone(),
                    Hlc {
                        wall: hlc.wall,
                        counter: hlc.counter,
                        node: origin.clone(),
                    },
                );
            }
        }
        if !clean_vec.is_empty() {
            seen_matrix.insert(dev_id.clone(), clean_vec);
        }
    }
    let mut gc_floor = HlcMap::new();
    for (origin, hlc) in &raw.gc_floor {
        if !origin.is_empty() && !hlc_is_zero(hlc) {
            gc_floor.insert(
                origin.clone(),
                Hlc {
                    wall: hlc.wall,
                    counter: hlc.counter,
                    node: origin.clone(),
                },
            );
        }
    }
    GcState {
        group_id: raw.group_id.trim().to_string(),
        generation: raw.generation.max(1),
        gen_id: raw.gen_id.clone(),
        seen_matrix,
        gc_floor,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompactHlc {
    Absent,
    Delta(u64),
    DeltaCounter(u64, u64),
}

impl CompactHlc {
    fn from_hlc(h: &Hlc, base_wall: u64) -> Self {
        let delta = h.wall.saturating_sub(base_wall);
        if h.counter == 0 {
            Self::Delta(delta)
        } else {
            Self::DeltaCounter(delta, h.counter)
        }
    }

    fn to_hlc(&self, origin: &str, base_wall: u64) -> Option<Hlc> {
        if origin.is_empty() {
            return None;
        }
        match *self {
            Self::Absent => None,
            Self::Delta(delta) => Some(Hlc {
                wall: base_wall.saturating_add(delta),
                counter: 0,
                node: origin.to_string(),
            }),
            Self::DeltaCounter(delta, counter) => Some(Hlc {
                wall: base_wall.saturating_add(delta),
                counter,
                node: origin.to_string(),
            }),
        }
    }

    fn key_fragment(&self) -> String {
        match *self {
            Self::Absent => "null".to_string(),
            Self::Delta(d) => d.to_string(),
            Self::DeltaCounter(d, c) => format!("{d},{c}"),
        }
    }
}

impl Serialize for CompactHlc {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        match *self {
            Self::Absent => serializer.serialize_none(),
            Self::Delta(d) => serializer.serialize_u64(d),
            Self::DeltaCounter(d, c) => (d, c).serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for CompactHlc {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        let val = Value::deserialize(deserializer)?;
        match val {
            Value::Null => Ok(Self::Absent),
            Value::Number(n) => {
                if let Some(d) = n.as_u64() {
                    Ok(Self::Delta(d))
                } else {
                    Ok(Self::Absent)
                }
            }
            Value::Array(arr) if arr.len() >= 2 => {
                let d = arr[0].as_u64().unwrap_or(0);
                let c = arr[1].as_u64().unwrap_or(0);
                Ok(Self::DeltaCounter(d, c))
            }
            _ => Ok(Self::Absent),
        }
    }
}

fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WireSeenGroup {
    pub d: Vec<usize>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub m: BTreeMap<usize, CompactHlc>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub a: BTreeMap<usize, CompactHlc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireGcState {
    #[serde(default)]
    pub group_id: String,
    #[serde(rename = "gen", default = "default_gen")]
    pub generation: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub gen_id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub nodes: Vec<String>,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub base: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub floor: Vec<CompactHlc>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub seen: Vec<WireSeenGroup>,
}

/// Losslessly encode a `GcState` into the compact v12 wire/storage format
/// (byte-for-byte compatible with JS `encodeGcState`).
pub fn encode_gc_state(raw: &GcState) -> WireGcState {
    let state = normalize_gc_state(raw);
    let mut node_set: BTreeSet<String> = BTreeSet::new();
    let mut min_wall: Option<u64> = None;

    for (origin, h) in &state.gc_floor {
        node_set.insert(origin.clone());
        if !hlc_is_zero(h) {
            min_wall = Some(min_wall.map_or(h.wall, |m| m.min(h.wall)));
        }
    }
    for (dev_id, row) in &state.seen_matrix {
        node_set.insert(dev_id.clone());
        for (origin, h) in row {
            node_set.insert(origin.clone());
            if !hlc_is_zero(h) {
                min_wall = Some(min_wall.map_or(h.wall, |m| m.min(h.wall)));
            }
        }
    }
    let base_wall = min_wall.unwrap_or(0);
    let nodes: Vec<String> = node_set.into_iter().collect();

    let mut floor: Vec<CompactHlc> = Vec::with_capacity(nodes.len());
    let mut last_floor_idx: Option<usize> = None;
    for (i, origin) in nodes.iter().enumerate() {
        if let Some(h) = state.gc_floor.get(origin) {
            if !hlc_is_zero(h) {
                floor.push(CompactHlc::from_hlc(h, base_wall));
                last_floor_idx = Some(i);
                continue;
            }
        }
        floor.push(CompactHlc::Absent);
    }
    floor.truncate(last_floor_idx.map(|i| i + 1).unwrap_or(0));

    let mut groups: Vec<WireSeenGroup> = Vec::new();
    let mut group_idx_by_key: HashMap<String, usize> = HashMap::new();

    for (dev_idx, dev_id) in nodes.iter().enumerate() {
        let Some(row) = state.seen_matrix.get(dev_id) else {
            continue;
        };

        let mut diff_entries: Vec<(usize, CompactHlc)> = Vec::new();
        let mut abs_entries: Vec<(usize, CompactHlc)> = Vec::new();

        for (origin_idx, origin) in nodes.iter().enumerate() {
            let f_hlc = state.gc_floor.get(origin);
            let s_hlc = row.get(origin);
            if let Some(s) = s_hlc {
                if !hlc_is_zero(s) {
                    abs_entries.push((origin_idx, CompactHlc::from_hlc(s, base_wall)));
                }
            }
            if s_hlc != f_hlc {
                let encoded = s_hlc
                    .filter(|s| !hlc_is_zero(s))
                    .map(|s| CompactHlc::from_hlc(s, base_wall))
                    .unwrap_or(CompactHlc::Absent);
                diff_entries.push((origin_idx, encoded));
            }
        }
        if abs_entries.is_empty() {
            continue;
        }

        let (mode, entries): (&str, Vec<(usize, CompactHlc)>) = if diff_entries.is_empty() {
            ("floor", Vec::new())
        } else if abs_entries.len() < diff_entries.len() {
            ("abs", abs_entries)
        } else {
            ("diff", diff_entries)
        };

        let key = format!(
            "{mode}:{}",
            entries
                .iter()
                .map(|(i, v)| format!("{i}={}", v.key_fragment()))
                .collect::<Vec<_>>()
                .join(";")
        );

        if let Some(&gidx) = group_idx_by_key.get(&key) {
            groups[gidx].d.push(dev_idx);
        } else {
            let mut m = BTreeMap::new();
            let mut a = BTreeMap::new();
            if mode == "diff" {
                for (i, v) in entries {
                    m.insert(i, v);
                }
            } else if mode == "abs" {
                for (i, v) in entries {
                    a.insert(i, v);
                }
            }
            let gidx = groups.len();
            groups.push(WireSeenGroup {
                d: vec![dev_idx],
                m,
                a,
            });
            group_idx_by_key.insert(key, gidx);
        }
    }

    WireGcState {
        group_id: state.group_id,
        generation: state.generation,
        gen_id: state.gen_id,
        nodes,
        base: base_wall,
        floor,
        seen: groups,
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireGcData {
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub base: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub floor: Vec<CompactHlc>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub seen: Vec<WireSeenGroup>,
}

impl WireGcData {
    pub fn is_empty(&self) -> bool {
        self.base == 0 && self.floor.is_empty() && self.seen.is_empty()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WireGcMeta {
    group_id: String,
    #[serde(rename = "gen")]
    generation: u64,
    #[serde(skip_serializing_if = "String::is_empty")]
    gen_id: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    nodes: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    frozen: BTreeMap<String, CompactHlc>,
}

/// Partition a normalized `GcState` into:
/// - `frozen_floor`: origins in `gc_floor` with no row in `seen_matrix` (retired/historical
///   origins) where every row in `seen_matrix` already equals `gc_floor[origin]`.
/// - `dyn_nodes`: sorted remaining node/origin IDs whose timestamps travel inline in `gc`.
fn split_frozen_gc_origins(state: &GcState) -> (BTreeMap<String, Hlc>, Vec<String>) {
    let mut frozen_floor: BTreeMap<String, Hlc> = BTreeMap::new();
    if !state.seen_matrix.is_empty() {
        for (origin, f_hlc) in &state.gc_floor {
            if origin.is_empty() || hlc_is_zero(f_hlc) {
                continue;
            }
            if state.seen_matrix.contains_key(origin) {
                continue;
            }
            let all_match = state
                .seen_matrix
                .values()
                .all(|row| row.get(origin) == Some(f_hlc));
            if all_match {
                frozen_floor.insert(origin.clone(), f_hlc.clone());
            }
        }
    }

    let mut dyn_set: BTreeSet<String> = BTreeSet::new();
    for origin in state.gc_floor.keys() {
        if !frozen_floor.contains_key(origin) {
            dyn_set.insert(origin.clone());
        }
    }
    for (dev_id, row) in &state.seen_matrix {
        dyn_set.insert(dev_id.clone());
        for origin in row.keys() {
            if !frozen_floor.contains_key(origin) {
                dyn_set.insert(origin.clone());
            }
        }
    }
    (frozen_floor, dyn_set.into_iter().collect())
}

fn encode_matrix_for_nodes(
    state: &GcState,
    nodes: &[String],
    frozen_count: usize,
) -> (u64, Vec<CompactHlc>, Vec<WireSeenGroup>) {
    let mut min_wall: Option<u64> = None;
    for origin in nodes {
        if let Some(h) = state.gc_floor.get(origin) {
            if !hlc_is_zero(h) {
                min_wall = Some(min_wall.map_or(h.wall, |m| m.min(h.wall)));
            }
        }
    }
    for dev_id in nodes {
        if let Some(row) = state.seen_matrix.get(dev_id) {
            for origin in nodes {
                if let Some(h) = row.get(origin) {
                    if !hlc_is_zero(h) {
                        min_wall = Some(min_wall.map_or(h.wall, |m| m.min(h.wall)));
                    }
                }
            }
        }
    }
    let base_wall = min_wall.unwrap_or(0);

    let mut floor: Vec<CompactHlc> = Vec::with_capacity(nodes.len());
    let mut last_floor_idx: Option<usize> = None;
    for (i, origin) in nodes.iter().enumerate() {
        if let Some(h) = state.gc_floor.get(origin) {
            if !hlc_is_zero(h) {
                floor.push(CompactHlc::from_hlc(h, base_wall));
                last_floor_idx = Some(i);
                continue;
            }
        }
        floor.push(CompactHlc::Absent);
    }
    floor.truncate(last_floor_idx.map(|i| i + 1).unwrap_or(0));

    let mut groups: Vec<WireSeenGroup> = Vec::new();
    let mut group_idx_by_key: HashMap<String, usize> = HashMap::new();

    for (dev_idx, dev_id) in nodes.iter().enumerate() {
        let Some(row) = state.seen_matrix.get(dev_id) else {
            continue;
        };

        let mut diff_entries: Vec<(usize, CompactHlc)> = Vec::new();
        let mut abs_entries: Vec<(usize, CompactHlc)> = Vec::new();

        for (origin_idx, origin) in nodes.iter().enumerate() {
            let f_hlc = state.gc_floor.get(origin);
            let s_hlc = row.get(origin);
            if let Some(s) = s_hlc {
                if !hlc_is_zero(s) {
                    abs_entries.push((origin_idx, CompactHlc::from_hlc(s, base_wall)));
                }
            }
            if s_hlc != f_hlc {
                let encoded = s_hlc
                    .filter(|s| !hlc_is_zero(s))
                    .map(|s| CompactHlc::from_hlc(s, base_wall))
                    .unwrap_or(CompactHlc::Absent);
                diff_entries.push((origin_idx, encoded));
            }
        }
        if abs_entries.is_empty() && frozen_count == 0 {
            continue;
        }

        let (mode, entries): (&str, Vec<(usize, CompactHlc)>) = if diff_entries.is_empty() {
            ("floor", Vec::new())
        } else if abs_entries.len() < diff_entries.len() {
            ("abs", abs_entries)
        } else {
            ("diff", diff_entries)
        };

        let key = format!(
            "{mode}:{}",
            entries
                .iter()
                .map(|(i, v)| format!("{i}={}", v.key_fragment()))
                .collect::<Vec<_>>()
                .join(";")
        );

        if let Some(&gidx) = group_idx_by_key.get(&key) {
            groups[gidx].d.push(dev_idx);
        } else {
            let mut m = BTreeMap::new();
            let mut a = BTreeMap::new();
            if mode == "diff" {
                for (i, v) in entries {
                    m.insert(i, v);
                }
            } else if mode == "abs" {
                for (i, v) in entries {
                    a.insert(i, v);
                }
            }
            let gidx = groups.len();
            groups.push(WireSeenGroup {
                d: vec![dev_idx],
                m,
                a,
            });
            group_idx_by_key.insert(key, gidx);
        }
    }

    (base_wall, floor, groups)
}

/// Extract only the dynamic timestamp/matrix fields (`base`, `floor`, `seen`)
/// for non-frozen origins for inline transmission in `SYNC_HELLO` / `SYNC_HELLO_ACK`.
pub fn encode_gc_data(raw: &GcState) -> WireGcData {
    let state = normalize_gc_state(raw);
    let (frozen_floor, dyn_nodes) = split_frozen_gc_origins(&state);
    let (base, floor, seen) = encode_matrix_for_nodes(&state, &dyn_nodes, frozen_floor.len());
    WireGcData { base, floor, seen }
}

/// Reconstruct a peer's full `GcState` from its inline `gc` (`{ base, floor, seen }`)
/// using our local `{ groupId, gen, genId, dynNodes, frozenFloor }` once `gc.id` matches.
pub fn decode_gc_data_with_meta(gc_data_val: Option<&Value>, local_gc: &GcState) -> GcState {
    let local = normalize_gc_state(local_gc);
    let (frozen_floor, dyn_nodes) = split_frozen_gc_origins(&local);
    let data: WireGcData = gc_data_val
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let combined = WireGcState {
        group_id: local.group_id.clone(),
        generation: local.generation,
        gen_id: local.gen_id.clone(),
        nodes: dyn_nodes.clone(),
        base: data.base,
        floor: data.floor,
        seen: data.seen.clone(),
    };
    let val = serde_json::to_value(&combined).unwrap_or(Value::Null);
    let mut decoded_dyn = decode_gc_state_value(&val).unwrap_or_default();

    if frozen_floor.is_empty() {
        return decoded_dyn;
    }

    for (origin, hlc) in &frozen_floor {
        decoded_dyn
            .gc_floor
            .entry(origin.clone())
            .or_insert_with(|| hlc.clone());
    }
    let mut seen_matrix: HashMap<String, HlcMap> = HashMap::new();
    for grp in &data.seen {
        for &dev_idx in &grp.d {
            let Some(dev_id) = dyn_nodes.get(dev_idx).filter(|s| !s.is_empty()) else {
                continue;
            };
            let mut row: HlcMap = frozen_floor
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            if let Some(dyn_row) = decoded_dyn.seen_matrix.get(dev_id) {
                for (k, v) in dyn_row {
                    row.insert(k.clone(), v.clone());
                }
            }
            seen_matrix.insert(dev_id.clone(), row);
        }
    }
    decoded_dyn.seen_matrix = seen_matrix;
    decoded_dyn
}

/// Deterministic 16-char hash of the static GC header
/// (`{ groupId, gen, genId, nodes: dynNodes, frozen: frozenFloor }`),
/// identical to JS `computeGcStateHash`.
pub fn compute_gc_state_hash(raw: &GcState) -> String {
    let state = normalize_gc_state(raw);
    let (frozen_floor, dyn_nodes) = split_frozen_gc_origins(&state);
    let frozen: BTreeMap<String, CompactHlc> = frozen_floor
        .iter()
        .map(|(k, v)| (k.clone(), CompactHlc::from_hlc(v, 0)))
        .collect();
    let meta = WireGcMeta {
        group_id: state.group_id,
        generation: state.generation,
        gen_id: state.gen_id,
        nodes: dyn_nodes,
        frozen,
    };
    let val = serde_json::to_value(&meta).unwrap_or(Value::Null);
    short_hash(&canonical_json(&val))
}

/// Decode either compact v12 `WireGcState` (`nodes`/`base`/`floor`/`seen`) or legacy v10
/// `GcState` (`seenMatrix`/`gcFloor`) from JSON `Value`.
pub fn decode_gc_state_value(val: &Value) -> Option<GcState> {
    let obj = val.as_object()?;
    let is_compact = obj.get("nodes").is_some_and(Value::is_array)
        || obj.get("floor").is_some_and(Value::is_array)
        || obj.get("seen").is_some_and(Value::is_array)
        || obj.get("base").is_some_and(Value::is_number);

    if !is_compact {
        let parsed: GcState = serde_json::from_value(val.clone()).ok()?;
        return Some(normalize_gc_state(&parsed));
    }

    let wire: WireGcState = serde_json::from_value(val.clone()).ok()?;
    let base_wall = wire.base;
    let mut gc_floor = HlcMap::new();
    for (i, compact) in wire.floor.iter().enumerate() {
        let Some(origin) = wire.nodes.get(i).filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some(hlc) = compact.to_hlc(origin, base_wall) {
            if !hlc_is_zero(&hlc) {
                gc_floor.insert(origin.clone(), hlc);
            }
        }
    }

    let mut seen_matrix: HashMap<String, HlcMap> = HashMap::new();
    for grp in &wire.seen {
        if grp.d.is_empty() {
            continue;
        }
        let mut row = if !grp.a.is_empty() {
            let mut r = HlcMap::new();
            for (&idx, compact) in &grp.a {
                let Some(origin) = wire.nodes.get(idx).filter(|s| !s.is_empty()) else {
                    continue;
                };
                if let Some(hlc) = compact.to_hlc(origin, base_wall) {
                    if !hlc_is_zero(&hlc) {
                        r.insert(origin.clone(), hlc);
                    }
                }
            }
            r
        } else {
            let mut r = gc_floor.clone();
            for (&idx, compact) in &grp.m {
                let Some(origin) = wire.nodes.get(idx).filter(|s| !s.is_empty()) else {
                    continue;
                };
                if let Some(hlc) = compact.to_hlc(origin, base_wall) {
                    if !hlc_is_zero(&hlc) {
                        r.insert(origin.clone(), hlc);
                    } else {
                        r.remove(origin);
                    }
                } else {
                    r.remove(origin);
                }
            }
            r
        };

        if row.is_empty() {
            continue;
        }
        row.retain(|k, v| !k.is_empty() && !hlc_is_zero(v));
        if row.is_empty() {
            continue;
        }
        for &dev_idx in &grp.d {
            let Some(dev_id) = wire.nodes.get(dev_idx).filter(|s| !s.is_empty()) else {
                continue;
            };
            seen_matrix.insert(dev_id.clone(), row.clone());
        }
    }

    Some(GcState {
        group_id: wire.group_id.trim().to_string(),
        generation: wire.generation.max(1),
        gen_id: wire.gen_id,
        seen_matrix,
        gc_floor,
    })
}

/// Remove `seen_matrix` rows belonging to explicitly retired devices (`active == false`).
pub fn prune_retired_seen_rows(
    state: &mut GcState,
    retired_device_ids: &[String],
    self_device_id: &str,
) -> bool {
    let mut changed = false;
    for dev_id in retired_device_ids {
        if dev_id.is_empty() || dev_id == self_device_id {
            continue;
        }
        if state.seen_matrix.remove(dev_id).is_some() {
            changed = true;
        }
    }
    changed
}

pub fn merge_gc_state_same_gen(
    local: &mut GcState,
    remote: &GcState,
    self_device_id: &str,
) -> bool {
    if local.group_id.is_empty()
        || local.group_id != remote.group_id
        || gen_compare(local.generation, &local.gen_id, remote.generation, &remote.gen_id) != Ordering::Equal
    {
        return false;
    }
    let mut changed = false;
    for (origin, r_hlc) in &remote.gc_floor {
        if origin.is_empty() || hlc_is_zero(r_hlc) {
            continue;
        }
        let update = match local.gc_floor.get(origin) {
            None => true,
            Some(prev) => hlc_compare(Some(r_hlc), Some(prev)) == Ordering::Greater,
        };
        if update {
            local.gc_floor.insert(origin.clone(), r_hlc.clone());
            changed = true;
        }
    }
    for (dev_id, r_vec) in &remote.seen_matrix {
        if dev_id.is_empty() || dev_id == self_device_id {
            continue;
        }
        let row = local.seen_matrix.entry(dev_id.clone()).or_default();
        for (origin, r_hlc) in r_vec {
            if origin.is_empty() || hlc_is_zero(r_hlc) {
                continue;
            }
            let update = match row.get(origin) {
                None => true,
                Some(prev) => hlc_compare(Some(r_hlc), Some(prev)) == Ordering::Greater,
            };
            if update {
                row.insert(origin.clone(), r_hlc.clone());
                changed = true;
            }
        }
    }
    changed
}

pub fn record_self_local_write(state: &mut GcState, self_device_id: &str, hlc: &Hlc) -> bool {
    if self_device_id.is_empty() || hlc.node.is_empty() || hlc_is_zero(hlc) {
        return false;
    }
    let row = state
        .seen_matrix
        .entry(self_device_id.to_string())
        .or_default();
    let update = match row.get(&hlc.node) {
        None => true,
        Some(prev) => hlc_compare(Some(hlc), Some(prev)) == Ordering::Greater,
    };
    if update {
        row.insert(hlc.node.clone(), hlc.clone());
    }
    update
}

pub fn advance_self_seen_from_peer(
    state: &mut GcState,
    self_device_id: &str,
    peer_id: &str,
    remote: &GcState,
) -> bool {
    if self_device_id.is_empty()
        || peer_id.is_empty()
        || state.group_id.is_empty()
        || state.group_id != remote.group_id
        || gen_compare(state.generation, &state.gen_id, remote.generation, &remote.gen_id) != Ordering::Equal
    {
        return false;
    }
    let Some(peer_row) = remote.seen_matrix.get(peer_id) else {
        return false;
    };
    let self_row = state
        .seen_matrix
        .entry(self_device_id.to_string())
        .or_default();
    let mut changed = false;
    for (origin, r_hlc) in peer_row {
        if origin.is_empty() || hlc_is_zero(r_hlc) {
            continue;
        }
        let update = match self_row.get(origin) {
            None => true,
            Some(prev) => hlc_compare(Some(r_hlc), Some(prev)) == Ordering::Greater,
        };
        if update {
            self_row.insert(origin.clone(), r_hlc.clone());
            changed = true;
        }
    }
    changed
}

pub fn compute_stable_vector(state: &GcState, active_device_ids: &[String]) -> HlcMap {
    let mut active: Vec<&str> = active_device_ids
        .iter()
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .collect();
    active.sort();
    active.dedup();
    let Some(first_dev) = active.first() else {
        return HlcMap::new();
    };
    let Some(first_row) = state.seen_matrix.get(*first_dev) else {
        return HlcMap::new();
    };

    let mut stable = HlcMap::new();
    for (origin, first_hlc) in first_row {
        if hlc_is_zero(first_hlc) {
            continue;
        }
        let mut min_hlc = first_hlc.clone();
        let mut all_have = true;
        for dev in &active[1..] {
            let Some(h) = state.seen_matrix.get(*dev).and_then(|r| r.get(origin)) else {
                all_have = false;
                break;
            };
            if hlc_is_zero(h) {
                all_have = false;
                break;
            }
            if hlc_compare(Some(h), Some(&min_hlc)) == Ordering::Less {
                min_hlc = h.clone();
            }
        }
        if all_have {
            stable.insert(origin.clone(), min_hlc);
        }
    }
    stable
}

pub fn advance_gc_floor(state: &mut GcState, active_device_ids: &[String]) -> (HlcMap, bool) {
    let stable = compute_stable_vector(state, active_device_ids);
    let mut changed = false;
    for (origin, s_hlc) in &stable {
        let update = match state.gc_floor.get(origin) {
            None => true,
            Some(prev) => hlc_compare(Some(s_hlc), Some(prev)) == Ordering::Greater,
        };
        if update {
            state.gc_floor.insert(origin.clone(), s_hlc.clone());
            changed = true;
        }
    }
    (stable, changed)
}

pub fn compute_compacted_floor(state: &GcState, device_id: &str) -> HlcMap {
    let Some(seen_row) = state.seen_matrix.get(device_id) else {
        return HlcMap::new();
    };
    let mut out = HlcMap::new();
    for (origin, floor_hlc) in &state.gc_floor {
        if let Some(seen_hlc) = seen_row.get(origin) {
            if !hlc_is_zero(seen_hlc) && !hlc_is_zero(floor_hlc) {
                out.insert(origin.clone(), hlc_min(floor_hlc, seen_hlc));
            }
        }
    }
    out
}

pub fn is_hlc_at_or_below_floor(hlc: &Hlc, floor_map: &HlcMap) -> bool {
    if hlc.node.is_empty() {
        return false;
    }
    let Some(floor) = floor_map.get(&hlc.node) else {
        return false;
    };
    if hlc_is_zero(floor) {
        return false;
    }
    hlc_compare(Some(hlc), Some(floor)) != Ordering::Greater
}

pub fn is_purgeable_tombstone(rec: &SyncRecord) -> bool {
    match parse_sync_key(&rec.key) {
        Some(
            ParsedKey::Bookmark { .. }
            | ParsedKey::Position { .. }
            | ParsedKey::Theme { .. }
            | ParsedKey::Font { .. },
        ) => {
            rec.value
                .get("deleted")
                .and_then(|b| b.as_bool())
                .unwrap_or(false)
        }
        Some(ParsedKey::Book {
            field: "delete", ..
        }) => rec
            .value
            .get("purged")
            .and_then(|b| b.as_bool())
            .unwrap_or(false),
        _ => false,
    }
}

pub fn book_content_hash_from_key(key: &str) -> Option<&str> {
    match parse_sync_key(key)? {
        ParsedKey::Book { content_hash, .. }
        | ParsedKey::BookDelAck { content_hash, .. }
        | ParsedKey::Position { content_hash, .. }
        | ParsedKey::Bookmark { content_hash, .. } => Some(content_hash),
        _ => None,
    }
}

pub fn is_book_auxiliary_key(key: &str, content_hash: &str) -> bool {
    match parse_sync_key(key) {
        Some(ParsedKey::Book {
            content_hash: ch,
            field,
        }) => ch == content_hash && field != "delete",
        Some(
            ParsedKey::BookDelAck {
                content_hash: ch, ..
            }
            | ParsedKey::Position {
                content_hash: ch, ..
            }
            | ParsedKey::Bookmark {
                content_hash: ch, ..
            },
        ) => ch == content_hash,
        _ => false,
    }
}

pub fn is_blocked_by_purged_book(rec: &SyncRecord, purged_delete_rec: &SyncRecord) -> bool {
    if !purged_delete_rec
        .value
        .get("purged")
        .and_then(|b| b.as_bool())
        .unwrap_or(false)
    {
        return false;
    }
    let Some(ParsedKey::Book {
        content_hash,
        field: "delete",
    }) = parse_sync_key(&purged_delete_rec.key)
    else {
        return false;
    };
    if !is_book_auxiliary_key(&rec.key, content_hash) {
        return false;
    }
    hlc_compare(Some(&rec.hlc), Some(&purged_delete_rec.hlc)) != Ordering::Greater
}

pub fn find_books_ready_for_purge_step1<'a>(
    records: impl Iterator<Item = &'a SyncRecord>,
    active_device_ids: &[String],
    stable_vector: &HlcMap,
) -> Vec<(String, &'a SyncRecord)> {
    let mut active: Vec<&str> = active_device_ids
        .iter()
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .collect();
    active.sort();
    active.dedup();
    if active.is_empty() {
        return Vec::new();
    }

    let by_key: HashMap<&str, &'a SyncRecord> =
        records.map(|r| (r.key.as_str(), r)).collect();

    let mut ready = Vec::new();
    for rec in by_key.values() {
        let Some(ParsedKey::Book {
            content_hash,
            field: "delete",
        }) = parse_sync_key(&rec.key)
        else {
            continue;
        };
        if rec
            .value
            .get("purged")
            .and_then(|b| b.as_bool())
            .unwrap_or(false)
        {
            continue;
        }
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
        if proposed_at == 0 || proposed_at <= cancelled_at {
            continue;
        }
        if !is_hlc_at_or_below_floor(&rec.hlc, stable_vector) {
            continue;
        }

        let proposed_by = rec
            .value
            .get("proposedBy")
            .and_then(|s| s.as_str())
            .unwrap_or("");
        let pkey = format!("{proposed_by}:{proposed_at}");
        let mut all_acked_stable = true;
        for dev_id in &active {
            let ack_key = key_book_delack(content_hash, dev_id);
            let ack_ok = by_key.get(ack_key.as_str()).is_some_and(|ack_rec| {
                ack_rec
                    .value
                    .get("acked")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
                    && ack_rec.value.get("proposalKey").and_then(|s| s.as_str()) == Some(&pkey)
                    && is_hlc_at_or_below_floor(&ack_rec.hlc, stable_vector)
            });
            if !ack_ok && *dev_id != proposed_by {
                all_acked_stable = false;
                break;
            }
        }
        if all_acked_stable {
            ready.push((content_hash.to_string(), *rec));
        }
    }
    ready
}

pub fn compute_compaction_deletes<'a>(
    records: impl Iterator<Item = &'a SyncRecord>,
    gc_floor: &HlcMap,
) -> Vec<String> {
    let all: Vec<&'a SyncRecord> = records.collect();
    let mut purged_books: HashMap<&str, &'a SyncRecord> = HashMap::new();
    for r in &all {
        if let Some(ParsedKey::Book {
            content_hash,
            field: "delete",
        }) = parse_sync_key(&r.key)
        {
            if r.value
                .get("purged")
                .and_then(|b| b.as_bool())
                .unwrap_or(false)
            {
                purged_books.insert(content_hash, *r);
            }
        }
    }

    let mut to_delete = Vec::new();
    for r in all {
        if let Some(ch) = book_content_hash_from_key(&r.key) {
            if let Some(del_rec) = purged_books.get(ch) {
                if is_book_auxiliary_key(&r.key, ch)
                    && hlc_compare(Some(&r.hlc), Some(&del_rec.hlc)) != Ordering::Greater
                {
                    to_delete.push(r.key.clone());
                    continue;
                }
            }
        }
        if is_purgeable_tombstone(r) && is_hlc_at_or_below_floor(&r.hlc, gc_floor) {
            to_delete.push(r.key.clone());
        }
    }
    to_delete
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
    fn pairing_code_v10_roundtrip() {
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
        let gid = derive_initial_group_id(&["devB".to_string(), "devA".to_string()]);
        println!(
            "RICH_PARITY_V10 root={} b0={} b_cjk={} b_emoji={} gid={}",
            h.root_hash,
            h.bucket_hashes[0],
            bucket_for_key("bm:bookhash1:epubcfi(/6/4!/4/2[，])"),
            bucket_for_key("bm:bookhash1:epubcfi(/6/4!/4/2[😀])"),
            gid
        );
    }

    #[test]
    fn compact_gc_state_roundtrip_legacy_and_parity() {
        let mut gc_floor = HlcMap::new();
        gc_floor.insert("devA".into(), Hlc { wall: 1000, counter: 0, node: "devA".into() });
        gc_floor.insert("devB".into(), Hlc { wall: 2000, counter: 2, node: "devB".into() });
        gc_floor.insert("devC".into(), Hlc { wall: 3000, counter: 0, node: "devC".into() });
        gc_floor.insert("local".into(), Hlc { wall: 500, counter: 0, node: "local".into() });

        let mut seen_matrix: HashMap<String, HlcMap> = HashMap::new();
        // devC matches gcFloor exactly
        seen_matrix.insert("devC".into(), gc_floor.clone());
        // devA and devB share the same newer vector (grouped together as floor-diff)
        let mut ab_row = gc_floor.clone();
        ab_row.insert("devA".into(), Hlc { wall: 1500, counter: 1, node: "devA".into() });
        ab_row.insert("devB".into(), Hlc { wall: 2500, counter: 0, node: "devB".into() });
        seen_matrix.insert("devA".into(), ab_row.clone());
        seen_matrix.insert("devB".into(), ab_row);
        // devD is missing "local" from floor (explicit 0 in diff)
        let mut d_row = gc_floor.clone();
        d_row.remove("local");
        seen_matrix.insert("devD".into(), d_row);
        // devE is brand-new with only 1 entry (triggers absolute `a` mode)
        let mut e_row = HlcMap::new();
        e_row.insert("devE".into(), Hlc { wall: 9000, counter: 0, node: "devE".into() });
        seen_matrix.insert("devE".into(), e_row);

        let state = GcState {
            group_id: "grp-compact-1".into(),
            generation: 2,
            gen_id: "devA:999".into(),
            seen_matrix,
            gc_floor,
        };

        let encoded = encode_gc_state(&state);
        assert_eq!(encoded.base, 500);
        let encoded_val = serde_json::to_value(&encoded).unwrap();
        let decoded = decode_gc_state_value(&encoded_val).unwrap();
        assert_eq!(decoded, state);

        // Legacy v10 verbose JSON must still decode identically
        let legacy_val = serde_json::to_value(&state).unwrap();
        let decoded_legacy = decode_gc_state_value(&legacy_val).unwrap();
        assert_eq!(decoded_legacy, state);

        // Zero-wall non-empty-node HLC round-trip (must not collide with absent sentinel null)
        let mut edge = GcState {
            group_id: "grp-edge".into(),
            generation: 1,
            gen_id: String::new(),
            seen_matrix: HashMap::new(),
            gc_floor: HlcMap::new(),
        };
        edge.seen_matrix.entry("devA".into()).or_default().insert(
            "devA".into(),
            Hlc { wall: 0, counter: 0, node: "devA".into() },
        );
        let edge_val = serde_json::to_value(encode_gc_state(&edge)).unwrap();
        assert_eq!(decode_gc_state_value(&edge_val).unwrap(), edge);

        // Retired row pruning preserves active rows, self row, and gcFloor
        let mut pruned = state.clone();
        assert!(prune_retired_seen_rows(&mut pruned, &["devD".into(), "devA".into()], "devA"));
        assert!(pruned.seen_matrix.contains_key("devA"));
        assert!(!pruned.seen_matrix.contains_key("devD"));
        assert_eq!(pruned.gc_floor, state.gc_floor);

        let gc_hash = compute_gc_state_hash(&state);

        // Mutating timestamps with the same {groupId, gen, genId, nodes} keeps gcHash identical
        // and round-trips losslessly through encode_gc_data + decode_gc_data_with_meta!
        let mut updated = state.clone();
        updated
            .seen_matrix
            .get_mut("devA")
            .unwrap()
            .insert("devA".into(), Hlc { wall: 9999, counter: 3, node: "devA".into() });
        assert_eq!(compute_gc_state_hash(&updated), gc_hash);
        let inline_val = serde_json::to_value(encode_gc_data(&updated)).unwrap();
        assert_eq!(decode_gc_data_with_meta(Some(&inline_val), &state), updated);

        // Adding a new node changes gcHash (triggers GET_GC_STATE)
        let mut expanded = state.clone();
        expanded
            .seen_matrix
            .entry("devNew".into())
            .or_default()
            .insert("devNew".into(), Hlc { wall: 10000, counter: 0, node: "devNew".into() });
        assert_ne!(compute_gc_state_hash(&expanded), gc_hash);

        // Retired/converged origins (no row in seenMatrix, all active rows match gcFloor)
        // are frozen into gc.id and excluded from inline encode_gc_data!
        let mut with_retired_floor = HlcMap::new();
        with_retired_floor.insert("devA".into(), Hlc { wall: 1_798_196_361_568, counter: 0, node: "devA".into() });
        with_retired_floor.insert("devB".into(), Hlc { wall: 1_798_195_877_104, counter: 0, node: "devB".into() });
        with_retired_floor.insert("retOld".into(), Hlc { wall: 1_797_821_059_988, counter: 0, node: "retOld".into() });
        with_retired_floor.insert("retLocal".into(), Hlc { wall: 1_798_051_509_991, counter: 2, node: "retLocal".into() });

        let mut with_retired_seen: HashMap<String, HlcMap> = HashMap::new();
        let mut row_a = with_retired_floor.clone();
        row_a.insert("devA".into(), Hlc { wall: 1_798_224_526_959, counter: 0, node: "devA".into() });
        with_retired_seen.insert("devA".into(), row_a);
        with_retired_seen.insert("devB".into(), with_retired_floor.clone());

        let with_retired = GcState {
            group_id: "grp-frozen".into(),
            generation: 1,
            gen_id: String::new(),
            seen_matrix: with_retired_seen,
            gc_floor: with_retired_floor,
        };
        let frozen_hash = compute_gc_state_hash(&with_retired);
        let frozen_inline = encode_gc_data(&with_retired);
        // Only the 2 active devices remain in floor, and base skips retOld!
        assert_eq!(frozen_inline.floor.len(), 2);
        assert_eq!(frozen_inline.base, 1_798_195_877_104);
        let frozen_inline_val = serde_json::to_value(&frozen_inline).unwrap();
        assert_eq!(
            decode_gc_data_with_meta(Some(&frozen_inline_val), &with_retired),
            with_retired
        );

        // Edge case: active row whose ONLY entries are frozen origins
        let mut only_frozen = GcState {
            group_id: "grp-only-frozen".into(),
            generation: 1,
            gen_id: String::new(),
            seen_matrix: HashMap::new(),
            gc_floor: HlcMap::new(),
        };
        let ret_hlc = Hlc { wall: 5000, counter: 0, node: "ret1".into() };
        only_frozen.gc_floor.insert("ret1".into(), ret_hlc.clone());
        only_frozen.seen_matrix.entry("devA".into()).or_default().insert("ret1".into(), ret_hlc);
        let of_val = serde_json::to_value(encode_gc_data(&only_frozen)).unwrap();
        assert_eq!(decode_gc_data_with_meta(Some(&of_val), &only_frozen), only_frozen);

        println!(
            "COMPACT_GC_PARITY_V17 hash={gc_hash} fhash={frozen_hash} fdata={} json={}",
            canonical_json(&frozen_inline_val),
            canonical_json(&encoded_val)
        );
    }
}
