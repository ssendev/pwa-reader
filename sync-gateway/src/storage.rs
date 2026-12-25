use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use directories::BaseDirs;
use iroh::SecretKey;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::model::{
    BookRecord, BookmarkRecord, DeleteState, DeviceRecord, DeviceSettingsRecord, FontRecord,
    GroupConfigRecord, Hlc, PositionRecord, ThemeRecord, normalize_delete_state, now_ms,
};

pub const STATE_SCHEMA_VERSION: u32 = 2;

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayState {
    #[serde(default)]
    pub schema_version: u32,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub devices: HashMap<String, DeviceRecord>,
    #[serde(default)]
    pub books: HashMap<String, BookRecord>,
    #[serde(default)]
    pub positions: HashMap<String, PositionRecord>,
    #[serde(default)]
    pub bookmarks: HashMap<String, BookmarkRecord>,
    #[serde(default)]
    pub themes: HashMap<String, ThemeRecord>,
    #[serde(default)]
    pub fonts: HashMap<String, FontRecord>,
    #[serde(default)]
    pub device_settings: HashMap<String, DeviceSettingsRecord>,
    #[serde(default)]
    pub group_config: Option<GroupConfigRecord>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub peer_available_files: HashMap<String, HashSet<String>>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub peer_local_files_hash: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub peer_last_remote_seq: HashMap<String, u64>,
}

pub struct Store {
    data_dir: PathBuf,
    state: GatewayState,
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

        let state_path = data_dir.join("state.json");
        let mut state: GatewayState = if state_path.exists() {
            let raw = std::fs::read_to_string(&state_path)
                .with_context(|| format!("Failed to read {}", state_path.display()))?;
            let val: Value = serde_json::from_str(&raw)
                .with_context(|| format!("Failed to parse {}", state_path.display()))?;
            let ver = val
                .get("schemaVersion")
                .and_then(|v| v.as_u64())
                .unwrap_or(1) as u32;
            if ver < STATE_SCHEMA_VERSION {
                migrate_v1_state(&val)
            } else {
                serde_json::from_value(val)
                    .with_context(|| format!("Failed to decode v2 {}", state_path.display()))?
            }
        } else {
            GatewayState {
                schema_version: STATE_SCHEMA_VERSION,
                ..Default::default()
            }
        };

        state.schema_version = STATE_SCHEMA_VERSION;

        if let Some(name) = device_name_override {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                state.device_name = trimmed.to_string();
            }
        }
        if state.device_name.is_empty() {
            let host = std::env::var("HOSTNAME")
                .or_else(|_| std::fs::read_to_string("/etc/hostname").map(|s| s.trim().to_string()))
                .unwrap_or_default();
            state.device_name = if host.is_empty() {
                "EbookReader Gateway".to_string()
            } else {
                format!("Gateway ({host})")
            };
        }

        // Reconcile has_file with actual files on disk
        for (hash, book) in &mut state.books {
            let exists = data_dir.join("books").join(hash).is_file();
            if book.has_file != exists {
                book.has_file = exists;
            }
        }

        let store = Self { data_dir, state };
        store.save_state()?;
        Ok(store)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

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

    pub fn save_state(&self) -> Result<()> {
        let state_path = self.data_dir.join("state.json");
        let tmp_path = self.data_dir.join("state.json.tmp");
        let json = serde_json::to_vec_pretty(&self.state)?;
        std::fs::write(&tmp_path, json)?;
        std::fs::rename(&tmp_path, &state_path)?;
        Ok(())
    }

    pub fn device_name(&self) -> &str {
        &self.state.device_name
    }

    pub fn state(&self) -> &GatewayState {
        &self.state
    }

    pub fn state_mut(&mut self) -> &mut GatewayState {
        &mut self.state
    }

    pub fn book_path(&self, content_hash: &str) -> Result<PathBuf> {
        validate_hash(content_hash)?;
        Ok(self.data_dir.join("books").join(content_hash))
    }

    pub fn book_part_path(&self, content_hash: &str) -> Result<PathBuf> {
        validate_hash(content_hash)?;
        Ok(self.data_dir.join("books").join(format!("{content_hash}.part")))
    }

    pub fn cover_path(&self, content_hash: &str) -> Result<PathBuf> {
        validate_hash(content_hash)?;
        Ok(self.data_dir.join("covers").join(content_hash))
    }

    pub fn font_path(&self, blob_hash: &str) -> Result<PathBuf> {
        validate_hash(blob_hash)?;
        Ok(self.data_dir.join("fonts").join(blob_hash))
    }

    pub fn has_cover_on_disk(&self, content_hash: &str) -> bool {
        self.cover_path(content_hash)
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
        Ok(())
    }

    pub fn write_cover_file(&self, content_hash: &str, bytes: &[u8]) -> Result<()> {
        let path = self.cover_path(content_hash)?;
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(&tmp, &path)?;
        Ok(())
    }

    pub fn read_cover_file(&self, content_hash: &str) -> Result<Vec<u8>> {
        let path = self.cover_path(content_hash)?;
        std::fs::read(&path).with_context(|| format!("Failed to read cover {}", path.display()))
    }

    pub fn delete_cover_file(&self, content_hash: &str) -> Result<()> {
        let path = self.cover_path(content_hash)?;
        if path.exists() {
            std::fs::remove_file(&path)?;
        }
        Ok(())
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
        self.state
            .books
            .values()
            .filter(|b| b.has_file && !b.hidden_locally)
            .map(|b| b.content_hash.clone())
            .collect()
    }
}

/// Losslessly migrate a v1 `state.json` (peers + books with nested deviceStates/bookmarks)
/// into the normalized v2 `GatewayState`.
fn migrate_v1_state(val: &Value) -> GatewayState {
    let now = now_ms();
    let mut state = GatewayState {
        schema_version: STATE_SCHEMA_VERSION,
        device_name: val
            .get("deviceName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        ..Default::default()
    };

    let mut peer_colors: HashMap<String, String> = HashMap::new();

    // 1. Migrate books -> books + positions + bookmarks
    if let Some(books_obj) = val.get("books").and_then(|v| v.as_object()) {
        for (hash, b) in books_obj {
            let content_hash = b
                .get("contentHash")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(hash)
                .to_string();

            if let Some(ds_obj) = b.get("deviceStates").and_then(|v| v.as_object()) {
                for (dev_id, st) in ds_obj {
                    let cfi = st.get("cfi").and_then(|v| v.as_str()).unwrap_or("");
                    if cfi.is_empty() {
                        continue;
                    }
                    if let Some(c) = st.get("deviceColor").and_then(|v| v.as_str()) {
                        if !c.is_empty() {
                            peer_colors
                                .entry(dev_id.clone())
                                .or_insert_with(|| c.to_string());
                        }
                    }
                    let read_at = st.get("updatedAt").and_then(|v| v.as_u64()).unwrap_or(now);
                    let hlc: Hlc = st
                        .get("hlc")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or(Hlc {
                            wall: read_at,
                            counter: 0,
                            node: dev_id.clone(),
                        });
                    let pos = PositionRecord {
                        content_hash: content_hash.clone(),
                        device_id: dev_id.clone(),
                        cfi: cfi.to_string(),
                        top_line_cfi: st
                            .get("topLineCfi")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                        fraction: st.get("fraction").and_then(|v| v.as_f64()).unwrap_or(0.0),
                        chapter: st
                            .get("chapter")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        location_label: st
                            .get("locationLabel")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        read_at,
                        hlc,
                    };
                    state.positions.insert(pos.key(), pos);
                }
            }

            // Bookmarks + tombstones
            let mut bm_map: HashMap<String, BookmarkRecord> = HashMap::new();
            if let Some(arr) = b.get("bookmarks").and_then(|v| v.as_array()) {
                for bm in arr {
                    let cfi = bm.get("cfi").and_then(|v| v.as_str()).unwrap_or("");
                    if cfi.is_empty() {
                        continue;
                    }
                    let ts = bm.get("createdAt").and_then(|v| v.as_u64()).unwrap_or(now);
                    bm_map.insert(
                        cfi.to_string(),
                        BookmarkRecord {
                            content_hash: content_hash.clone(),
                            cfi: cfi.to_string(),
                            label: bm
                                .get("label")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            chapter: bm
                                .get("chapter")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            fraction: bm.get("fraction").and_then(|v| v.as_f64()).unwrap_or(0.0),
                            created_at: ts,
                            hlc: Hlc {
                                wall: ts,
                                counter: 0,
                                node: "migrated".to_string(),
                            },
                            deleted: false,
                        },
                    );
                }
            }
            if let Some(tomb_obj) = b.get("bookmarkTombstones").and_then(|v| v.as_object()) {
                for (cfi, ts_val) in tomb_obj {
                    let del_ts = ts_val.as_u64().unwrap_or(0);
                    if del_ts == 0 {
                        continue;
                    }
                    let should_del = bm_map
                        .get(cfi)
                        .map(|e| del_ts >= e.created_at)
                        .unwrap_or(true);
                    if should_del {
                        let existing = bm_map.get(cfi);
                        bm_map.insert(
                            cfi.clone(),
                            BookmarkRecord {
                                content_hash: content_hash.clone(),
                                cfi: cfi.clone(),
                                label: existing.map(|e| e.label.clone()).unwrap_or_default(),
                                chapter: existing.map(|e| e.chapter.clone()).unwrap_or_default(),
                                fraction: existing.map(|e| e.fraction).unwrap_or(0.0),
                                created_at: existing.map(|e| e.created_at).unwrap_or(del_ts),
                                hlc: Hlc {
                                    wall: del_ts,
                                    counter: 0,
                                    node: "migrated".to_string(),
                                },
                                deleted: true,
                            },
                        );
                    }
                }
            }
            for (_, rec) in bm_map {
                state.bookmarks.insert(rec.key(), rec);
            }

            let added_at = b.get("addedAt").and_then(|v| v.as_u64()).unwrap_or(now);
            let meta_ts = b.get("metaUpdatedAt").and_then(|v| v.as_u64()).unwrap_or(added_at);
            let comp_ts = b.get("completedUpdatedAt").and_then(|v| v.as_u64()).unwrap_or(0);
            let cov_ts = b.get("coverUpdatedAt").and_then(|v| v.as_u64()).unwrap_or(0);
            let proposed_at = b
                .get("deleteProposal")
                .and_then(|p| p.get("proposedAt"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let proposed_by = b
                .get("deleteProposal")
                .and_then(|p| p.get("deviceId"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let cancelled_at = b.get("deleteCancelledAt").and_then(|v| v.as_u64()).unwrap_or(0);
            let mut acked_by = Vec::new();
            if proposed_at > 0 {
                if let Some(acks) = b.get("deleteAckedBy").and_then(|v| v.as_object()) {
                    for (id, ts_v) in acks {
                        if ts_v.as_u64().unwrap_or(0) >= proposed_at {
                            acked_by.push(id.clone());
                        }
                    }
                }
            }
            let delete_state = normalize_delete_state(Some(&DeleteState {
                proposed_by,
                proposed_at,
                cancelled_at,
                acked_by,
            }));

            let dismissed: HashMap<String, u64> = b
                .get("dismissedDeleteProposals")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();

            let book = BookRecord {
                content_hash: content_hash.clone(),
                title: b
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Untitled")
                    .to_string(),
                author: b
                    .get("author")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                file_name: b
                    .get("fileName")
                    .and_then(|v| v.as_str())
                    .unwrap_or("book.epub")
                    .to_string(),
                file_size: b.get("fileSize").and_then(|v| v.as_u64()).unwrap_or(0),
                mime_type: b
                    .get("mimeType")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                added_at,
                meta_hlc: Hlc {
                    wall: meta_ts,
                    counter: 0,
                    node: "migrated".to_string(),
                },
                completed: b.get("completed").and_then(|v| v.as_bool()).unwrap_or(false),
                completed_hlc: Hlc {
                    wall: comp_ts,
                    counter: 0,
                    node: if comp_ts > 0 {
                        "migrated".to_string()
                    } else {
                        String::new()
                    },
                },
                cover_hash: b
                    .get("coverHash")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                cover_hlc: Hlc {
                    wall: cov_ts,
                    counter: 0,
                    node: if cov_ts > 0 {
                        "migrated".to_string()
                    } else {
                        String::new()
                    },
                },
                delete_state,
                cover_mime_type: b
                    .get("coverMimeType")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                has_file: b.get("hasFile").and_then(|v| v.as_bool()).unwrap_or(false),
                hidden_locally: b
                    .get("hiddenLocally")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                dismissed_delete_proposals: dismissed,
            };
            state.books.insert(content_hash, book);
        }
    }

    // 2. Migrate peers -> devices
    if let Some(peers_obj) = val.get("peers").and_then(|v| v.as_object()) {
        for (pid, p) in peers_obj {
            let device_id = p
                .get("endpointId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(pid)
                .to_string();
            let added_at = p.get("addedAt").and_then(|v| v.as_u64()).unwrap_or(0);
            let removed_at = p.get("removedAt").and_then(|v| v.as_u64()).unwrap_or(0);
            let last_seen_at = p.get("lastSeenAt").and_then(|v| v.as_u64()).unwrap_or(0);
            let dev = DeviceRecord {
                device_id: device_id.clone(),
                added_at,
                removed_at,
                name: p
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Paired Device")
                    .to_string(),
                color: peer_colors.get(&device_id).cloned().unwrap_or_default(),
                profile_hlc: Hlc {
                    wall: added_at.max(1),
                    counter: 0,
                    node: device_id.clone(),
                },
                relay_url: p
                    .get("relayUrl")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                relay_updated_at: last_seen_at.max(added_at),
                is_gateway: p.get("isGateway").and_then(|v| v.as_bool()).unwrap_or(false),
                last_seen_at,
            };
            state.devices.insert(device_id, dev);
        }
    }

    state
}

fn validate_hash(hash: &str) -> Result<()> {
    if hash.is_empty() || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("Invalid hash: {hash}");
    }
    Ok(())
}
