use std::collections::HashMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use directories::BaseDirs;
use iroh::SecretKey;
use rand::RngCore;
use serde::{Deserialize, Serialize};

use crate::model::{BookRecord, PeerRecord};

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayState {
    pub device_name: String,
    #[serde(default)]
    pub peers: HashMap<String, PeerRecord>,
    #[serde(default)]
    pub books: HashMap<String, BookRecord>,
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

        let state_path = data_dir.join("state.json");
        let mut state: GatewayState = if state_path.exists() {
            let raw = std::fs::read_to_string(&state_path)
                .with_context(|| format!("Failed to read {}", state_path.display()))?;
            serde_json::from_str(&raw)
                .with_context(|| format!("Failed to parse {}", state_path.display()))?
        } else {
            GatewayState::default()
        };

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

    pub fn has_cover_on_disk(&self, content_hash: &str) -> bool {
        self.cover_path(content_hash)
            .map(|p| p.is_file())
            .unwrap_or(false)
    }

    pub fn write_book_file(&self, content_hash: &str, bytes: &[u8]) -> Result<()> {
        let path = self.book_path(content_hash)?;
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(&tmp, &path)?;
        Ok(())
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

    pub fn local_file_hashes(&self) -> Vec<String> {
        self.state
            .books
            .values()
            .filter(|b| b.has_file && !b.hidden_locally)
            .map(|b| b.content_hash.clone())
            .collect()
    }
}

fn validate_hash(hash: &str) -> Result<()> {
    if hash.is_empty() || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("Invalid contentHash: {hash}");
    }
    Ok(())
}
