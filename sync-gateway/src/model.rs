use std::cmp::Ordering;
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const PAIRING_PREFIX: &str = "reader-pair:v1:";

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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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
    match (a, b) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Less,
        (Some(_), None) => Ordering::Greater,
        (Some(a), Some(b)) => a
            .wall
            .cmp(&b.wall)
            .then_with(|| a.counter.cmp(&b.counter))
            .then_with(|| a.node.cmp(&b.node)),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceBookState {
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub device_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_color: Option<String>,
    #[serde(default)]
    pub cfi: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_line_cfi: Option<String>,
    #[serde(default)]
    pub fraction: f64,
    #[serde(default)]
    pub chapter: String,
    #[serde(default)]
    pub location_label: String,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub hlc: Option<Hlc>,
    #[serde(default)]
    pub seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    pub cfi: String,
    #[serde(default)]
    pub created_at: u64,
    #[serde(flatten)]
    pub extra: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteProposal {
    pub device_id: String,
    #[serde(default)]
    pub device_name: String,
    pub proposed_at: u64,
}

impl DeleteProposal {
    pub fn key(&self) -> String {
        format!("{}:{}", self.device_id, self.proposed_at)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookRecord {
    pub content_hash: String,
    #[serde(default = "default_title")]
    pub title: String,
    #[serde(default)]
    pub author: String,
    #[serde(default = "default_file_name")]
    pub file_name: String,
    #[serde(default)]
    pub file_size: u64,
    #[serde(default)]
    pub mime_type: String,
    #[serde(default)]
    pub added_at: u64,
    #[serde(default)]
    pub last_opened_at: u64,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub meta_updated_at: u64,
    #[serde(default)]
    pub completed_updated_at: u64,
    #[serde(default)]
    pub cover_hash: Option<String>,
    #[serde(default)]
    pub cover_updated_at: u64,
    #[serde(default)]
    pub cover_mime_type: Option<String>,
    #[serde(default)]
    pub has_file: bool,
    #[serde(default)]
    pub hidden_locally: bool,
    #[serde(default)]
    pub device_states: HashMap<String, DeviceBookState>,
    #[serde(default)]
    pub bookmarks: Vec<Bookmark>,
    #[serde(default)]
    pub bookmark_tombstones: HashMap<String, u64>,
    #[serde(default)]
    pub delete_proposal: Option<DeleteProposal>,
    #[serde(default)]
    pub delete_cancelled_at: u64,
    #[serde(default)]
    pub delete_acked_by: HashMap<String, u64>,
    #[serde(default)]
    pub dismissed_delete_proposals: HashMap<String, u64>,
}

fn default_title() -> String {
    "Untitled".to_string()
}

fn default_file_name() -> String {
    "book.epub".to_string()
}

/// Wire representation of a book in STATE_SUMMARY_ACK / STATE_DELTA / PROGRESS_PUSH.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireBook {
    pub content_hash: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub file_name: String,
    #[serde(default)]
    pub file_size: u64,
    #[serde(default)]
    pub mime_type: String,
    #[serde(default)]
    pub added_at: u64,
    #[serde(default)]
    pub last_opened_at: u64,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub meta_updated_at: u64,
    #[serde(default)]
    pub completed_updated_at: u64,
    #[serde(default)]
    pub cover_hash: Option<String>,
    #[serde(default)]
    pub cover_updated_at: u64,
    #[serde(default)]
    pub device_states: HashMap<String, DeviceBookState>,
    #[serde(default)]
    pub bookmarks: Vec<Bookmark>,
    #[serde(default)]
    pub bookmark_tombstones: HashMap<String, u64>,
    #[serde(default)]
    pub delete_proposal: Option<DeleteProposal>,
    #[serde(default)]
    pub delete_cancelled_at: u64,
    #[serde(default)]
    pub delete_acked_by: HashMap<String, u64>,
    #[serde(default)]
    pub hidden_locally: bool,
}

impl From<&BookRecord> for WireBook {
    fn from(b: &BookRecord) -> Self {
        Self {
            content_hash: b.content_hash.clone(),
            title: b.title.clone(),
            author: b.author.clone(),
            file_name: b.file_name.clone(),
            file_size: b.file_size,
            mime_type: b.mime_type.clone(),
            added_at: b.added_at,
            last_opened_at: b.last_opened_at,
            completed: b.completed,
            meta_updated_at: b.meta_updated_at,
            completed_updated_at: b.completed_updated_at,
            cover_hash: b.cover_hash.clone(),
            cover_updated_at: b.cover_updated_at,
            device_states: b.device_states.clone(),
            bookmarks: b.bookmarks.clone(),
            bookmark_tombstones: b.bookmark_tombstones.clone(),
            delete_proposal: b.delete_proposal.clone(),
            delete_cancelled_at: b.delete_cancelled_at,
            delete_acked_by: b.delete_acked_by.clone(),
            hidden_locally: b.hidden_locally,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSeqDigest {
    #[serde(default)]
    pub seq: u64,
    #[serde(default)]
    pub wall: u64,
    #[serde(default)]
    pub counter: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookDigest {
    pub content_hash: String,
    #[serde(default)]
    pub meta_updated_at: u64,
    #[serde(default)]
    pub completed_updated_at: u64,
    #[serde(default)]
    pub cover_hash: Option<String>,
    #[serde(default)]
    pub cover_updated_at: u64,
    #[serde(default)]
    pub has_file: bool,
    #[serde(default)]
    pub device_seqs: HashMap<String, DeviceSeqDigest>,
    #[serde(default)]
    pub bm_count: usize,
    #[serde(default)]
    pub tombstone_count: usize,
    #[serde(default)]
    pub max_bm_ts: u64,
    #[serde(default)]
    pub delete_proposed_at: u64,
    #[serde(default)]
    pub delete_cancelled_at: u64,
    #[serde(default)]
    pub delete_ack_count: usize,
    #[serde(default)]
    pub hidden_locally: bool,
}

pub fn build_book_digest(book: &BookRecord) -> BookDigest {
    let mut device_seqs = HashMap::new();
    for (dev_id, st) in &book.device_states {
        device_seqs.insert(
            dev_id.clone(),
            DeviceSeqDigest {
                seq: st.seq,
                wall: st.hlc.as_ref().map(|h| h.wall).unwrap_or(0),
                counter: st.hlc.as_ref().map(|h| h.counter).unwrap_or(0),
            },
        );
    }
    let mut max_bm_ts = 0u64;
    for bm in &book.bookmarks {
        if bm.created_at > max_bm_ts {
            max_bm_ts = bm.created_at;
        }
    }
    for &ts in book.bookmark_tombstones.values() {
        if ts > max_bm_ts {
            max_bm_ts = ts;
        }
    }
    let delete_proposed_at = book
        .delete_proposal
        .as_ref()
        .map(|p| p.proposed_at)
        .unwrap_or(0);
    let delete_ack_count = if delete_proposed_at > 0 {
        book.delete_acked_by
            .values()
            .filter(|&&ts| ts >= delete_proposed_at)
            .count()
    } else {
        0
    };
    BookDigest {
        content_hash: book.content_hash.clone(),
        meta_updated_at: book.meta_updated_at,
        completed_updated_at: book.completed_updated_at,
        cover_hash: book.cover_hash.clone(),
        cover_updated_at: book.cover_updated_at,
        has_file: book.has_file,
        device_seqs,
        bm_count: book.bookmarks.len(),
        tombstone_count: book.bookmark_tombstones.len(),
        max_bm_ts,
        delete_proposed_at,
        delete_cancelled_at: book.delete_cancelled_at,
        delete_ack_count,
        hidden_locally: book.hidden_locally,
    }
}

pub fn peer_needs_book_delta(local: &BookRecord, peer_digest: Option<&BookDigest>) -> bool {
    if local.content_hash.is_empty() {
        return false;
    }
    let Some(pd) = peer_digest else {
        if local.hidden_locally && local.delete_proposal.is_none() {
            return false;
        }
        return true;
    };
    if local.meta_updated_at > pd.meta_updated_at {
        return true;
    }
    if local.completed_updated_at > pd.completed_updated_at {
        return true;
    }
    if let Some(ref ch) = local.cover_hash {
        if pd.cover_hash.as_deref() != Some(ch.as_str())
            && local.cover_updated_at >= pd.cover_updated_at
        {
            return true;
        }
    }
    let local_del_ts = local
        .delete_proposal
        .as_ref()
        .map(|p| p.proposed_at)
        .unwrap_or(0);
    if local_del_ts > pd.delete_proposed_at {
        return true;
    }
    if local.delete_cancelled_at > pd.delete_cancelled_at {
        return true;
    }
    if local_del_ts > 0 {
        let local_ack_count = local
            .delete_acked_by
            .values()
            .filter(|&&ts| ts >= local_del_ts)
            .count();
        if local_ack_count > pd.delete_ack_count {
            return true;
        }
    }

    for (dev_id, st) in &local.device_states {
        let Some(p_seq) = pd.device_seqs.get(dev_id) else {
            return true;
        };
        let st_wall = st.hlc.as_ref().map(|h| h.wall).unwrap_or(0);
        if st.seq > p_seq.seq || (st.seq == p_seq.seq && st_wall > p_seq.wall) {
            return true;
        }
    }

    let local_digest = build_book_digest(local);
    if local_digest.bm_count != pd.bm_count
        || local_digest.tombstone_count != pd.tombstone_count
        || local_digest.max_bm_ts > pd.max_bm_ts
    {
        return true;
    }

    false
}

pub fn merge_bookmarks(
    local_bm: &[Bookmark],
    local_tomb: &HashMap<String, u64>,
    remote_bm: &[Bookmark],
    remote_tomb: &HashMap<String, u64>,
) -> (Vec<Bookmark>, HashMap<String, u64>) {
    let mut tombstones = local_tomb.clone();
    for (cfi, &ts) in remote_tomb {
        tombstones
            .entry(cfi.clone())
            .and_modify(|e| {
                if ts > *e {
                    *e = ts;
                }
            })
            .or_insert(ts);
    }

    let mut by_cfi: HashMap<String, Bookmark> = HashMap::new();
    for bm in local_bm.iter().chain(remote_bm.iter()) {
        if bm.cfi.is_empty() {
            continue;
        }
        match by_cfi.get(&bm.cfi) {
            Some(existing) if existing.created_at >= bm.created_at => {}
            _ => {
                by_cfi.insert(bm.cfi.clone(), bm.clone());
            }
        }
    }

    let mut active: Vec<Bookmark> = by_cfi
        .into_iter()
        .filter(|(cfi, bm)| {
            let del_ts = tombstones.get(cfi).copied().unwrap_or(0);
            bm.created_at > del_ts
        })
        .map(|(_, bm)| bm)
        .collect();
    active.sort_by(|a, b| b.created_at.cmp(&a.created_at));

    (active, tombstones)
}

pub struct MergeOutcome {
    pub book: BookRecord,
    pub changed: bool,
    pub needs_cover: bool,
    pub needs_file: bool,
    pub should_delete: bool,
}

/// Merge an incoming remote book record into our local gateway book record.
/// Unlike browser clients, the gateway automatically downloads missing book files
/// and automatically honors incoming delete proposals.
pub fn merge_remote_book_state(
    local: Option<&BookRecord>,
    remote: &WireBook,
    my_device_id: &str,
    now: u64,
    has_cover_on_disk: bool,
) -> MergeOutcome {
    let is_new = local.is_none();
    let mut changed = is_new;

    let mut base = match local {
        Some(b) => b.clone(),
        None => BookRecord {
            content_hash: remote.content_hash.clone(),
            title: if remote.title.is_empty() {
                "Untitled".to_string()
            } else {
                remote.title.clone()
            },
            author: remote.author.clone(),
            file_name: if remote.file_name.is_empty() {
                "book.epub".to_string()
            } else {
                remote.file_name.clone()
            },
            file_size: remote.file_size,
            mime_type: remote.mime_type.clone(),
            added_at: if remote.added_at > 0 {
                remote.added_at
            } else {
                now
            },
            last_opened_at: if remote.last_opened_at > 0 {
                remote.last_opened_at
            } else if remote.added_at > 0 {
                remote.added_at
            } else {
                now
            },
            completed: remote.completed,
            meta_updated_at: if remote.meta_updated_at > 0 {
                remote.meta_updated_at
            } else if remote.added_at > 0 {
                remote.added_at
            } else {
                now
            },
            completed_updated_at: remote.completed_updated_at,
            cover_hash: None,
            cover_updated_at: 0,
            cover_mime_type: None,
            has_file: false,
            hidden_locally: false,
            device_states: HashMap::new(),
            bookmarks: Vec::new(),
            bookmark_tombstones: HashMap::new(),
            delete_proposal: None,
            delete_cancelled_at: 0,
            delete_acked_by: HashMap::new(),
            dismissed_delete_proposals: HashMap::new(),
        },
    };

    // Brand-new record that already carries a deleteProposal and is hidden -> stay hidden & ack
    if is_new && remote.delete_proposal.is_some() && remote.hidden_locally {
        base.hidden_locally = true;
        base.delete_acked_by = remote.delete_acked_by.clone();
        if let Some(ref rp) = remote.delete_proposal {
            let key = rp.key();
            base.dismissed_delete_proposals.insert(key, now);
            base.delete_acked_by
                .entry(my_device_id.to_string())
                .and_modify(|ts| {
                    if rp.proposed_at > *ts {
                        *ts = rp.proposed_at;
                    }
                })
                .or_insert(rp.proposed_at);
            base.delete_proposal = Some(rp.clone());
        }
        return MergeOutcome {
            book: base,
            changed: true,
            needs_cover: false,
            needs_file: false,
            should_delete: false,
        };
    }

    // 1. Metadata LWW
    if !is_new && remote.meta_updated_at > base.meta_updated_at {
        if !remote.title.is_empty() {
            base.title = remote.title.clone();
        }
        base.author = remote.author.clone();
        if !remote.file_name.is_empty() {
            base.file_name = remote.file_name.clone();
        }
        if remote.file_size > 0 {
            base.file_size = remote.file_size;
        }
        if !remote.mime_type.is_empty() {
            base.mime_type = remote.mime_type.clone();
        }
        base.meta_updated_at = remote.meta_updated_at;
        changed = true;
    } else if base.file_size == 0 && remote.file_size > 0 {
        base.file_size = remote.file_size;
        changed = true;
    }

    // 2. Completed LWW
    if remote.completed_updated_at > base.completed_updated_at {
        base.completed = remote.completed;
        base.completed_updated_at = remote.completed_updated_at;
        changed = true;
    }

    // 3. Bookmarks merge (LWW-Element-Set)
    let prev_bm_json = serde_json::to_string(&(&base.bookmarks, &base.bookmark_tombstones)).ok();
    let (merged_bm, merged_tomb) = merge_bookmarks(
        &base.bookmarks,
        &base.bookmark_tombstones,
        &remote.bookmarks,
        &remote.bookmark_tombstones,
    );
    let next_bm_json = serde_json::to_string(&(&merged_bm, &merged_tomb)).ok();
    if prev_bm_json != next_bm_json {
        base.bookmarks = merged_bm;
        base.bookmark_tombstones = merged_tomb;
        changed = true;
    }

    // 4. Per-device states merge (state-based CRDT map)
    for (dev_id, remote_st) in &remote.device_states {
        if dev_id.is_empty() {
            continue;
        }
        let is_newer = match base.device_states.get(dev_id) {
            None => true,
            Some(local_st) => {
                remote_st.seq > local_st.seq
                    || (remote_st.seq == local_st.seq
                        && hlc_compare(remote_st.hlc.as_ref(), local_st.hlc.as_ref())
                            == Ordering::Greater)
            }
        };
        if is_newer {
            let mut st = remote_st.clone();
            st.device_id = dev_id.clone();
            base.device_states.insert(dev_id.clone(), st);
            changed = true;
        }
    }

    // 5. Delete cancellation, acks & delete proposal handling
    if remote.delete_cancelled_at > base.delete_cancelled_at {
        base.delete_cancelled_at = remote.delete_cancelled_at;
        changed = true;
    }

    for (dev_id, &ts) in &remote.delete_acked_by {
        if dev_id.is_empty() || ts == 0 {
            continue;
        }
        let cur = base.delete_acked_by.get(dev_id).copied().unwrap_or(0);
        if ts > cur {
            base.delete_acked_by.insert(dev_id.clone(), ts);
            changed = true;
        }
    }

    let mut should_delete = false;
    if let Some(ref rp) = remote.delete_proposal {
        if !rp.device_id.is_empty() && rp.proposed_at > 0 {
            let prev_ts = base
                .delete_proposal
                .as_ref()
                .map(|p| p.proposed_at)
                .unwrap_or(0);
            if rp.proposed_at > prev_ts {
                base.delete_proposal = Some(rp.clone());
                changed = true;
            }
            let key = rp.key();
            let already_handled = base.dismissed_delete_proposals.contains_key(&key);
            let active_proposal = rp.proposed_at > base.delete_cancelled_at;
            if !base.hidden_locally && active_proposal && rp.device_id != my_device_id && !already_handled {
                base.hidden_locally = true;
                base.has_file = false;
                base.cover_hash = None;
                base.cover_mime_type = None;
                base.dismissed_delete_proposals.insert(key, now);
                should_delete = true;
                changed = true;
            }
            if base.hidden_locally && active_proposal {
                let my_ack = base.delete_acked_by.get(my_device_id).copied().unwrap_or(0);
                if rp.proposed_at > my_ack {
                    base.delete_acked_by
                        .insert(my_device_id.to_string(), rp.proposed_at);
                    changed = true;
                }
            }
        }
    }
    // If a previously deleted book was undeleted globally, unhide it on the gateway so it re-downloads
    if base.hidden_locally && base.delete_cancelled_at > 0 {
        let prop_ts = base
            .delete_proposal
            .as_ref()
            .map(|p| p.proposed_at)
            .unwrap_or(0);
        if base.delete_cancelled_at > prop_ts {
            base.hidden_locally = false;
            changed = true;
        }
    }

    // 6. Cover & file download checks (only if not hidden/deleted)
    let mut needs_cover = false;
    if !base.hidden_locally {
        if let Some(ref remote_cover_hash) = remote.cover_hash {
            if !remote_cover_hash.is_empty() {
                let missing = !has_cover_on_disk;
                let newer = base.cover_hash.as_deref() != Some(remote_cover_hash.as_str())
                    && remote.cover_updated_at >= base.cover_updated_at;
                if missing || newer {
                    needs_cover = true;
                }
            }
        }
    }

    let needs_file = !base.hidden_locally && !base.has_file;

    MergeOutcome {
        book: base,
        changed,
        needs_cover,
        needs_file,
        should_delete,
    }
}

pub fn can_purge_deleted_book(
    book: &BookRecord,
    active_peer_ids: &[String],
    my_device_id: &str,
) -> bool {
    let Some(ref rp) = book.delete_proposal else {
        return false;
    };
    if rp.proposed_at == 0 || rp.proposed_at <= book.delete_cancelled_at {
        return false;
    }
    if !book.hidden_locally || book.has_file {
        return false;
    }
    let my_ack = book.delete_acked_by.get(my_device_id).copied().unwrap_or(0);
    if my_device_id != rp.device_id && my_ack < rp.proposed_at {
        return false;
    }
    active_peer_ids.iter().all(|id| {
        id == &rp.device_id
            || book.delete_acked_by.get(id).copied().unwrap_or(0) >= rp.proposed_at
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerRecord {
    pub endpoint_id: String,
    #[serde(default = "default_peer_name")]
    pub name: String,
    #[serde(default)]
    pub relay_url: String,
    #[serde(default)]
    pub is_gateway: bool,
    #[serde(default)]
    pub added_at: u64,
    #[serde(default)]
    pub removed_at: u64,
    #[serde(default)]
    pub last_seen_at: u64,
}

fn default_peer_name() -> String {
    "Paired Device".to_string()
}

impl PeerRecord {
    pub fn is_active(&self) -> bool {
        self.added_at > self.removed_at
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WirePeer {
    pub endpoint_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub relay_url: String,
    #[serde(default)]
    pub is_gateway: bool,
    #[serde(default)]
    pub added_at: u64,
    #[serde(default)]
    pub removed_at: u64,
}

impl From<&PeerRecord> for WirePeer {
    fn from(p: &PeerRecord) -> Self {
        Self {
            endpoint_id: p.endpoint_id.clone(),
            name: p.name.clone(),
            relay_url: p.relay_url.clone(),
            is_gateway: p.is_gateway,
            added_at: p.added_at,
            removed_at: p.removed_at,
        }
    }
}

#[derive(Debug, Clone)]
pub struct PairingTicket {
    pub endpoint_id: String,
    pub relay_url: String,
    pub secret: String,
    pub device_name: String,
    pub is_gateway: bool,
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
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    g: bool,
}

pub fn parse_pairing_code(raw: &str) -> Result<PairingTicket> {
    let cleaned: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    let encoded = cleaned
        .strip_prefix(PAIRING_PREFIX)
        .ok_or_else(|| anyhow::anyhow!("Invalid sync code format (expected {PAIRING_PREFIX}...)"))?;
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .context("Could not base64url-decode sync code")?;
    let payload: PairingPayload =
        serde_json::from_slice(&bytes).context("Could not parse sync code JSON")?;
    if payload.v != 1 || payload.id.is_empty() || payload.s.is_empty() {
        bail!("Incomplete sync code");
    }
    Ok(PairingTicket {
        endpoint_id: payload.id,
        relay_url: payload.r,
        secret: payload.s,
        device_name: if payload.n.is_empty() {
            "Peer Device".to_string()
        } else {
            payload.n
        },
        is_gateway: payload.g,
    })
}

pub fn encode_pairing_code(
    endpoint_id: &str,
    relay_url: &str,
    secret: &str,
    device_name: &str,
    is_gateway: bool,
) -> String {
    let payload = PairingPayload {
        v: 1,
        id: endpoint_id.to_string(),
        r: relay_url.to_string(),
        s: secret.to_string(),
        n: device_name.to_string(),
        g: is_gateway,
    };
    let json = serde_json::to_vec(&payload).expect("serialize pairing payload");
    format!("{PAIRING_PREFIX}{}", URL_SAFE_NO_PAD.encode(json))
}
