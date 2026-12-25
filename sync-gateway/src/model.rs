use std::cmp::Ordering;
use std::collections::{BTreeSet, HashMap};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const PROTOCOL_VERSION: u32 = 8;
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

#[allow(dead_code)]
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
// Entity 1: Devices (Self + Peers + Gateways)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRecord {
    pub device_id: String,
    #[serde(default)]
    pub added_at: u64,
    #[serde(default)]
    pub removed_at: u64,
    #[serde(default = "default_device_name")]
    pub name: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub profile_hlc: Hlc,
    #[serde(default)]
    pub relay_url: String,
    #[serde(default)]
    pub relay_updated_at: u64,
    #[serde(default)]
    pub is_gateway: bool,
    /// Local-only last seen timestamp (stripped on wire via WireDevice)
    #[serde(default)]
    pub last_seen_at: u64,
}

fn default_device_name() -> String {
    "Paired Device".to_string()
}

impl DeviceRecord {
    pub fn is_active(&self) -> bool {
        self.added_at > self.removed_at
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireDevice {
    pub device_id: String,
    #[serde(default)]
    pub added_at: u64,
    #[serde(default)]
    pub removed_at: u64,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub profile_hlc: Hlc,
    #[serde(default)]
    pub relay_url: String,
    #[serde(default)]
    pub relay_updated_at: u64,
    #[serde(default)]
    pub is_gateway: bool,
}

impl From<&DeviceRecord> for WireDevice {
    fn from(d: &DeviceRecord) -> Self {
        let relay_updated_at = if d.relay_url.is_empty() {
            0
        } else {
            d.relay_updated_at
        };
        Self {
            device_id: d.device_id.clone(),
            added_at: d.added_at,
            removed_at: d.removed_at,
            name: d.name.clone(),
            color: d.color.clone(),
            profile_hlc: d.profile_hlc.clone(),
            relay_url: d.relay_url.clone(),
            relay_updated_at,
            is_gateway: d.is_gateway,
        }
    }
}

pub fn merge_device_record(
    local: Option<&DeviceRecord>,
    remote: &WireDevice,
) -> (DeviceRecord, bool) {
    let remote_relay_updated_at = if remote.relay_url.is_empty() {
        0
    } else {
        remote.relay_updated_at
    };

    let Some(local) = local else {
        let profile_hlc = if remote.profile_hlc.wall > 0
            || remote.profile_hlc.counter > 0
            || !remote.profile_hlc.node.is_empty()
        {
            remote.profile_hlc.clone()
        } else {
            Hlc {
                wall: remote.added_at,
                counter: 0,
                node: remote.device_id.clone(),
            }
        };
        let rec = DeviceRecord {
            device_id: remote.device_id.clone(),
            added_at: remote.added_at,
            removed_at: remote.removed_at,
            name: if remote.name.is_empty() {
                "Paired Device".to_string()
            } else {
                remote.name.clone()
            },
            color: remote.color.clone(),
            profile_hlc,
            relay_url: remote.relay_url.clone(),
            relay_updated_at: remote_relay_updated_at,
            is_gateway: remote.is_gateway,
            last_seen_at: 0,
        };
        return (rec, true);
    };

    let mut next = local.clone();
    let mut changed = false;

    let next_added = local.added_at.max(remote.added_at);
    let next_removed = local.removed_at.max(remote.removed_at);
    if next_added != local.added_at {
        next.added_at = next_added;
        changed = true;
    }
    if next_removed != local.removed_at {
        next.removed_at = next_removed;
        changed = true;
    }

    let hlc_ord = hlc_compare(Some(&remote.profile_hlc), Some(&local.profile_hlc));
    if hlc_ord == Ordering::Greater {
        if !remote.name.is_empty() {
            next.name = remote.name.clone();
        }
        next.color = remote.color.clone();
        next.is_gateway = remote.is_gateway;
        next.profile_hlc = remote.profile_hlc.clone();
        changed = true;
    } else if hlc_ord == Ordering::Equal {
        if remote.is_gateway && !local.is_gateway {
            next.is_gateway = true;
            changed = true;
        }
        if !remote.name.is_empty()
            && (local.name.is_empty() || remote.name.as_str() > local.name.as_str())
        {
            next.name = remote.name.clone();
            changed = true;
        }
        if remote.color.as_str() > local.color.as_str() {
            next.color = remote.color.clone();
            changed = true;
        }
    } else if local.name.is_empty() && !remote.name.is_empty() {
        next.name = remote.name.clone();
        changed = true;
    }

    let local_relay_updated_at = if local.relay_url.is_empty() {
        0
    } else {
        local.relay_updated_at
    };
    if local.relay_updated_at != local_relay_updated_at {
        next.relay_updated_at = local_relay_updated_at;
        changed = true;
    }
    if remote_relay_updated_at > local_relay_updated_at
        || (remote_relay_updated_at == local_relay_updated_at
            && remote.relay_url.as_str() > local.relay_url.as_str())
    {
        next.relay_url = remote.relay_url.clone();
        next.relay_updated_at = remote_relay_updated_at;
        changed = true;
    }

    (next, changed)
}

pub fn device_canonical_str(d: &DeviceRecord) -> String {
    let relay_updated_at = if d.relay_url.is_empty() {
        0
    } else {
        d.relay_updated_at
    };
    let name = if d.name.is_empty() {
        "Paired Device"
    } else {
        d.name.as_str()
    };
    format!(
        "{}|{}|{}|{}|{}|{}|{}|{}|{}",
        d.device_id,
        d.added_at,
        d.removed_at,
        hlc_str(Some(&d.profile_hlc)),
        name,
        d.color,
        relay_updated_at,
        d.relay_url,
        if d.is_gateway { 1 } else { 0 }
    )
}

// -----------------------------------------------------------------------------
// Entity 2: Books (Metadata, Completion, Cover, Deletion Consensus)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeleteState {
    #[serde(default)]
    pub proposed_by: String,
    #[serde(default)]
    pub proposed_at: u64,
    #[serde(default)]
    pub cancelled_at: u64,
    #[serde(default)]
    pub acked_by: Vec<String>,
    #[serde(default)]
    pub confirmed_by: Vec<String>,
}

pub fn normalize_delete_state(ds: Option<&DeleteState>) -> Option<DeleteState> {
    let ds = ds?;
    if ds.proposed_at == 0 && ds.cancelled_at == 0 {
        return None;
    }
    let (acked_by, confirmed_by) = if ds.proposed_at > 0 {
        let ack_set: BTreeSet<String> = ds
            .acked_by
            .iter()
            .filter(|s| !s.is_empty())
            .cloned()
            .collect();
        let conf_set: BTreeSet<String> = ds
            .confirmed_by
            .iter()
            .filter(|s| !s.is_empty())
            .cloned()
            .collect();
        (ack_set.into_iter().collect(), conf_set.into_iter().collect())
    } else {
        (Vec::new(), Vec::new())
    };
    Some(DeleteState {
        proposed_by: if ds.proposed_at > 0 {
            ds.proposed_by.clone()
        } else {
            String::new()
        },
        proposed_at: ds.proposed_at,
        cancelled_at: ds.cancelled_at,
        acked_by,
        confirmed_by,
    })
}

pub fn delete_state_canonical_str(ds: Option<&DeleteState>) -> String {
    let Some(n) = normalize_delete_state(ds) else {
        return String::new();
    };
    format!(
        "{}:{}:{}:{}:{}",
        n.proposed_by,
        n.proposed_at,
        n.cancelled_at,
        n.acked_by.join(","),
        n.confirmed_by.join(",")
    )
}

pub fn merge_delete_state(
    local: Option<&DeleteState>,
    remote: Option<&DeleteState>,
) -> (Option<DeleteState>, bool) {
    let l = normalize_delete_state(local);
    let r = normalize_delete_state(remote);
    let Some(r) = r else {
        return (l, false);
    };
    let Some(l) = l else {
        return (Some(r), true);
    };

    let cancelled_at = l.cancelled_at.max(r.cancelled_at);
    let mut proposed_by = l.proposed_by.clone();
    let mut proposed_at = l.proposed_at;
    let mut acked_by = l.acked_by.clone();
    let mut confirmed_by = l.confirmed_by.clone();

    if r.proposed_at > l.proposed_at
        || (r.proposed_at == l.proposed_at
            && r.proposed_at > 0
            && r.proposed_by.as_str() > l.proposed_by.as_str())
    {
        proposed_by = r.proposed_by.clone();
        proposed_at = r.proposed_at;
        acked_by = r.acked_by.clone();
        confirmed_by = r.confirmed_by.clone();
    } else if r.proposed_at == l.proposed_at && r.proposed_at > 0 && r.proposed_by == l.proposed_by
    {
        let mut ack_set: BTreeSet<String> = l.acked_by.iter().cloned().collect();
        for id in &r.acked_by {
            ack_set.insert(id.clone());
        }
        acked_by = ack_set.into_iter().collect();

        let mut conf_set: BTreeSet<String> = l.confirmed_by.iter().cloned().collect();
        for id in &r.confirmed_by {
            conf_set.insert(id.clone());
        }
        confirmed_by = conf_set.into_iter().collect();
    }

    let next = normalize_delete_state(Some(&DeleteState {
        proposed_by,
        proposed_at,
        cancelled_at,
        acked_by,
        confirmed_by,
    }));
    let changed = delete_state_canonical_str(next.as_ref()) != delete_state_canonical_str(Some(&l));
    (next, changed)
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
    pub meta_hlc: Hlc,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub completed_hlc: Hlc,
    #[serde(default)]
    pub cover_hash: Option<String>,
    #[serde(default)]
    pub cover_hlc: Hlc,
    #[serde(default)]
    pub delete_state: Option<DeleteState>,
    // Gateway local-only fields
    #[serde(default)]
    pub cover_file_hash: Option<String>,
    #[serde(default)]
    pub cover_mime_type: Option<String>,
    #[serde(default)]
    pub has_file: bool,
    #[serde(default)]
    pub hidden_locally: bool,
    #[serde(default)]
    pub dismissed_delete_proposals: HashMap<String, u64>,
    #[serde(default)]
    pub full_ack_delivered_to: Vec<String>,
}

fn default_title() -> String {
    "Untitled".to_string()
}

fn default_file_name() -> String {
    "book.epub".to_string()
}

impl BookRecord {
    pub fn is_globally_deleted(&self) -> bool {
        self.delete_state
            .as_ref()
            .is_some_and(|ds| ds.proposed_at > 0 && ds.proposed_at > ds.cancelled_at)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireBookMeta {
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
    pub meta_hlc: Hlc,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub completed_hlc: Hlc,
    #[serde(default)]
    pub cover_hash: Option<String>,
    #[serde(default)]
    pub cover_hlc: Hlc,
    #[serde(default)]
    pub delete_state: Option<DeleteState>,
}

impl From<&BookRecord> for WireBookMeta {
    fn from(b: &BookRecord) -> Self {
        Self {
            content_hash: b.content_hash.clone(),
            title: b.title.clone(),
            author: b.author.clone(),
            file_name: b.file_name.clone(),
            file_size: b.file_size,
            mime_type: b.mime_type.clone(),
            added_at: b.added_at,
            meta_hlc: b.meta_hlc.clone(),
            completed: b.completed,
            completed_hlc: b.completed_hlc.clone(),
            cover_hash: b.cover_hash.clone(),
            cover_hlc: b.cover_hlc.clone(),
            delete_state: normalize_delete_state(b.delete_state.as_ref()),
        }
    }
}

pub fn book_meta_canonical_str(b: &BookRecord) -> String {
    format!(
        "{}|{}|{}|{}|{}|{}|{}",
        b.content_hash,
        hlc_str(Some(&b.meta_hlc)),
        if b.completed { 1 } else { 0 },
        hlc_str(Some(&b.completed_hlc)),
        hlc_str(Some(&b.cover_hlc)),
        b.cover_hash.as_deref().unwrap_or(""),
        delete_state_canonical_str(b.delete_state.as_ref())
    )
}

pub struct BookMergeOutcome {
    pub book: BookRecord,
    pub changed: bool,
    pub needs_cover: bool,
    pub needs_file: bool,
    pub should_delete: bool,
    pub ack_added: bool,
}

pub fn merge_remote_book_meta(
    local: Option<&BookRecord>,
    remote: &WireBookMeta,
    my_device_id: &str,
    now: u64,
    has_cover_on_disk: bool,
) -> BookMergeOutcome {
    let is_new = local.is_none();
    let mut changed = is_new;
    let remote_cover_hash = remote
        .cover_hash
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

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
            meta_hlc: remote.meta_hlc.clone(),
            completed: remote.completed,
            completed_hlc: remote.completed_hlc.clone(),
            cover_hash: remote_cover_hash.clone(),
            cover_hlc: remote.cover_hlc.clone(),
            delete_state: None,
            cover_file_hash: None,
            cover_mime_type: None,
            has_file: false,
            hidden_locally: false,
            dismissed_delete_proposals: HashMap::new(),
            full_ack_delivered_to: Vec::new(),
        },
    };

    // 1. Metadata LWW
    if !is_new && hlc_compare(Some(&remote.meta_hlc), Some(&base.meta_hlc)) == Ordering::Greater {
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
        base.meta_hlc = remote.meta_hlc.clone();
        changed = true;
    } else if base.file_size == 0 && remote.file_size > 0 {
        base.file_size = remote.file_size;
        changed = true;
    }

    // 2. Completed LWW (with deterministic tie-break on equal HLC)
    let comp_ord = hlc_compare(Some(&remote.completed_hlc), Some(&base.completed_hlc));
    if comp_ord == Ordering::Greater
        || (comp_ord == Ordering::Equal && remote.completed && !base.completed)
    {
        base.completed = remote.completed;
        base.completed_hlc = remote.completed_hlc.clone();
        changed = true;
    }

    // 2b. Cover metadata LWW (decoupled from local cover file caching on disk)
    if !is_new {
        let prev_cover_hash = base.cover_hash.clone();
        let cover_ord = hlc_compare(Some(&remote.cover_hlc), Some(&base.cover_hlc));
        if cover_ord == Ordering::Greater {
            if has_cover_on_disk
                && base.cover_file_hash.is_none()
                && prev_cover_hash.is_some()
                && prev_cover_hash != remote_cover_hash
            {
                base.cover_file_hash = prev_cover_hash;
            }
            base.cover_hash = remote_cover_hash.clone();
            base.cover_hlc = remote.cover_hlc.clone();
            changed = true;
        } else if cover_ord == Ordering::Equal
            && remote_cover_hash.as_deref().unwrap_or("")
                > base.cover_hash.as_deref().unwrap_or("")
        {
            if has_cover_on_disk
                && base.cover_file_hash.is_none()
                && prev_cover_hash.is_some()
                && prev_cover_hash != remote_cover_hash
            {
                base.cover_file_hash = prev_cover_hash;
            }
            base.cover_hash = remote_cover_hash.clone();
            changed = true;
        }
    }

    // 3. Delete consensus merge
    let prev_proposal_key = base
        .delete_state
        .as_ref()
        .filter(|ds| ds.proposed_at > 0)
        .map(|ds| format!("{}:{}", ds.proposed_by, ds.proposed_at));
    let (merged_ds, ds_changed) =
        merge_delete_state(base.delete_state.as_ref(), remote.delete_state.as_ref());
    if ds_changed {
        base.delete_state = merged_ds;
        let next_proposal_key = base
            .delete_state
            .as_ref()
            .filter(|ds| ds.proposed_at > 0)
            .map(|ds| format!("{}:{}", ds.proposed_by, ds.proposed_at));
        if next_proposal_key != prev_proposal_key || !base.is_globally_deleted() {
            base.full_ack_delivered_to.clear();
        }
        changed = true;
    }

    let mut should_delete = false;
    let mut ack_added = false;
    if base.is_globally_deleted() {
        if let Some(ref ds) = base.delete_state.clone() {
            let key = format!("{}:{}", ds.proposed_by, ds.proposed_at);
            let already_handled = base.dismissed_delete_proposals.contains_key(&key);
            if !base.hidden_locally && ds.proposed_by != my_device_id && !already_handled {
                base.hidden_locally = true;
                base.has_file = false;
                base.cover_file_hash = None;
                base.cover_mime_type = None;
                base.dismissed_delete_proposals.insert(key, now);
                should_delete = !is_new;
                changed = true;
            }
            if base.hidden_locally && !ds.acked_by.iter().any(|id| id == my_device_id) {
                let mut acks = ds.acked_by.clone();
                acks.push(my_device_id.to_string());
                base.delete_state = normalize_delete_state(Some(&DeleteState {
                    proposed_by: ds.proposed_by.clone(),
                    proposed_at: ds.proposed_at,
                    cancelled_at: ds.cancelled_at,
                    acked_by: acks,
                    confirmed_by: ds.confirmed_by.clone(),
                }));
                ack_added = true;
                changed = true;
            }
        }
    } else if base.hidden_locally {
        // Book was undeleted globally -> unhide on gateway so it re-downloads
        if base
            .delete_state
            .as_ref()
            .is_some_and(|ds| ds.cancelled_at > ds.proposed_at)
        {
            base.hidden_locally = false;
            base.full_ack_delivered_to.clear();
            changed = true;
        }
    }

    // 4. Cover & file download checks
    let local_cover_hash = if has_cover_on_disk {
        base.cover_file_hash
            .as_deref()
            .or_else(|| local.and_then(|l| l.cover_hash.as_deref()))
    } else {
        None
    };
    let needs_cover = !base.hidden_locally
        && base.cover_hash.is_some()
        && remote_cover_hash == base.cover_hash
        && (!has_cover_on_disk || local_cover_hash != base.cover_hash.as_deref());
    let needs_file = !base.hidden_locally && !base.has_file;

    BookMergeOutcome {
        book: base,
        changed,
        needs_cover,
        needs_file,
        should_delete,
        ack_added,
    }
}

pub fn are_all_devices_delete_acked(book: &BookRecord, active_device_ids: &[String]) -> bool {
    if !book.is_globally_deleted() || !book.hidden_locally || book.has_file {
        return false;
    }
    let Some(ref ds) = book.delete_state else {
        return false;
    };
    if active_device_ids.is_empty() {
        return false;
    }
    active_device_ids
        .iter()
        .all(|id| id == &ds.proposed_by || ds.acked_by.iter().any(|a| a == id))
}

pub fn can_purge_deleted_book(book: &BookRecord, active_device_ids: &[String]) -> bool {
    if !are_all_devices_delete_acked(book, active_device_ids) {
        return false;
    }
    let Some(ref ds) = book.delete_state else {
        return false;
    };
    active_device_ids
        .iter()
        .all(|id| ds.confirmed_by.iter().any(|c| c == id))
}

// -----------------------------------------------------------------------------
// Entity 3: Positions (Per-Book, Per-Device)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionRecord {
    pub content_hash: String,
    pub device_id: String,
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
    pub read_at: u64,
    #[serde(default)]
    pub hlc: Hlc,
}

impl PositionRecord {
    pub fn key(&self) -> String {
        format!("{}:{}", self.content_hash, self.device_id)
    }
}

pub fn merge_position_record(
    local: Option<&PositionRecord>,
    remote: &PositionRecord,
) -> (PositionRecord, bool) {
    if local.is_none() || hlc_compare(Some(&remote.hlc), local.map(|l| &l.hlc)) == Ordering::Greater
    {
        (remote.clone(), true)
    } else {
        (local.unwrap().clone(), false)
    }
}

pub fn position_canonical_str(p: &PositionRecord) -> String {
    format!(
        "P|{}|{}|{}",
        p.content_hash,
        p.device_id,
        hlc_str(Some(&p.hlc))
    )
}

// -----------------------------------------------------------------------------
// Entity 4: Bookmarks (Per-Book, Per-CFI)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkRecord {
    pub content_hash: String,
    pub cfi: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub chapter: String,
    #[serde(default)]
    pub fraction: f64,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub hlc: Hlc,
    #[serde(default)]
    pub deleted: bool,
}

impl BookmarkRecord {
    pub fn key(&self) -> String {
        format!("{}:{}", self.content_hash, self.cfi)
    }
}

pub fn merge_bookmark_record(
    local: Option<&BookmarkRecord>,
    remote: &BookmarkRecord,
) -> (BookmarkRecord, bool) {
    let Some(l) = local else {
        return (remote.clone(), true);
    };
    let ord = hlc_compare(Some(&remote.hlc), Some(&l.hlc));
    if ord == Ordering::Greater || (ord == Ordering::Equal && remote.deleted && !l.deleted) {
        (remote.clone(), true)
    } else {
        (l.clone(), false)
    }
}

pub fn bookmark_canonical_str(bm: &BookmarkRecord) -> String {
    format!(
        "B|{}|{}|{}|{}",
        bm.content_hash,
        bm.cfi,
        hlc_str(Some(&bm.hlc)),
        if bm.deleted { 1 } else { 0 }
    )
}

// -----------------------------------------------------------------------------
// Entity 5: Shared Custom Themes
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeRecord {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub bg: String,
    #[serde(default)]
    pub fg: String,
    #[serde(default)]
    pub page_muted: String,
    #[serde(default)]
    pub menu_bg: String,
    #[serde(default)]
    pub menu_fg: String,
    #[serde(default)]
    pub menu_muted: String,
    #[serde(default)]
    pub menu_active: String,
    #[serde(default)]
    pub accent: String,
    #[serde(default)]
    pub accent_menu: String,
    #[serde(default)]
    pub ok: String,
    #[serde(default)]
    pub ok_text: String,
    #[serde(default)]
    pub error: String,
    #[serde(default)]
    pub error_text: String,
    #[serde(default)]
    pub sync_connected: String,
    #[serde(default)]
    pub sync_online: String,
    #[serde(default)]
    pub sync_offline: String,
    #[serde(default)]
    pub hlc: Hlc,
    #[serde(default)]
    pub deleted: bool,
}

pub fn merge_theme_record(
    local: Option<&ThemeRecord>,
    remote: &ThemeRecord,
) -> (ThemeRecord, bool) {
    let Some(l) = local else {
        return (remote.clone(), true);
    };
    let ord = hlc_compare(Some(&remote.hlc), Some(&l.hlc));
    if ord == Ordering::Greater || (ord == Ordering::Equal && remote.deleted && !l.deleted) {
        (remote.clone(), true)
    } else {
        (l.clone(), false)
    }
}

pub fn theme_canonical_str(t: &ThemeRecord) -> String {
    format!(
        "{}|{}|{}",
        t.id,
        hlc_str(Some(&t.hlc)),
        if t.deleted { 1 } else { 0 }
    )
}

// -----------------------------------------------------------------------------
// Entity 6: Shared Custom Fonts (metadata; blob stored in fonts/<blobHash>)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FontRecord {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub kind: String, // "file" | "css"
    #[serde(default)]
    pub blob_hash: String,
    #[serde(default)]
    pub blob_size: u64,
    #[serde(default)]
    pub hlc: Hlc,
    #[serde(default)]
    pub deleted: bool,
}

pub fn merge_font_record(local: Option<&FontRecord>, remote: &FontRecord) -> (FontRecord, bool) {
    let Some(l) = local else {
        return (remote.clone(), true);
    };
    let ord = hlc_compare(Some(&remote.hlc), Some(&l.hlc));
    if ord == Ordering::Greater || (ord == Ordering::Equal && remote.deleted && !l.deleted) {
        (remote.clone(), true)
    } else {
        (l.clone(), false)
    }
}

pub fn font_canonical_str(f: &FontRecord) -> String {
    format!(
        "{}|{}|{}",
        f.id,
        hlc_str(Some(&f.hlc)),
        if f.deleted { 1 } else { 0 }
    )
}

// -----------------------------------------------------------------------------
// Entity 7: Per-Device Reader Settings
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSettingsRecord {
    pub device_id: String,
    #[serde(default)]
    pub settings: serde_json::Value,
    #[serde(default)]
    pub hlc: Hlc,
}

pub fn merge_device_settings_record(
    local: Option<&DeviceSettingsRecord>,
    remote: &DeviceSettingsRecord,
) -> (DeviceSettingsRecord, bool) {
    if local.is_none() || hlc_compare(Some(&remote.hlc), local.map(|l| &l.hlc)) == Ordering::Greater
    {
        (remote.clone(), true)
    } else {
        (local.unwrap().clone(), false)
    }
}

pub fn device_settings_canonical_str(s: &DeviceSettingsRecord) -> String {
    format!("{}|{}", s.device_id, hlc_str(Some(&s.hlc)))
}

// -----------------------------------------------------------------------------
// Entity 8: Group Sync Config (synced across all devices in the group)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupConfigRecord {
    #[serde(default)]
    pub stun_servers: String,
    #[serde(default)]
    pub gateway_url: String,
    #[serde(default)]
    pub hlc: Hlc,
}

pub fn merge_group_config(
    local: Option<&GroupConfigRecord>,
    remote: &GroupConfigRecord,
) -> (GroupConfigRecord, bool) {
    let remote_stun = remote.stun_servers.trim().to_string();
    let remote_gw = remote.gateway_url.trim().to_string();
    let Some(l) = local else {
        return (
            GroupConfigRecord {
                stun_servers: remote_stun,
                gateway_url: remote_gw,
                hlc: remote.hlc.clone(),
            },
            true,
        );
    };
    let ord = hlc_compare(Some(&remote.hlc), Some(&l.hlc));
    let local_stun = l.stun_servers.trim();
    let local_gw = l.gateway_url.trim();
    if ord == Ordering::Greater
        || (ord == Ordering::Equal
            && (remote_gw.as_str() > local_gw
                || (remote_gw.as_str() == local_gw && remote_stun.as_str() > local_stun)))
    {
        (
            GroupConfigRecord {
                stun_servers: remote_stun,
                gateway_url: remote_gw,
                hlc: remote.hlc.clone(),
            },
            true,
        )
    } else {
        (l.clone(), false)
    }
}

pub fn group_config_canonical_str(gc: Option<&GroupConfigRecord>) -> String {
    match gc {
        Some(g) => format!(
            "{}|{}|{}",
            hlc_str(Some(&g.hlc)),
            g.stun_servers.trim(),
            g.gateway_url.trim()
        ),
        None => String::new(),
    }
}

// -----------------------------------------------------------------------------
// Universal SyncPatch Wire Payload & Deterministic State Hashes
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPatch {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub devices: Vec<WireDevice>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub books: Vec<WireBookMeta>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub positions: Vec<PositionRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bookmarks: Vec<BookmarkRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub themes: Vec<ThemeRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fonts: Vec<FontRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub device_settings: Vec<DeviceSettingsRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_config: Option<GroupConfigRecord>,
}

impl SyncPatch {
    pub fn is_empty(&self) -> bool {
        self.devices.is_empty()
            && self.books.is_empty()
            && self.positions.is_empty()
            && self.bookmarks.is_empty()
            && self.themes.is_empty()
            && self.fonts.is_empty()
            && self.device_settings.is_empty()
            && self.group_config.is_none()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionHashes {
    pub devices: String,
    pub books: String,
    pub themes: String,
    pub fonts: String,
    pub settings: String,
    #[serde(default)]
    pub group_config: String,
}

#[derive(Debug, Clone)]
pub struct StateHashes {
    pub root_hash: String,
    pub hashes: CollectionHashes,
    pub per_book_hashes: HashMap<String, String>,
}

pub fn compute_local_files_hash(hashes: &[String]) -> String {
    if hashes.is_empty() {
        return String::new();
    }
    let mut unique: Vec<&str> = hashes.iter().map(|s| s.as_str()).collect();
    unique.sort();
    unique.dedup();
    short_hash(&unique.join("\n"))
}

pub fn compute_state_hashes(
    devices: &HashMap<String, DeviceRecord>,
    books: &HashMap<String, BookRecord>,
    positions: &HashMap<String, PositionRecord>,
    bookmarks: &HashMap<String, BookmarkRecord>,
    themes: &HashMap<String, ThemeRecord>,
    fonts: &HashMap<String, FontRecord>,
    device_settings: &HashMap<String, DeviceSettingsRecord>,
    group_config: Option<&GroupConfigRecord>,
) -> StateHashes {
    let mut dev_lines: Vec<String> = devices.values().map(device_canonical_str).collect();
    dev_lines.sort();
    let devices_hash = short_hash(&dev_lines.join("\n"));

    let mut pos_by_book: HashMap<&str, Vec<&PositionRecord>> = HashMap::new();
    for p in positions.values() {
        if !p.content_hash.is_empty() {
            pos_by_book.entry(&p.content_hash).or_default().push(p);
        }
    }
    let mut bm_by_book: HashMap<&str, Vec<&BookmarkRecord>> = HashMap::new();
    for bm in bookmarks.values() {
        if !bm.content_hash.is_empty() {
            bm_by_book.entry(&bm.content_hash).or_default().push(bm);
        }
    }

    let mut book_keys: Vec<&String> = books
        .values()
        .filter(|b| !b.content_hash.is_empty())
        .map(|b| &b.content_hash)
        .collect();
    book_keys.sort();

    let mut per_book_hashes = HashMap::new();
    let mut book_entries = Vec::with_capacity(book_keys.len());
    for ch in book_keys {
        let b = &books[ch];
        let mut lines = vec![book_meta_canonical_str(b)];
        let mut pos_lines: Vec<String> = pos_by_book
            .get(ch.as_str())
            .map(|v| v.iter().map(|p| position_canonical_str(p)).collect())
            .unwrap_or_default();
        pos_lines.sort();
        lines.extend(pos_lines);

        let mut bm_lines: Vec<String> = bm_by_book
            .get(ch.as_str())
            .map(|v| v.iter().map(|bm| bookmark_canonical_str(bm)).collect())
            .unwrap_or_default();
        bm_lines.sort();
        lines.extend(bm_lines);

        let h = short_hash(&lines.join("\n"));
        book_entries.push(format!("{ch}={h}"));
        per_book_hashes.insert(ch.clone(), h);
    }
    let books_hash = short_hash(&book_entries.join("\n"));

    let mut theme_lines: Vec<String> = themes.values().map(theme_canonical_str).collect();
    theme_lines.sort();
    let themes_hash = short_hash(&theme_lines.join("\n"));

    let mut font_lines: Vec<String> = fonts.values().map(font_canonical_str).collect();
    font_lines.sort();
    let fonts_hash = short_hash(&font_lines.join("\n"));

    let mut ds_lines: Vec<String> = device_settings
        .values()
        .map(device_settings_canonical_str)
        .collect();
    ds_lines.sort();
    let settings_hash = short_hash(&ds_lines.join("\n"));

    let group_config_hash = short_hash(&group_config_canonical_str(group_config));

    let root_hash = short_hash(&format!(
        "{devices_hash}|{books_hash}|{themes_hash}|{fonts_hash}|{settings_hash}|{group_config_hash}"
    ));

    StateHashes {
        root_hash,
        hashes: CollectionHashes {
            devices: devices_hash,
            books: books_hash,
            themes: themes_hash,
            fonts: fonts_hash,
            settings: settings_hash,
            group_config: group_config_hash,
        },
        per_book_hashes,
    }
}

// -----------------------------------------------------------------------------
// Pairing Code v2
// -----------------------------------------------------------------------------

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
        bail!("This is a v1 sync code — please update the other device to sync v2");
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
        bail!("Incomplete or unsupported sync code");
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

    #[test]
    fn canonical_hashes_are_deterministic_and_match_spec() {
        let mut devices = HashMap::new();
        devices.insert(
            "devA".to_string(),
            DeviceRecord {
                device_id: "devA".to_string(),
                added_at: 1000,
                removed_at: 0,
                name: "Kindle".to_string(),
                color: "#ff0000".to_string(),
                profile_hlc: Hlc {
                    wall: 1000,
                    counter: 0,
                    node: "devA".to_string(),
                },
                relay_url: String::new(),
                relay_updated_at: 1000,
                is_gateway: false,
                last_seen_at: 0,
            },
        );
        let h = compute_state_hashes(
            &devices,
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            None,
        );
        assert_eq!(h.root_hash.len(), 16);
        assert_eq!(
            device_canonical_str(&devices["devA"]),
            "devA|1000|0|1000:0:devA|Kindle|#ff0000|0||0"
        );
        println!("RUST_PARITY_HASH={}", h.root_hash);
    }

    #[test]
    fn delete_state_set_union_converges() {
        let a = DeleteState {
            proposed_by: "devA".into(),
            proposed_at: 500,
            cancelled_at: 0,
            acked_by: vec!["devA".into()],
            confirmed_by: vec![],
        };
        let b = DeleteState {
            proposed_by: "devA".into(),
            proposed_at: 500,
            cancelled_at: 0,
            acked_by: vec!["devB".into()],
            confirmed_by: vec![],
        };
        let (merged, changed) = merge_delete_state(Some(&a), Some(&b));
        assert!(changed);
        assert_eq!(merged.unwrap().acked_by, vec!["devA", "devB"]);
    }

    #[test]
    fn pairing_code_v2_roundtrip() {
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
    fn gw_only_empty_relay_converges_identically() {
        let local = DeviceRecord {
            device_id: "gwClient".into(),
            added_at: 1000,
            removed_at: 0,
            name: "Phone".into(),
            color: String::new(),
            profile_hlc: Hlc {
                wall: 1000,
                counter: 0,
                node: "gwClient".into(),
            },
            relay_url: String::new(),
            relay_updated_at: 0,
            is_gateway: false,
            last_seen_at: 0,
        };
        let remote = WireDevice {
            device_id: "gwClient".into(),
            added_at: 1000,
            removed_at: 0,
            name: "Phone".into(),
            color: String::new(),
            profile_hlc: Hlc {
                wall: 1000,
                counter: 0,
                node: "gwClient".into(),
            },
            relay_url: String::new(),
            relay_updated_at: 99999,
            is_gateway: false,
        };
        let (ab, _) = merge_device_record(Some(&local), &remote);
        let remote_as_local = DeviceRecord {
            device_id: remote.device_id.clone(),
            added_at: remote.added_at,
            removed_at: remote.removed_at,
            name: remote.name.clone(),
            color: remote.color.clone(),
            profile_hlc: remote.profile_hlc.clone(),
            relay_url: remote.relay_url.clone(),
            relay_updated_at: remote.relay_updated_at,
            is_gateway: remote.is_gateway,
            last_seen_at: 0,
        };
        let (ba, _) = merge_device_record(Some(&remote_as_local), &WireDevice::from(&local));
        assert_eq!(device_canonical_str(&ab), device_canonical_str(&ba));
        assert_eq!(ab.relay_updated_at, 0);
        assert_eq!(ba.relay_updated_at, 0);
    }

    #[test]
    fn concurrent_delete_proposals_same_timestamp_are_commutative() {
        let a = DeleteState {
            proposed_by: "devA".into(),
            proposed_at: 5000,
            cancelled_at: 0,
            acked_by: vec!["devA".into()],
            confirmed_by: vec![],
        };
        let b = DeleteState {
            proposed_by: "devB".into(),
            proposed_at: 5000,
            cancelled_at: 0,
            acked_by: vec!["devB".into()],
            confirmed_by: vec![],
        };
        let (ab, _) = merge_delete_state(Some(&a), Some(&b));
        let (ba, _) = merge_delete_state(Some(&b), Some(&a));
        assert_eq!(
            delete_state_canonical_str(ab.as_ref()),
            delete_state_canonical_str(ba.as_ref())
        );
        assert_eq!(ab.as_ref().unwrap().proposed_by, "devB");
    }

    #[test]
    fn delete_two_phase_confirmation_gating() {
        let mut book = BookRecord {
            content_hash: "book1".into(),
            title: "Book".into(),
            author: String::new(),
            file_name: "book.epub".into(),
            file_size: 100,
            mime_type: "application/epub+zip".into(),
            added_at: 1000,
            meta_hlc: Hlc {
                wall: 1000,
                counter: 0,
                node: "devA".into(),
            },
            completed: false,
            completed_hlc: Hlc::default(),
            cover_hash: Some("cov1".into()),
            cover_hlc: Hlc {
                wall: 1000,
                counter: 0,
                node: "devA".into(),
            },
            delete_state: Some(DeleteState {
                proposed_by: "devA".into(),
                proposed_at: 2000,
                cancelled_at: 0,
                acked_by: vec!["devA".into(), "gw".into()],
                confirmed_by: vec!["gw".into()],
            }),
            cover_file_hash: None,
            cover_mime_type: None,
            has_file: false,
            hidden_locally: true,
            dismissed_delete_proposals: HashMap::new(),
            full_ack_delivered_to: Vec::new(),
        };
        let active = vec!["devA".to_string(), "gw".to_string()];
        assert!(are_all_devices_delete_acked(&book, &active));
        assert!(!can_purge_deleted_book(&book, &active));

        book.delete_state.as_mut().unwrap().confirmed_by = vec!["devA".into(), "gw".into()];
        assert!(can_purge_deleted_book(&book, &active));
    }

    #[test]
    fn hidden_local_book_and_deleted_cover_preserve_hashes() {
        let active_book = BookRecord {
            content_hash: "h1".into(),
            title: "Test".into(),
            author: "Auth".into(),
            file_name: "t.epub".into(),
            file_size: 10,
            mime_type: "application/epub+zip".into(),
            added_at: 100,
            meta_hlc: Hlc {
                wall: 100,
                counter: 0,
                node: "devA".into(),
            },
            completed: false,
            completed_hlc: Hlc::default(),
            cover_hash: Some("covHash".into()),
            cover_hlc: Hlc {
                wall: 100,
                counter: 0,
                node: "devA".into(),
            },
            delete_state: None,
            cover_file_hash: Some("covHash".into()),
            cover_mime_type: Some("image/webp".into()),
            has_file: true,
            hidden_locally: false,
            dismissed_delete_proposals: HashMap::new(),
            full_ack_delivered_to: Vec::new(),
        };
        let mut hidden_book = active_book.clone();
        hidden_book.hidden_locally = true;
        hidden_book.has_file = false;

        let mut books_a = HashMap::new();
        books_a.insert("h1".into(), active_book.clone());
        let mut books_b = HashMap::new();
        books_b.insert("h1".into(), hidden_book);

        let ha = compute_state_hashes(
            &HashMap::new(),
            &books_a,
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            None,
        );
        let hb = compute_state_hashes(
            &HashMap::new(),
            &books_b,
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            None,
        );
        assert_eq!(ha.root_hash, hb.root_hash);

        // Honoring delete on gateway preserves cover_hash so canonical hash stays aligned with browser
        let mut del_wire = WireBookMeta::from(&active_book);
        del_wire.delete_state = Some(DeleteState {
            proposed_by: "devA".into(),
            proposed_at: 500,
            cancelled_at: 0,
            acked_by: vec!["devA".into()],
            confirmed_by: vec![],
        });
        let outcome = merge_remote_book_meta(Some(&active_book), &del_wire, "gw", 600, true);
        assert!(outcome.book.hidden_locally);
        assert!(outcome.ack_added);
        assert_eq!(outcome.book.cover_hash.as_deref(), Some("covHash"));
        assert!(outcome.book.cover_file_hash.is_none());
    }

    #[test]
    fn equal_hlc_deleted_tie_break_is_commutative() {
        let live = BookmarkRecord {
            content_hash: "h1".into(),
            cfi: "epubcfi(/6/2)".into(),
            label: String::new(),
            chapter: "Ch1".into(),
            fraction: 0.1,
            created_at: 1000,
            hlc: Hlc {
                wall: 1000,
                counter: 0,
                node: "local".into(),
            },
            deleted: false,
        };
        let mut del = live.clone();
        del.deleted = true;
        let (ab, _) = merge_bookmark_record(Some(&live), &del);
        let (ba, _) = merge_bookmark_record(Some(&del), &live);
        assert!(ab.deleted);
        assert!(ba.deleted);
        assert_eq!(bookmark_canonical_str(&ab), bookmark_canonical_str(&ba));
    }

    #[test]
    fn rich_fixture_cross_language_parity_hash() {
        let mut devices = HashMap::new();
        devices.insert(
            "devA".into(),
            DeviceRecord {
                device_id: "devA".into(),
                added_at: 1000,
                removed_at: 0,
                name: "Reader A".into(),
                color: "#2e7d32".into(),
                profile_hlc: Hlc {
                    wall: 1000,
                    counter: 0,
                    node: "devA".into(),
                },
                relay_url: "https://relay.example/".into(),
                relay_updated_at: 1100,
                is_gateway: false,
                last_seen_at: 0,
            },
        );
        devices.insert(
            "devB".into(),
            DeviceRecord {
                device_id: "devB".into(),
                added_at: 1200,
                removed_at: 0,
                name: "GW Client".into(),
                color: String::new(),
                profile_hlc: Hlc {
                    wall: 1200,
                    counter: 0,
                    node: "devB".into(),
                },
                relay_url: String::new(),
                relay_updated_at: 9999,
                is_gateway: false,
                last_seen_at: 0,
            },
        );

        let mut books = HashMap::new();
        books.insert(
            "bookhash1".into(),
            BookRecord {
                content_hash: "bookhash1".into(),
                title: "Dune".into(),
                author: "Frank Herbert".into(),
                file_name: "dune.epub".into(),
                file_size: 12345,
                mime_type: "application/epub+zip".into(),
                added_at: 2000,
                meta_hlc: Hlc {
                    wall: 2000,
                    counter: 0,
                    node: "devA".into(),
                },
                completed: true,
                completed_hlc: Hlc {
                    wall: 2500,
                    counter: 1,
                    node: "devA".into(),
                },
                cover_hash: Some("coverhash1".into()),
                cover_hlc: Hlc {
                    wall: 2000,
                    counter: 0,
                    node: "devA".into(),
                },
                delete_state: Some(DeleteState {
                    proposed_by: "devA".into(),
                    proposed_at: 3000,
                    cancelled_at: 0,
                    acked_by: vec!["devA".into(), "devB".into()],
                    confirmed_by: vec!["devA".into()],
                }),
                cover_file_hash: None,
                cover_mime_type: None,
                has_file: false,
                hidden_locally: true,
                dismissed_delete_proposals: HashMap::new(),
                full_ack_delivered_to: Vec::new(),
            },
        );

        let mut positions = HashMap::new();
        positions.insert(
            "bookhash1:devA".into(),
            PositionRecord {
                content_hash: "bookhash1".into(),
                device_id: "devA".into(),
                cfi: "epubcfi(/6/4!/4/2)".into(),
                top_line_cfi: None,
                fraction: 0.42,
                chapter: "Ch 2".into(),
                location_label: "10 / 24".into(),
                read_at: 2100,
                hlc: Hlc {
                    wall: 2100,
                    counter: 0,
                    node: "devA".into(),
                },
            },
        );

        let mut bookmarks = HashMap::new();
        bookmarks.insert(
            "bookhash1:epubcfi(/6/4!/4/2[，])".into(),
            BookmarkRecord {
                content_hash: "bookhash1".into(),
                cfi: "epubcfi(/6/4!/4/2[，])".into(),
                label: "CJK".into(),
                chapter: "Ch 2".into(),
                fraction: 0.42,
                created_at: 2200,
                hlc: Hlc {
                    wall: 2200,
                    counter: 0,
                    node: "devA".into(),
                },
                deleted: false,
            },
        );
        bookmarks.insert(
            "bookhash1:epubcfi(/6/4!/4/2[😀])".into(),
            BookmarkRecord {
                content_hash: "bookhash1".into(),
                cfi: "epubcfi(/6/4!/4/2[😀])".into(),
                label: "Emoji".into(),
                chapter: "Ch 2".into(),
                fraction: 0.43,
                created_at: 2201,
                hlc: Hlc {
                    wall: 2201,
                    counter: 0,
                    node: "devA".into(),
                },
                deleted: false,
            },
        );

        let gc = GroupConfigRecord {
            stun_servers: "stun:stun.example:3478".into(),
            gateway_url: "wss://gw.example/ws".into(),
            hlc: Hlc {
                wall: 1500,
                counter: 0,
                node: "devA".into(),
            },
        };

        let h = compute_state_hashes(
            &devices,
            &books,
            &positions,
            &bookmarks,
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            Some(&gc),
        );
        println!(
            "RICH_PARITY root={} devices={} books={} groupConfig={}",
            h.root_hash, h.hashes.devices, h.hashes.books, h.hashes.group_config
        );
        assert_eq!(h.root_hash.len(), 16);
    }

    #[test]
    fn equal_hlc_tie_breaks_for_device_group_config_and_completed() {
        let hlc = Hlc {
            wall: 1000,
            counter: 0,
            node: "local".into(),
        };
        let d1 = DeviceRecord {
            device_id: "devX".into(),
            added_at: 1000,
            removed_at: 0,
            name: "Alpha".into(),
            color: "#111".into(),
            profile_hlc: hlc.clone(),
            relay_url: String::new(),
            relay_updated_at: 0,
            is_gateway: false,
            last_seen_at: 0,
        };
        let mut d2 = d1.clone();
        d2.name = "Beta".into();
        d2.color = "#222".into();
        assert_ne!(device_canonical_str(&d1), device_canonical_str(&d2));
        let (dm12, _) = merge_device_record(Some(&d1), &WireDevice::from(&d2));
        let (dm21, _) = merge_device_record(Some(&d2), &WireDevice::from(&d1));
        assert_eq!(device_canonical_str(&dm12), device_canonical_str(&dm21));
        assert_eq!(dm12.name, "Beta");
        assert_eq!(dm12.color, "#222");

        let gc1 = GroupConfigRecord {
            stun_servers: String::new(),
            gateway_url: "wss://a.example/ws".into(),
            hlc: Hlc::default(),
        };
        let gc2 = GroupConfigRecord {
            stun_servers: String::new(),
            gateway_url: "wss://b.example/ws".into(),
            hlc: Hlc::default(),
        };
        assert_ne!(
            group_config_canonical_str(Some(&gc1)),
            group_config_canonical_str(Some(&gc2))
        );
        let (gm12, _) = merge_group_config(Some(&gc1), &gc2);
        let (gm21, _) = merge_group_config(Some(&gc2), &gc1);
        assert_eq!(
            group_config_canonical_str(Some(&gm12)),
            group_config_canonical_str(Some(&gm21))
        );
        assert_eq!(gm12.gateway_url, "wss://b.example/ws");

        let mut b1 = BookRecord {
            content_hash: "b1".into(),
            title: "T".into(),
            author: String::new(),
            file_name: "t.epub".into(),
            file_size: 10,
            mime_type: String::new(),
            added_at: 1000,
            meta_hlc: hlc.clone(),
            completed: false,
            completed_hlc: hlc.clone(),
            cover_hash: Some("oldCov".into()),
            cover_hlc: hlc.clone(),
            delete_state: Some(DeleteState {
                proposed_by: "devA".into(),
                proposed_at: 2000,
                cancelled_at: 0,
                acked_by: vec!["devA".into(), "gw".into()],
                confirmed_by: vec!["devA".into(), "gw".into()],
            }),
            cover_file_hash: None,
            cover_mime_type: None,
            has_file: false,
            hidden_locally: true,
            dismissed_delete_proposals: HashMap::new(),
            full_ack_delivered_to: vec!["devA".into()],
        };
        let mut b2 = b1.clone();
        b2.completed = true;
        assert_ne!(book_meta_canonical_str(&b1), book_meta_canonical_str(&b2));

        let mut remote_new = WireBookMeta::from(&b2);
        remote_new.cover_hash = Some("newCov".into());
        remote_new.cover_hlc = Hlc {
            wall: 3000,
            counter: 0,
            node: "devA".into(),
        };
        remote_new.delete_state = Some(DeleteState {
            proposed_by: "devA".into(),
            proposed_at: 4000,
            cancelled_at: 3000,
            acked_by: vec!["devA".into()],
            confirmed_by: vec![],
        });
        let outcome = merge_remote_book_meta(Some(&b1), &remote_new, "gw", 4100, true);
        assert!(outcome.book.completed);
        assert!(outcome.book.full_ack_delivered_to.is_empty());
        assert_eq!(outcome.book.cover_hash.as_deref(), Some("newCov"));
        assert_eq!(outcome.book.cover_file_hash.as_deref(), Some("oldCov"));
        b1.completed = true;
        assert_eq!(
            book_meta_canonical_str(&b1),
            book_meta_canonical_str(&b2)
        );
    }
}
