//! Keynest / 牢坚果 local vault, schema v7. A random 256-bit Vault Key protects the
//! payload. A brand-new vault is passwordless by default: a random device-local
//! token (stored in the device preferences) wraps that key in an AEAD
//! `local_unlock` slot. Password protection is an explicit opt-in that replaces
//! the local slot with a single Argon2id-wrapped master key slot. v1–v6
//! envelopes are migrated atomically after successful authentication.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use argon2::Argon2;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::{
    generator::{fill_os_random, PatternOptions},
    sync::{Peer, RecordKind, SyncMeta, SyncRecord},
    work::{
        self, MaterialLocation, MaterialMode, MaterialRef, Note, NoteInput, Task, TaskInput,
        WorkspaceView,
    },
};

const SCHEMA: u32 = 7;
const V6_SCHEMA: u32 = 6;
const V5_SCHEMA: u32 = 5;
const V4_SCHEMA: u32 = 4;
const V3_SCHEMA: u32 = 3;
const V2_SCHEMA: u32 = 2;
const LEGACY_SCHEMA: u32 = 1;
const KDF_MEMORY: u32 = 64 * 1024;
const KDF_TIME: u32 = 3;
const MIN_MASTER: usize = 8;
const MAX_PASSWORD: usize = 128;
const MAX_HINT: usize = 80;
const MAX_RECORDS: usize = 20_000;
const LOCKED: &str = "已锁定，请先解锁保险库";
const CORRUPT: &str = "保险库文件已损坏或被修改，请从备份恢复";
const LOCAL_SLOT_MISSING: &str = "本机免密凭证缺失，请重新启用密码保护或从备份恢复";
const LOCAL_SLOT_INVALID: &str = "本机免密凭证已失效，请重新启用密码保护或从备份恢复";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Kdf {
    algorithm: String,
    memory_kib: u32,
    iterations: u32,
    salt: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeySlot {
    kdf: Kdf,
    nonce: String,
    wrapped_key: String,
}
impl Drop for KeySlot {
    fn drop(&mut self) {
        self.wrapped_key.zeroize();
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Envelope {
    schema: u32,
    // Schema 7: the single optional password slot. `None` together with a
    // `local_unlock` slot means "no password required on this device".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    master: Option<KeySlot>,
    // Optional device-local slot: a random token kept in this device's settings
    // wraps the same Vault Key while the vault is passwordless.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    local_unlock: Option<LocalUnlockSlot>,
    // Deliberately public vault metadata: must be readable before unlocking.
    // Never put the password itself in a hint; validate_password_hint guards it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    master_hint: Option<String>,
    // Legacy schema 2–6 only: the removed separate access password slot/hint.
    // Read while migrating, never written to a schema 7 envelope.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    access: Option<KeySlot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    access_hint: Option<String>,
    #[serde(default)]
    nonce: String,
    #[serde(default)]
    ciphertext: String,
    // Only for decoding legacy schema v1 files; a v1 file is migrated at unlock.
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "kdf")]
    legacy_kdf: Option<Kdf>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalUnlockSlot {
    nonce: String,
    wrapped_key: String,
}

impl Drop for LocalUnlockSlot {
    fn drop(&mut self) {
        self.wrapped_key.zeroize();
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryInput {
    pub account: String,
    pub password: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub hint: String,
}

impl<'de> Deserialize<'de> for EntryInput {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire {
            account: String,
            password: String,
            #[serde(default)]
            url: String,
            #[serde(default)]
            notes: String,
            #[serde(default)]
            hint: String,
        }
        let w = Wire::deserialize(deserializer)?;
        Ok(EntryInput {
            account: w.account,
            password: w.password,
            url: w.url,
            notes: w.notes,
            hint: w.hint,
        })
    }
}

impl Drop for EntryInput {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub account: String,
    pub password: String,
    pub url: String,
    pub notes: String,
    #[serde(default)]
    pub hint: String,
    pub created_at: u64,
    pub updated_at: u64,
}

impl<'de> Deserialize<'de> for Entry {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct WireEntry {
            id: String,
            account: String,
            password: String,
            url: String,
            notes: String,
            #[serde(default)]
            hint: String,
            created_at: u64,
            updated_at: u64,
        }
        let w = WireEntry::deserialize(deserializer)?;
        Ok(Entry {
            id: w.id,
            account: w.account,
            password: w.password,
            url: w.url,
            notes: w.notes,
            hint: w.hint,
            created_at: w.created_at,
            updated_at: w.updated_at,
        })
    }
}
impl Drop for Entry {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}

#[derive(Clone, Serialize, Deserialize, Debug)]
struct LegacyMasterCheck {
    kdf: Kdf,
    hash: String,
}
#[derive(Clone, Serialize, Deserialize)]
struct VaultData {
    entries: Vec<Entry>,
    #[serde(default)]
    tasks: Vec<Task>,
    #[serde(default)]
    notes: Vec<Note>,
    /// Local-only material mount points. Never serialized into SyncRecord.
    #[serde(default)]
    material_locations: BTreeMap<String, MaterialLocation>,
    /// Device-local generator conventions. Encrypted in the payload but never
    /// copied into sync snapshots; merging preserves this device's list.
    #[serde(default)]
    remembered_patterns: Vec<RememberedPattern>,
    #[serde(default)]
    sync: SyncMeta,
    #[serde(default)]
    legacy_master: Option<LegacyMasterCheck>,
}

#[derive(Serialize)]
struct PlainRef<'a> {
    data: &'a VaultData,
    #[serde(rename = "masterCheck")]
    master_check: &'a str,
}

struct Opened {
    data: VaultData,
    vault_key: Zeroizing<[u8; 32]>,
    /// Present when the file on disk was upgraded to schema 7 and must be
    /// atomically rewritten after the old credential authenticated the data.
    migrated: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockResult {
    pub entries: Vec<Entry>,
    pub path: String,
    pub password_protected: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasswordHints {
    pub master_hint: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionResult {
    pub path: String,
    pub updated_at: u64,
}

/// A named, deterministic pattern the user chose to remember. Prefixes and
/// endings are treated as local conventions and never sent to LAN peers.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RememberedPattern {
    pub id: String,
    pub name: String,
    pub options: PatternOptions,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RememberedPatternInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub options: PatternOptions,
}

const MAX_REMEMBERED_PATTERNS: usize = 100;

enum Session {
    Uninitialized,
    Locked,
    Unlocked {
        vault_key: Zeroizing<[u8; 32]>,
        data: VaultData,
        saved: Vec<u8>,
    },
}

impl Session {
    fn is_unlocked(&self) -> bool {
        matches!(self, Self::Unlocked { .. })
    }
    fn vault_key(&self) -> Result<&[u8; 32], String> {
        match self {
            Self::Unlocked { vault_key, .. } => Ok(vault_key),
            _ => Err(LOCKED.into()),
        }
    }
    fn data(&self) -> Result<&VaultData, String> {
        match self {
            Self::Unlocked { data, .. } => Ok(data),
            _ => Err(LOCKED.into()),
        }
    }
    fn saved(&self) -> Result<Vec<u8>, String> {
        match self {
            Self::Unlocked { saved, .. } => Ok(saved.clone()),
            _ => Err(LOCKED.into()),
        }
    }
    /// Authorize a sensitive settings change with the single master password.
    /// The session must already be unlocked by that password.
    fn check_master_authorization(&self, candidate: &str) -> Result<(), String> {
        let Self::Unlocked { .. } = self else {
            return Err(LOCKED.into());
        };
        let envelope = saved_envelope(self)?;
        if envelope.master.is_none() {
            return Err("当前未开启密码保护，无需验证主密码".into());
        }
        validate_master_slot(&envelope, candidate)
    }
}

pub struct VaultStore {
    path: Arc<Mutex<PathBuf>>,
    session: Arc<Mutex<Session>>,
    io_lock: Arc<Mutex<()>>,
    write_lock: Arc<Mutex<()>>,
    fixed_path: bool,
    access_configured: Arc<Mutex<Option<bool>>>,
}

impl VaultStore {
    pub fn new(path: PathBuf, fixed_path: bool) -> Self {
        Self {
            path: Arc::new(Mutex::new(path)),
            session: Arc::new(Mutex::new(Session::Uninitialized)),
            io_lock: Arc::new(Mutex::new(())),
            write_lock: Arc::new(Mutex::new(())),
            fixed_path,
            access_configured: Arc::new(Mutex::new(None)),
        }
    }
    pub fn clone_handle(&self) -> Self {
        Self {
            path: self.path.clone(),
            session: self.session.clone(),
            io_lock: self.io_lock.clone(),
            write_lock: self.write_lock.clone(),
            fixed_path: self.fixed_path,
            access_configured: self.access_configured.clone(),
        }
    }
    pub fn peer(&self, id: &str) -> Result<Option<crate::sync::Peer>, String> {
        Ok(self.session().data()?.sync.peers.get(id).cloned())
    }
    pub fn path(&self) -> PathBuf {
        self.path.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    pub fn path_label(&self) -> String {
        self.path().to_string_lossy().into_owned()
    }
    fn session(&self) -> MutexGuard<'_, Session> {
        self.session.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn io(&self) -> MutexGuard<'_, ()> {
        self.io_lock.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn access_flag(&self) -> MutexGuard<'_, Option<bool>> {
        self.access_configured
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    pub fn is_uninitialized(&self) -> bool {
        let _io = self.io();
        let path = self.path();
        !path.exists() && !recovery_pending(&path)
    }

    pub fn status(&self) -> Result<Value, String> {
        let _io = self.io();
        let session = self.session();
        let path = self.path();
        let pending = recovery_pending(&path);
        let envelope = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Envelope>(&bytes).ok());
        let hints = envelope
            .as_ref()
            .map(hints_from_envelope)
            .unwrap_or_default();
        Ok(json!({
            "initialized": path.exists() || pending,
            "unlocked": session.is_unlocked(),
            "path": path.to_string_lossy(),
            "recoveryPending": pending,
            "schema": envelope.as_ref().map(|e| e.schema),
            "hasPasswordSlot": envelope.as_ref().is_some_and(|e| e.master.is_some()),
            "hasLocalSlot": envelope.as_ref().is_some_and(|e| e.local_unlock.is_some()),
            "passwordProtected": envelope.as_ref().is_some_and(|e| e.schema == SCHEMA && e.master.is_some()),
            "hints": hints,
        }))
    }

    pub fn switch_path(
        &self,
        path: PathBuf,
        remember: impl FnOnce(&Path) -> Result<(), String>,
    ) -> Result<Value, String> {
        if self.fixed_path {
            return Err("数据位置由启动参数固定".into());
        }
        let io = self.io();
        let mut session = self.session();
        if session.is_unlocked() {
            return Err("请先锁定保险库，再切换数据文件".into());
        }
        remember(&path)?;
        *session = Session::Uninitialized;
        *self.access_flag() = None;
        *self.path.lock().unwrap_or_else(|e| e.into_inner()) = path;
        drop(session);
        drop(io);
        self.status()
    }

    pub fn recover(&self) -> Result<Value, String> {
        let io = self.io();
        let mut session = self.session();
        if session.is_unlocked() {
            return Err("请先锁定保险库，再恢复备份".into());
        }
        let path = self.path();
        if path.exists() && !path.is_file() {
            return Err("数据路径不是普通文件".into());
        }
        if !recovery_pending(&path) {
            return Err("没有可恢复的备份".into());
        }
        let backup = backup_path(&path).ok_or("无效的数据位置")?;
        let temp = staging_path(&path).ok_or("无效的数据位置")?;
        let path_valid = path.is_file() && structurally_valid(&path);
        let backup_valid = backup.is_file() && structurally_valid(&backup);
        let temp_valid = temp.is_file() && structurally_valid(&temp);
        if path.exists() && path_valid {
            // The current revision was committed. Stale rollback files are not
            // promoted: the fully written current vault takes precedence.
            remove_if_exists(&backup).map_err(|e| io_error(e, "清理上一版备份"))?;
            remove_if_exists(&temp).map_err(|e| io_error(e, "清理回滚临时文件"))?;
        } else if path.exists() {
            if !backup_valid {
                return Err("当前保险库已损坏，且没有可用的上一版备份".into());
            }
            let damaged = quarantine_path(&path)?;
            fs::rename(&path, &damaged).map_err(|e| io_error(e, "保留损坏的保险库"))?;
            if let Err(e) = fs::rename(&backup, &path) {
                let _ = fs::rename(&damaged, &path);
                return Err(io_error(e, "恢复备份"));
            }
            remove_if_exists(&temp).map_err(|e| io_error(e, "清理回滚临时文件"))?;
        } else if backup_valid {
            // Interrupted between moving the old revision aside and installing
            // the new one: restore the last committed backup.
            fs::rename(&backup, &path).map_err(|e| io_error(e, "恢复备份"))?;
            remove_if_exists(&temp).map_err(|e| io_error(e, "清理回滚临时文件"))?;
        } else if temp_valid {
            fs::rename(&temp, &path).map_err(|e| io_error(e, "恢复保险库"))?;
        } else {
            return Err("没有可恢复的有效备份".into());
        }
        *session = Session::Locked;
        *self.access_flag() = None;
        drop(session);
        drop(io);
        self.status()
    }

    fn empty_data() -> VaultData {
        VaultData {
            entries: vec![],
            tasks: vec![],
            notes: vec![],
            material_locations: BTreeMap::new(),
            remembered_patterns: vec![],
            sync: SyncMeta::new(),
            legacy_master: None,
        }
    }

    /// Default for a brand-new vault: no password at all. The caller supplies a
    /// 256-bit random device token; it is wrapped into the vault's local slot
    /// and kept in the device preferences so opening the app needs no input.
    pub fn create_passwordless(&self, token: &[u8; 32]) -> Result<UnlockResult, String> {
        let _io = self.io();
        let mut session = self.session();
        let path = self.path();
        if path.exists() || recovery_pending(&path) {
            return Err("保险库已存在，或检测到未完成的写入，请先恢复".into());
        }
        let mut vault_key = Zeroizing::new([0u8; 32]);
        fill_os_random(&mut *vault_key)?;
        let data = Self::empty_data();
        let encoded = seal_new_passwordless(&data, &vault_key, token)?;
        write_exact(&path, encoded.as_bytes())?;
        *session = Session::Unlocked {
            vault_key,
            data,
            saved: encoded.into_bytes(),
        };
        *self.access_flag() = Some(false);
        Ok(UnlockResult {
            entries: vec![],
            path: path.to_string_lossy().into_owned(),
            password_protected: false,
        })
    }

    /// Create a vault that is protected by a single master password from the
    /// start. Used by migrations/tests; the normal UI creates a passwordless
    /// vault first and enables protection explicitly from settings.
    pub fn create_protected(&self, master: &str) -> Result<UnlockResult, String> {
        let _io = self.io();
        let mut session = self.session();
        let path = self.path();
        if path.exists() || recovery_pending(&path) {
            return Err("保险库已存在，或检测到未完成的写入，请先恢复".into());
        }
        validate_master(master)?;
        let mut vault_key = Zeroizing::new([0u8; 32]);
        fill_os_random(&mut *vault_key)?;
        let data = Self::empty_data();
        let encoded = seal_new_protected(&data, &vault_key, master)?;
        write_exact(&path, encoded.as_bytes())?;
        *session = Session::Unlocked {
            vault_key,
            data,
            saved: encoded.into_bytes(),
        };
        *self.access_flag() = Some(true);
        Ok(UnlockResult {
            entries: vec![],
            path: path.to_string_lossy().into_owned(),
            password_protected: true,
        })
    }

    pub fn unlock(&self, password: &str) -> Result<UnlockResult, String> {
        let _io = self.io();
        let mut session = self.session();
        let bytes = fs::read(self.path()).map_err(|e| io_error(e, "读取保险库"))?;
        let opened = open_file(&bytes, password)?;
        if let Some(encoded) = &opened.migrated {
            // Migrate only after the old key authenticated the data. Keep the
            // usual atomic replacement and its recoverable previous revision.
            write_verified_update(&self.path(), encoded.as_bytes(), &bytes)?;
        }
        let entries = opened.data.entries.clone();
        *self.access_flag() = Some(true);
        let saved = opened.migrated.map(String::into_bytes).unwrap_or(bytes);
        *session = Session::Unlocked {
            vault_key: opened.vault_key,
            data: opened.data,
            saved,
        };
        Ok(UnlockResult {
            entries,
            path: self.path_label(),
            password_protected: true,
        })
    }

    /// Auto-unlock with the device-local random token that wraps the Vault Key
    /// while the vault is passwordless. Legacy 0.5/0.6 "免密模式" vaults that
    /// still carry a password slot are upgraded to a pure schema 7 passwordless
    /// envelope here, dropping every old password slot.
    pub fn unlock_local(&self, token_b64: &str) -> Result<UnlockResult, String> {
        let _io = self.io();
        let mut session = self.session();
        let bytes = fs::read(self.path()).map_err(|e| io_error(e, "读取保险库"))?;
        let envelope: Envelope = serde_json::from_slice(&bytes).map_err(|_| CORRUPT.to_string())?;
        if !matches!(envelope.schema, SCHEMA | V6_SCHEMA | V5_SCHEMA) {
            return Err("此保险库尚未配置本机免密凭证，请输入主密码解锁".into());
        }
        let slot = envelope.local_unlock.as_ref().ok_or(LOCAL_SLOT_MISSING)?;
        let token_vec = Zeroizing::new(
            STANDARD
                .decode(token_b64)
                .map_err(|_| LOCAL_SLOT_INVALID.to_string())?,
        );
        let token: [u8; 32] = token_vec
            .as_slice()
            .try_into()
            .map_err(|_| LOCAL_SLOT_INVALID.to_string())?;
        let vault_key = unwrap_local_unlock(slot, &token)?;
        let mut data = decode_payload(&envelope, &vault_key)?;
        let saved = if envelope.schema == SCHEMA {
            bytes
        } else {
            data.legacy_master = None;
            let upgraded = Envelope {
                schema: SCHEMA,
                master: None,
                local_unlock: envelope.local_unlock.clone(),
                master_hint: None,
                access: None,
                access_hint: None,
                nonce: String::new(),
                ciphertext: String::new(),
                legacy_kdf: None,
            };
            let encoded = seal_envelope(&upgraded, &data, &vault_key)?;
            write_verified_update(&self.path(), encoded.as_bytes(), &bytes)?;
            encoded.into_bytes()
        };
        let entries = data.entries.clone();
        *self.access_flag() = Some(false);
        *session = Session::Unlocked {
            vault_key,
            data,
            saved,
        };
        Ok(UnlockResult {
            entries,
            path: self.path_label(),
            password_protected: false,
        })
    }

    /// Explicitly turn on password protection for a passwordless vault. After
    /// this succeeds only the new single master password opens the vault; the
    /// caller clears the stale device token from its preferences.
    pub fn enable_password(&self, master: &str) -> Result<(), String> {
        let _io = self.io();
        validate_master(master)?;
        let mut session = self.session();
        let mut data = session.data()?.clone();
        let vault_key = Zeroizing::new(*session.vault_key()?);
        let mut envelope = saved_envelope(&session)?;
        if envelope.schema != SCHEMA {
            return Err("请先完成保险库升级后再开启密码保护".into());
        }
        if envelope.master.is_some() || envelope.local_unlock.is_none() {
            return Err("密码保护已经开启；如需更改请使用“修改主密码”".into());
        }
        data.legacy_master = None;
        envelope.master = Some(make_slot(master, &vault_key)?);
        envelope.local_unlock = None;
        envelope.access = None;
        envelope.access_hint = None;
        envelope.master_hint = None;
        let encoded = seal_envelope(&envelope, &data, &vault_key)?;
        write_verified_update(&self.path(), encoded.as_bytes(), &session.saved()?)?;
        if let Session::Unlocked {
            saved, data: slot, ..
        } = &mut *session
        {
            *slot = data;
            *saved = encoded.into_bytes();
        }
        *self.access_flag() = Some(true);
        Ok(())
    }

    /// Turn password protection off after confirming the current master
    /// password. The caller persists `token` for this device first; both the
    /// master slot and its public hint are removed from the envelope.
    pub fn disable_password(&self, master: &str, token: &[u8; 32]) -> Result<(), String> {
        let _io = self.io();
        let mut session = self.session();
        let mut envelope = saved_envelope(&session)?;
        if envelope.schema != SCHEMA {
            return Err("请先完成保险库升级后再调整密码保护".into());
        }
        if envelope.master.is_none() {
            return Err("当前未开启密码保护".into());
        }
        session.check_master_authorization(master)?;
        let mut data = session.data()?.clone();
        let vault_key = Zeroizing::new(*session.vault_key()?);
        data.legacy_master = None;
        envelope.local_unlock = Some(make_local_unlock_slot(token, &vault_key)?);
        envelope.master = None;
        envelope.master_hint = None;
        envelope.access = None;
        envelope.access_hint = None;
        let encoded = seal_envelope(&envelope, &data, &vault_key)?;
        write_verified_update(&self.path(), encoded.as_bytes(), &session.saved()?)?;
        if let Session::Unlocked {
            saved, data: slot, ..
        } = &mut *session
        {
            *slot = data;
            *saved = encoded.into_bytes();
        }
        *self.access_flag() = Some(false);
        Ok(())
    }

    /// Return true only if this call actually locked an open session, so the
    /// desktop layer can notify the view without emitting redundant events.
    pub fn lock_if_unlocked(&self) -> bool {
        let mut session = self.session();
        if session.is_unlocked() {
            *session = Session::Locked;
            true
        } else {
            false
        }
    }

    pub fn lock(&self) {
        self.lock_if_unlocked();
    }

    /// Replace the master key slot; the random Vault Key is unchanged. The old
    /// public reminder is cleared because it may describe the previous password.
    pub fn change_master(&self, current: &str, next: &str) -> Result<RevisionResult, String> {
        let _io = self.io();
        validate_master(next)?;
        let mut session = self.session();
        if next == current {
            return Err("新主密码不能与当前主密码相同".into());
        }
        let vault_key = Zeroizing::new(*session.vault_key()?);
        let mut envelope = saved_envelope(&session)?;
        if envelope.schema != SCHEMA {
            return Err("请先完成保险库升级后再修改主密码".into());
        }
        if envelope.master.is_none() {
            return Err("当前未开启密码保护，无需修改主密码".into());
        }
        session.check_master_authorization(current)?;
        envelope.master = Some(make_slot(next, &vault_key)?);
        envelope.local_unlock = None;
        envelope.master_hint = None;
        envelope.access = None;
        envelope.access_hint = None;
        let mut updated_data = session.data()?.clone();
        updated_data.legacy_master = None;
        let encoded = seal_envelope(&envelope, &updated_data, &vault_key)?;
        write_verified_update(&self.path(), encoded.as_bytes(), &session.saved()?)?;
        if let Session::Unlocked { saved, data, .. } = &mut *session {
            *data = updated_data;
            *saved = encoded.into_bytes();
        }
        Ok(RevisionResult {
            path: self.path_label(),
            updated_at: now(),
        })
    }

    /// Replace the public master-password reminder after master authorization.
    /// Hints are stored unencrypted in the envelope by design (so they can be
    /// shown on the unlock screen), limited to 80 characters, and must not
    /// contain the master password itself.
    pub fn set_password_hints(
        &self,
        master: &str,
        master_hint: Option<&str>,
    ) -> Result<PasswordHints, String> {
        let _io = self.io();
        let mut session = self.session();
        if !session.is_unlocked() {
            return Err(LOCKED.into());
        }
        let vault_key = Zeroizing::new(*session.vault_key()?);
        let mut envelope = saved_envelope(&session)?;
        if envelope.schema != SCHEMA {
            return Err("请先完成保险库升级后再设置密码提示".into());
        }
        if envelope.master.is_none() {
            return Err("开启密码保护后才能设置密码提示".into());
        }
        session.check_master_authorization(master)?;
        envelope.master_hint = normalize_password_hint(master_hint, &[master])?;
        envelope.access = None;
        envelope.access_hint = None;
        let data = session.data()?.clone();
        let encoded = seal_envelope(&envelope, &data, &vault_key)?;
        write_verified_update(&self.path(), encoded.as_bytes(), &session.saved()?)?;
        if let Session::Unlocked { saved, .. } = &mut *session {
            *saved = encoded.into_bytes();
        }
        Ok(hints_from_envelope(&envelope))
    }

    pub fn create_entry(&self, input: EntryInput) -> Result<Entry, String> {
        self.create_entry_at(input, None)
    }

    pub fn create_entry_at(&self, input: EntryInput, at: Option<u64>) -> Result<Entry, String> {
        let _io = self.io();
        let mut session = self.session();
        validate_entry(&input)?;
        let mut data = session.data()?.clone();
        if data.entries.len() >= MAX_RECORDS {
            return Err("保险库已达到最大记录数量".into());
        }
        let at = at.unwrap_or_else(now);
        let hint =
            normalize_password_hint(Some(&input.hint), &[&input.password])?.unwrap_or_default();
        let entry = Entry {
            id: Uuid::new_v4().to_string(),
            account: input.account.trim().to_owned(),
            password: input.password.to_owned(),
            url: input.url.trim().to_owned(),
            notes: input.notes.trim().replace("\r\n", "\n"),
            hint,
            created_at: at,
            updated_at: at,
        };
        data.entries.push(entry.clone());
        let identity = ensure_identity(&mut data);
        let clock = bump_clock(&mut data);
        data.sync.records.insert(
            entry.id.clone(),
            crate::sync::RecordMeta {
                kind: RecordKind::Entry,
                version: [(identity, clock)].into_iter().collect(),
                deleted: false,
                conflict_of: None,
                created_by: data.sync.device_id.clone(),
            },
        );
        self.commit(&mut session, &data)?;
        Ok(entry)
    }

    pub fn update_entry(&self, id: &str, input: EntryInput) -> Result<Entry, String> {
        self.update_entry_at(id, input, None)
    }

    pub fn update_entry_at(
        &self,
        id: &str,
        input: EntryInput,
        at: Option<u64>,
    ) -> Result<Entry, String> {
        let _io = self.io();
        let mut session = self.session();
        validate_entry(&input)?;
        let mut data = session.data()?.clone();
        let entry = data
            .entries
            .iter_mut()
            .find(|e| e.id == id)
            .ok_or("账户不存在或已被删除")?;
        if data.sync.records.get(id).is_some_and(|m| m.deleted) {
            return Err("账户不存在或已被删除".into());
        }
        entry.account = input.account.trim().to_owned();
        entry.password = input.password.to_owned();
        entry.url = input.url.trim().to_owned();
        entry.notes = input.notes.trim().replace("\r\n", "\n");
        entry.hint =
            normalize_password_hint(Some(&input.hint), &[&input.password])?.unwrap_or_default();
        entry.updated_at = at.unwrap_or_else(now);
        let result = entry.clone();
        let device = ensure_identity(&mut data);
        let clock = bump_clock(&mut data);
        let meta = data.sync.records.entry(id.to_owned()).or_default();
        meta.version.insert(device, clock);
        meta.deleted = false;
        if meta.created_by.is_empty() {
            meta.created_by = data.sync.device_id.clone();
        }
        self.commit(&mut session, &data)?;
        Ok(result)
    }

    pub fn delete_entry(&self, id: &str) -> Result<(), String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        if !data.entries.iter().any(|e| e.id == id)
            || data.sync.records.get(id).is_some_and(|m| m.deleted)
        {
            return Err("账户不存在或已被删除".into());
        }
        data.entries.retain(|e| e.id != id);
        let device = ensure_identity(&mut data);
        let clock = bump_clock(&mut data);
        let meta = data.sync.records.entry(id.to_owned()).or_default();
        meta.version.insert(device, clock);
        meta.deleted = true;
        self.commit(&mut session, &data)
    }

    fn commit(&self, session: &mut Session, data: &VaultData) -> Result<(), String> {
        let _write = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        validate_vault_data(data)?;
        let data = VaultData {
            entries: data.entries.clone(),
            tasks: data.tasks.clone(),
            notes: data.notes.clone(),
            material_locations: data.material_locations.clone(),
            remembered_patterns: data.remembered_patterns.clone(),
            sync: sanitize_meta(&data.sync)?,
            legacy_master: data.legacy_master.clone(),
        };
        let envelope = saved_envelope(session)?;
        let vk = Zeroizing::new(*session.vault_key()?);
        let encoded = seal_envelope(&envelope, &data, &vk)?;
        write_verified_update(&self.path(), encoded.as_bytes(), &session.saved()?)?;
        if let Session::Unlocked {
            data: slot, saved, ..
        } = session
        {
            *slot = data;
            *saved = encoded.into_bytes();
        }
        Ok(())
    }
}

impl VaultStore {
    // ---- Sync repository methods. All mutate the encrypted vault in-place. ----
    pub fn ensure_sync_identity(&self, name: &str) -> Result<(String, String), String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        identity(&mut data);
        data.sync.device_name = clean_name(name)?;
        self.commit(&mut session, &data)?;
        Ok((data.sync.vault_id.clone(), data.sync.device_id.clone()))
    }
    pub fn sync_identity(&self) -> Result<(String, String), String> {
        let session = self.session();
        let data = session.data()?;
        if data.sync.vault_id.is_empty() || data.sync.device_id.is_empty() {
            return Err(LOCKED.into());
        }
        Ok((data.sync.vault_id.clone(), data.sync.device_id.clone()))
    }
    pub fn sync_view(&self) -> Result<crate::sync::SyncView, String> {
        let session = self.session();
        let data = session.data()?;
        let peers = data
            .sync
            .peers
            .values()
            .map(|p| crate::sync::PeerView {
                device_id: p.device_id.clone(),
                name: p.name.clone(),
                last_sync: p.last_sync,
                online: false,
                address: p.address.clone(),
            })
            .collect();
        let conflicts = data
            .entries
            .iter()
            .map(|e| &e.id)
            .chain(data.tasks.iter().map(|t| &t.id))
            .chain(data.notes.iter().map(|n| &n.id))
            .filter(|id| {
                data.sync
                    .records
                    .get(*id)
                    .and_then(|m| m.conflict_of.as_ref())
                    .is_some()
            })
            .count();
        Ok(crate::sync::SyncView {
            device_id: data.sync.device_id.clone(),
            device_name: data.sync.device_name.clone(),
            vault_id: data.sync.vault_id.clone(),
            peers,
            listening: false,
            port: None,
            addresses: vec![],
            conflicts,
        })
    }
    pub fn rename_device(&self, name: &str) -> Result<(), String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        identity(&mut data);
        data.sync.device_name = clean_name(name)?;
        self.commit(&mut session, &data)
    }
    /// Adopt the vault identifier issued by the inviting device. This is only
    /// permitted for an unpaired vault; existing history remains versioned and
    /// is merged into the shared vault on first sync.
    pub fn adopt_vault_identity(&self, vault_id: &str) -> Result<bool, String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        identity(&mut data);
        if data.sync.vault_id == vault_id {
            return Ok(false);
        }
        if !data.sync.peers.is_empty() {
            return Err("当前保险库已配对设备，不能加入另一个同步组；请先移除已有配对".into());
        }
        if vault_id.is_empty() || vault_id.len() > 80 || data.sync.vault_id.is_empty() {
            return Err("同步组标识无效".into());
        }
        data.sync.vault_id = vault_id.to_string();
        self.commit(&mut session, &data)?;
        Ok(true)
    }

    /// Return the currently unlocked entries to the in-process UI. This is
    /// never a network response and never bypasses the unlock check.
    pub fn entries(&self) -> Result<Vec<Entry>, String> {
        let session = self.session();
        let data = session.data()?;
        Ok(data.entries.clone())
    }

    /// Re-read a concurrently updated local vault after a successful native
    /// sync task. If the file is unchanged, returns in-memory entries without
    /// any Argon2 work. A changed file must already be a valid encrypted vault.
    pub fn reload_if_changed(&self) -> Result<Vec<Entry>, String> {
        let _io = self.io();
        let mut session = self.session();
        let bytes = fs::read(self.path()).map_err(|e| io_error(e, "读取保险库"))?;
        let entries = match &*session {
            Session::Unlocked { saved, data, .. } if saved == &bytes => data.entries.clone(),
            Session::Unlocked { vault_key, .. } => {
                let vk = Zeroizing::new(**vault_key);
                let envelope: Envelope =
                    serde_json::from_slice(&bytes).map_err(|_| CORRUPT.to_string())?;
                let data = decode_payload(&envelope, &vk)?;
                if let Session::Unlocked {
                    data: latest,
                    saved,
                    ..
                } = &mut *session
                {
                    *latest = data.clone();
                    *saved = bytes;
                }
                data.entries
            }
            _ => return Err(LOCKED.into()),
        };
        Ok(entries)
    }
    pub fn sync_snapshot(&self) -> Result<Vec<SyncRecord>, String> {
        let session = self.session();
        let data = session.data()?;
        Ok(snapshot(data))
    }
    pub fn register_peer(&self, peer: Peer) -> Result<(), String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        identity(&mut data);
        let peer_name = clean_name(&peer.name)?;
        crate::sync::validate_peer(&peer)?;
        let mut peer = peer;
        peer.name = peer_name;
        if peer.device_id == data.sync.device_id {
            return Err("不能与自己配对".into());
        }
        data.sync.peers.insert(peer.device_id.clone(), peer);
        self.commit(&mut session, &data)
    }
    pub fn remove_peer(&self, device_id: &str) -> Result<(), String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        if data.sync.peers.remove(device_id).is_none() {
            return Err("设备配对不存在或已移除".into());
        }
        self.commit(&mut session, &data)
    }
    pub fn mark_synced(&self, device_id: &str) -> Result<(), String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        let Some(peer) = data.sync.peers.get_mut(device_id) else {
            return Ok(());
        };
        peer.last_sync = Some(now());
        self.commit(&mut session, &data)
    }
    pub fn sync_context(
        &self,
        peer_id: Option<&str>,
    ) -> Result<crate::sync::ClientContext, String> {
        let data = self.session().data()?.clone();
        let peer = match peer_id {
            Some(id) => data
                .sync
                .peers
                .get(id)
                .ok_or("尚未与该设备配对，或配对已被移除")?,
            None => data
                .sync
                .peers
                .values()
                .max_by_key(|p| p.last_sync.unwrap_or(0))
                .ok_or("还没有配对设备，请先扫描或粘贴邀请")?,
        };
        crate::sync::ClientContext::new(
            Arc::new(self.clone_handle()),
            data.sync.vault_id.clone(),
            data.sync.device_id.clone(),
            data.sync.device_name.clone(),
            peer.device_id.clone(),
            &peer.key,
            peer.name.clone(),
        )
    }
    /// Check whether this vault can join the given sync group before any
    /// pairing data is sent. Does not commit or mutate the local vault.
    pub fn ensure_can_adopt_vault(&self, target_vault_id: &str) -> Result<(), String> {
        if target_vault_id.is_empty() || target_vault_id.len() > 80 {
            return Err("同步组标识无效".into());
        }
        let session = self.session();
        let data = session.data()?;
        if data.sync.vault_id != target_vault_id && !data.sync.peers.is_empty() {
            return Err("当前保险库已配对设备，不能加入另一个同步组；请先移除已有配对".into());
        }
        Ok(())
    }
    /// Make a pairing context for a new group without committing the new group
    /// ID yet. Adoption happens only after the authenticated invite exchange.
    pub fn pairing_context(
        &self,
        name: &str,
        target_vault_id: &str,
    ) -> Result<crate::sync::PairContext, String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        identity(&mut data);
        let name = clean_name(name)?;
        data.sync.device_name = name.clone();
        self.commit(&mut session, &data)?;
        Ok(crate::sync::PairContext::new(
            Arc::new(self.clone_handle()),
            target_vault_id.to_string(),
            data.sync.device_id.clone(),
            name,
        ))
    }
    pub fn merge_records(
        &self,
        records: &[SyncRecord],
        _remote_device: &str,
    ) -> Result<MergeStats, String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        identity(&mut data);
        let stats = merge_into(&mut data, records, false)?;
        if stats.changed > 0 {
            self.commit(&mut session, &data)?;
        }
        Ok(stats)
    }
    pub fn merge_records_serialized(
        &self,
        records: &[SyncRecord],
    ) -> Result<(Vec<SyncRecord>, MergeStats), String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        identity(&mut data);
        let stats = merge_into(&mut data, records, true)?;
        if stats.changed > 0 {
            self.commit(&mut session, &data)?;
        }
        Ok((snapshot(&data), stats))
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeStats {
    pub changed: usize,
    pub conflicts: usize,
}

fn identity(data: &mut VaultData) -> bool {
    let mut changed = false;
    if data.sync.vault_id.is_empty() {
        data.sync.vault_id = Uuid::new_v4().to_string();
        changed = true;
    }
    if data.sync.device_id.is_empty() {
        data.sync.device_id = Uuid::new_v4().to_string();
        changed = true;
    }
    let device = data.sync.device_id.clone();
    for e in &data.entries {
        let m = data.sync.records.entry(e.id.clone()).or_default();
        m.kind = RecordKind::Entry;
        if m.version.is_empty() {
            m.version.insert(device.clone(), 1);
            changed = true;
        }
    }
    for t in &data.tasks {
        let m = data.sync.records.entry(t.id.clone()).or_default();
        m.kind = RecordKind::Task;
        if m.version.is_empty() {
            m.version.insert(device.clone(), 1);
            changed = true;
        }
    }
    for n in &data.notes {
        let m = data.sync.records.entry(n.id.clone()).or_default();
        m.kind = RecordKind::Note;
        if m.version.is_empty() {
            m.version.insert(device.clone(), 1);
            changed = true;
        }
    }
    changed
}
fn ensure_identity(data: &mut VaultData) -> String {
    identity(data);
    data.sync.device_id.clone()
}
fn bump_clock(data: &mut VaultData) -> u64 {
    let max_seen = data
        .sync
        .records
        .values()
        .flat_map(|m| m.version.values())
        .copied()
        .max()
        .unwrap_or(0);
    data.sync.clock = data.sync.clock.max(max_seen).saturating_add(1);
    data.sync.clock
}
fn clean_name(name: &str) -> Result<String, String> {
    let s = name.trim();
    if s.is_empty() || s.chars().count() > 40 || s.chars().any(char::is_control) {
        return Err("设备名称需为 1–40 个字符".into());
    }
    Ok(s.to_string())
}
fn sanitize_meta(meta: &SyncMeta) -> Result<SyncMeta, String> {
    meta.validate()?;
    // Tombstones are durable versioned records: never prune deleted IDs here.
    Ok(meta.clone())
}
fn validate_meta(meta: &SyncMeta) -> Result<(), String> {
    meta.validate()
}

pub(crate) struct MergePlan {
    pub changed: usize,
    pub conflicts: usize,
}

/// Merge incoming records against the current in-memory snapshot. Incoming
/// concurrent versions are never silently dropped: a deterministic conflict
/// copy is derived from the canonical pair of versions and contents. Host
/// merges return the complete converged snapshot for the client to apply.
fn merge_into(
    data: &mut VaultData,
    incoming: &[SyncRecord],
    serialize_mode: bool,
) -> Result<MergeStats, String> {
    let _ = serialize_mode;
    if incoming.len() > 30_000 {
        return Err("远端记录数量超出限制".into());
    }
    let mut seen = HashSet::new();
    let current = snapshot(data);
    let current_ids: HashSet<String> = current.iter().map(|r| r.id.clone()).collect();
    let mut map: HashMap<String, SyncRecord> =
        current.into_iter().map(|r| (r.id.clone(), r)).collect();
    let mut conflicts = 0usize;
    let mut changed = 0usize;
    for rec in incoming {
        rec.validate()?;
        if !seen.insert(rec.id.clone()) {
            return Err("远端同步快照包含重复记录".into());
        }
        let Some(local) = map.get(&rec.id).cloned() else {
            // `map` already contains every visible local record and tombstone.
            // An unknown incoming id is therefore new on this replica.
            map.insert(rec.id.clone(), rec.clone());
            changed += 1;
            continue;
        };
        if local.kind != rec.kind {
            return Err("远端记录类型与本机同 ID 记录不一致".into());
        }
        match compare_versions(&local.version, &rec.version) {
            VersionOrder::Equal => { /* idempotent retry or identical tombstone */ }
            VersionOrder::RemoteDominates => {
                if local.deleted != rec.deleted || record_hash(&local) != record_hash(&rec) {
                    changed += 1;
                }
                map.insert(rec.id.clone(), rec.clone());
            }
            VersionOrder::LocalDominates => {}
            VersionOrder::Concurrent => {
                let joined = join_versions(&local.version, &rec.version);
                if local.deleted && rec.deleted {
                    let mut merged = rec.clone();
                    merged.version = joined.clone();
                    map.insert(rec.id.clone(), merged);
                    continue;
                }
                let local_wins = if local.deleted {
                    true
                } else if rec.deleted {
                    false
                } else {
                    let lv = dominant_component(&local.version);
                    let rv = dominant_component(&rec.version);
                    let lh = record_hash(&local);
                    let rh = record_hash(&rec);
                    (lv, local.updated_at(), lh.as_str()) >= (rv, rec.updated_at(), rh.as_str())
                };
                let winner = if local_wins {
                    local.clone()
                } else {
                    rec.clone()
                };
                let loser = if local_wins {
                    rec.clone()
                } else {
                    local.clone()
                };
                let mut winner_record = winner;
                winner_record.version = joined.clone();
                winner_record.id = local.id.clone();
                map.insert(local.id.clone(), winner_record);
                if !loser.deleted {
                    // Deterministic conflict id from original id, both vectors
                    // and the losing canonical content; independent of which
                    // replica performed this merge.
                    let mut version_strings = vec![
                        local
                            .version
                            .iter()
                            .map(|(d, c)| format!("{d}={c}"))
                            .collect::<Vec<_>>()
                            .join(","),
                        rec.version
                            .iter()
                            .map(|(d, c)| format!("{d}={c}"))
                            .collect::<Vec<_>>()
                            .join(","),
                    ];
                    version_strings.sort();
                    let seed = format!(
                        "{}:{}:{}:{}:{}",
                        record_kind_tag(local.kind),
                        local.id,
                        version_strings[0],
                        version_strings[1],
                        record_hash(&loser)
                    );
                    let conflict_id = format!("conflict-{}", &hex_digest(seed.as_bytes())[..24]);
                    if !map.contains_key(&conflict_id) {
                        if let Some(rec_copy) =
                            conflict_copy(&loser, &local.id, &joined, &conflict_id)
                        {
                            map.insert(conflict_id, rec_copy);
                            changed += 1;
                        }
                    }
                }
                conflicts += 1;
            }
        }
    }
    let old_ids: HashSet<String> = data
        .entries
        .iter()
        .map(|e| e.id.clone())
        .chain(data.tasks.iter().map(|t| t.id.clone()))
        .chain(data.notes.iter().map(|n| n.id.clone()))
        .collect();
    let mut entries: Vec<Entry> = Vec::new();
    let mut tasks: Vec<Task> = Vec::new();
    let mut notes: Vec<Note> = Vec::new();
    for rec in map.values().filter(|r| !r.deleted) {
        match rec.kind {
            RecordKind::Entry => {
                if let Some(entry) = &rec.entry {
                    entries.push(entry.clone());
                }
            }
            RecordKind::Task => {
                if let Some(task) = &rec.task {
                    tasks.push(task.clone());
                }
            }
            RecordKind::Note => {
                if let Some(note) = &rec.note {
                    notes.push(note.clone());
                }
            }
        }
    }
    if entries.len() + tasks.len() + notes.len() > MAX_RECORDS {
        return Err("同步后记录数量超出保险库上限".into());
    }
    let order = |a: u64, b: u64, ai: &str, bi: &str| b.cmp(&a).then_with(|| ai.cmp(bi));
    entries.sort_by(|a, b| order(a.created_at, b.created_at, &a.id, &b.id));
    tasks.sort_by(|a, b| order(a.created_at, b.created_at, &a.id, &b.id));
    notes.sort_by(|a, b| order(a.created_at, b.created_at, &a.id, &b.id));
    for entry in &entries {
        validate_remote_entry(entry, &entry.id)?;
    }
    for task in &tasks {
        work::validate_task(task)?;
    }
    for note in &notes {
        work::validate_note(note)?;
    }
    let new_ids: HashSet<String> = entries
        .iter()
        .map(|e| e.id.clone())
        .chain(tasks.iter().map(|t| t.id.clone()))
        .chain(notes.iter().map(|n| n.id.clone()))
        .collect();
    let metadata_changed = map
        .iter()
        .any(|(id, rec)| data.sync.records.get(id) != Some(&rec.meta()))
        || current_ids.iter().any(|id| !map.contains_key(id));
    let mut records = BTreeMap::new();
    for (id, rec) in &map {
        records.insert(id.clone(), rec.meta());
    }
    let max_incoming_clock = incoming
        .iter()
        .flat_map(|r| r.version.values().copied())
        .max()
        .unwrap_or(0);
    let records_changed = changed > 0 || conflicts > 0 || metadata_changed || new_ids != old_ids;
    if records_changed {
        data.entries = entries;
        data.tasks = tasks;
        data.notes = notes;
        data.sync.records = records;
        data.sync.clock = data.sync.clock.max(max_incoming_clock);
        prune_material_locations(data);
    }
    Ok(MergeStats {
        changed: changed.max(if records_changed { 1 } else { 0 }),
        conflicts,
    })
}
fn record_kind_tag(kind: RecordKind) -> &'static str {
    match kind {
        RecordKind::Entry => "entry",
        RecordKind::Task => "task",
        RecordKind::Note => "note",
    }
}
/// Hash only synced content, never local paths, versions or creator metadata.
fn record_hash(record: &SyncRecord) -> String {
    let mut bytes = Vec::new();
    bytes.extend(record_kind_tag(record.kind).as_bytes());
    bytes.push(0);
    match record.kind {
        RecordKind::Entry => {
            if record.deleted {
                bytes.extend(b"tombstone");
            } else if let Some(entry) = &record.entry {
                bytes.extend(serde_json::to_vec(entry).unwrap_or_default());
            }
        }
        RecordKind::Task => {
            if record.deleted {
                bytes.extend(b"tombstone");
            } else if let Some(task) = &record.task {
                bytes.extend(serde_json::to_vec(task).unwrap_or_default());
            }
        }
        RecordKind::Note => {
            if record.deleted {
                bytes.extend(b"tombstone");
            } else if let Some(note) = &record.note {
                bytes.extend(serde_json::to_vec(note).unwrap_or_default());
            }
        }
    }
    hex_digest(&bytes)
}
fn suffix_title(original: &str, max: usize, suffix: &str) -> String {
    let content_max = max.saturating_sub(suffix.chars().count());
    format!(
        "{}{suffix}",
        original.chars().take(content_max).collect::<String>()
    )
}
fn conflict_copy(
    loser: &SyncRecord,
    original_id: &str,
    joined: &BTreeMap<String, u64>,
    conflict_id: &str,
) -> Option<SyncRecord> {
    let suffix = " · 冲突副本";
    match loser.kind {
        RecordKind::Entry => {
            let mut entry = loser.entry.clone()?;
            entry.account = suffix_title(&entry.account, 256, suffix);
            entry.id = conflict_id.to_owned();
            Some(SyncRecord {
                id: conflict_id.to_owned(),
                kind: RecordKind::Entry,
                version: joined.clone(),
                deleted: false,
                conflict_of: Some(original_id.to_owned()),
                created_by: "conflict".into(),
                entry: Some(entry),
                task: None,
                note: None,
            })
        }
        RecordKind::Task => {
            let mut task = loser.task.clone()?;
            task.title = suffix_title(&task.title, work::TASK_TITLE_MAX, suffix);
            task.id = conflict_id.to_owned();
            Some(SyncRecord {
                id: conflict_id.to_owned(),
                kind: RecordKind::Task,
                version: joined.clone(),
                deleted: false,
                conflict_of: Some(original_id.to_owned()),
                created_by: "conflict".into(),
                entry: None,
                task: Some(task),
                note: None,
            })
        }
        RecordKind::Note => {
            let mut note = loser.note.clone()?;
            note.title = suffix_title(&note.title, work::NOTE_TITLE_MAX, suffix);
            note.id = conflict_id.to_owned();
            Some(SyncRecord {
                id: conflict_id.to_owned(),
                kind: RecordKind::Note,
                version: joined.clone(),
                deleted: false,
                conflict_of: Some(original_id.to_owned()),
                created_by: "conflict".into(),
                entry: None,
                task: None,
                note: Some(note),
            })
        }
    }
}
fn prune_material_locations(data: &mut VaultData) {
    let referenced: HashSet<&str> = data
        .tasks
        .iter()
        .flat_map(|t| t.materials.iter().map(|m| m.id.as_str()))
        .chain(
            data.notes
                .iter()
                .flat_map(|n| n.materials.iter().map(|m| m.id.as_str())),
        )
        .collect();
    data.material_locations
        .retain(|id, _| referenced.contains(id.as_str()));
}
impl SyncRecord {
    fn updated_at(&self) -> u64 {
        match self.kind {
            RecordKind::Entry => self.entry.as_ref().map_or(0, |e| e.updated_at),
            RecordKind::Task => self.task.as_ref().map_or(0, |t| t.updated_at),
            RecordKind::Note => self.note.as_ref().map_or(0, |n| n.updated_at),
        }
    }
}
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum VersionOrder {
    Equal,
    LocalDominates,
    RemoteDominates,
    Concurrent,
}
fn compare_versions(local: &BTreeMap<String, u64>, remote: &BTreeMap<String, u64>) -> VersionOrder {
    let mut greater = false;
    let mut less = false;
    let mut keys: HashSet<&String> = local.keys().collect();
    keys.extend(remote.keys());
    for k in keys {
        let a = local.get(k).copied().unwrap_or(0);
        let b = remote.get(k).copied().unwrap_or(0);
        if a > b {
            greater = true;
        }
        if b > a {
            less = true;
        }
    }
    match (greater, less) {
        (false, false) => VersionOrder::Equal,
        (true, false) => VersionOrder::LocalDominates,
        (false, true) => VersionOrder::RemoteDominates,
        (true, true) => VersionOrder::Concurrent,
    }
}
fn join_versions(a: &BTreeMap<String, u64>, b: &BTreeMap<String, u64>) -> BTreeMap<String, u64> {
    let mut out = a.clone();
    for (k, v) in b {
        let e = out.entry(k.clone()).or_default();
        *e = (*e).max(*v);
    }
    out
}
fn dominant_component(v: &BTreeMap<String, u64>) -> (u64, String) {
    v.iter()
        .map(|(d, c)| (*c, d.clone()))
        .max()
        .unwrap_or_default()
}
fn hex_digest(data: &[u8]) -> String {
    // Domain-separated SHA-256 is enough for deterministic conflict IDs;
    // never used for password hashing or secrecy.
    let mut h = Sha256::new();
    h.update(b"keynest-sync-conflict\0");
    h.update(data);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}
fn snapshot(data: &VaultData) -> Vec<SyncRecord> {
    let mut out: Vec<SyncRecord> = data
        .sync
        .records
        .iter()
        .filter_map(|(id, m)| {
            if m.deleted {
                return Some(SyncRecord::from_meta(id, m, None, None, None));
            }
            match m.kind {
                RecordKind::Entry => data
                    .entries
                    .iter()
                    .find(|e| &e.id == id)
                    .map(|e| SyncRecord::from_meta(id, m, Some(e), None, None)),
                RecordKind::Task => data
                    .tasks
                    .iter()
                    .find(|t| &t.id == id)
                    .map(|t| SyncRecord::from_meta(id, m, None, Some(t), None)),
                RecordKind::Note => data
                    .notes
                    .iter()
                    .find(|n| &n.id == id)
                    .map(|n| SyncRecord::from_meta(id, m, None, None, Some(n))),
            }
        })
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn validate_remote_entry(entry: &Entry, id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 100
        || entry.id != id
        || entry.created_at == 0
        || entry.updated_at == 0
        || entry.updated_at < entry.created_at
    {
        return Err("远端账户记录的标识或时间无效".into());
    }
    let input = EntryInput {
        account: entry.account.trim().to_owned(),
        password: entry.password.clone(),
        url: entry.url.trim().to_owned(),
        notes: entry.notes.trim().replace("\r\n", "\n"),
        hint: entry.hint.trim().to_owned(),
    };
    validate_entry(&input)?;
    if input.account != entry.account
        || input.url != entry.url
        || input.notes != entry.notes
        || input.hint != entry.hint
    {
        return Err("远端账户记录不是规范化格式".into());
    }
    Ok(())
}

fn normalize_password_hint(hint: Option<&str>, secrets: &[&str]) -> Result<Option<String>, String> {
    let hint = hint.unwrap_or("").trim();
    if hint.is_empty() {
        return Ok(None);
    }
    if hint.chars().count() > MAX_HINT {
        return Err(format!(
            "密码提示不能超过 {MAX_HINT} 个字符，简短提醒即可，不要填写密码"
        ));
    }
    if hint.chars().any(char::is_control) {
        return Err("密码提示不能包含换行或控制字符".into());
    }
    let lower_hint = hint.to_lowercase();
    for secret in secrets {
        let lower_secret = secret.trim().to_lowercase();
        if !lower_secret.is_empty()
            && (lower_hint.contains(&lower_secret) || lower_secret.contains(&lower_hint))
        {
            return Err("密码提示不能包含密码本身或与密码雷同，请只写帮助回忆的线索".into());
        }
    }
    Ok(Some(hint.to_owned()))
}

fn validate_entry(entry: &EntryInput) -> Result<(), String> {
    let account = entry.account.trim();
    if account.is_empty() {
        return Err("请填写账户名（用户名或邮箱）".into());
    }
    if account.chars().count() > 256 || account.chars().any(char::is_control) {
        return Err("账户名不能超过 256 个字符，也不能包含换行或控制字符".into());
    }
    if entry.password.is_empty() {
        return Err("密码不能为空，可使用密码生成器".into());
    }
    if entry.password.chars().count() > MAX_PASSWORD {
        return Err("密码不能超过 128 个字符".into());
    }
    if entry.password.chars().any(char::is_control) {
        return Err("密码不能包含换行或控制字符".into());
    }
    if entry.url.chars().count() > 2048 || entry.url.chars().any(|c| c.is_control() && c != '\t') {
        return Err("网址不能超过 2048 个字符，也不能包含换行或控制字符".into());
    }
    if entry.notes.chars().count() > 10_000 {
        return Err("备注不能超过 10,000 个字符".into());
    }
    normalize_password_hint(Some(&entry.hint), &[&entry.password])?;
    Ok(())
}

fn validate_master(password: &str) -> Result<(), String> {
    if !(MIN_MASTER..=MAX_PASSWORD).contains(&password.chars().count()) {
        return Err("主密码需为 8–128 个字符，推荐使用三个以上随机词组成的短语".into());
    }
    if password.chars().any(char::is_control) {
        return Err("密码不能包含控制字符".into());
    }
    Ok(())
}

fn encode_kdf(salt: &[u8; 16]) -> Kdf {
    Kdf {
        algorithm: "argon2id13".into(),
        memory_kib: KDF_MEMORY,
        iterations: KDF_TIME,
        salt: STANDARD.encode(salt),
    }
}

fn derive_key(secret: &str, kdf: &Kdf) -> Result<[u8; 32], String> {
    if kdf.algorithm != "argon2id13" || kdf.memory_kib != KDF_MEMORY || kdf.iterations != KDF_TIME {
        return Err("不支持的密钥派生参数，请升级应用后再试".into());
    }
    let salt = Zeroizing::new(
        STANDARD
            .decode(&kdf.salt)
            .map_err(|_| "密钥派生参数无效".to_string())?,
    );
    if salt.len() != 16 {
        return Err("密钥派生参数无效".into());
    }
    let params = argon2::Params::new(kdf.memory_kib, kdf.iterations, 1, Some(32))
        .map_err(|_| "无法初始化密钥派生".to_string())?;
    let mut key = [0; 32];
    Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params)
        .hash_password_into(secret.as_bytes(), &salt, &mut key)
        .map_err(|_| "无法派生密钥".to_string())?;
    Ok(key)
}

fn envelope_aad(kdf: &Kdf, nonce: &[u8; 12]) -> Result<Vec<u8>, String> {
    if kdf.algorithm != "argon2id13" || kdf.memory_kib != KDF_MEMORY || kdf.iterations != KDF_TIME {
        return Err("不支持的密钥派生参数，请升级应用后再试".into());
    }
    let salt = Zeroizing::new(
        STANDARD
            .decode(&kdf.salt)
            .map_err(|_| "密钥派生参数无效".to_string())?,
    );
    let mut aad = b"keynest-v1\0".to_vec();
    aad.extend(&kdf.memory_kib.to_le_bytes());
    aad.extend(&kdf.iterations.to_le_bytes());
    aad.extend(salt.as_slice());
    aad.extend(nonce);
    Ok(aad)
}

fn payload_key(vault_key: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>, String> {
    let mut out = Zeroizing::new([0_u8; 32]);
    use hmac::Mac as _;
    let mut hmac_state = <hmac::Hmac<Sha256> as hmac::Mac>::new_from_slice(vault_key)
        .map_err(|_| "无法初始化加密".to_string())?;
    hmac_state.update(b"keynest-vault-v2\0payload\0");
    let digest = hmac_state.finalize().into_bytes();
    if digest.len() != 32 {
        return Err("KDF 输出长度无效".into());
    }
    out.copy_from_slice(&digest);
    Ok(out)
}

fn slot_aad(kdf: &Kdf, nonce: &[u8; 12], purpose: &[u8]) -> Result<Vec<u8>, String> {
    let salt = Zeroizing::new(
        STANDARD
            .decode(&kdf.salt)
            .map_err(|_| "密钥派生参数无效".to_string())?,
    );
    if kdf.algorithm != "argon2id13"
        || kdf.memory_kib != KDF_MEMORY
        || kdf.iterations != KDF_TIME
        || salt.len() != 16
    {
        return Err("不支持的密钥派生参数，请升级应用后再试".into());
    }
    let mut aad = b"keynest-v2\0slot\0".to_vec();
    aad.extend(purpose);
    aad.extend(&[0]);
    aad.extend(&kdf.memory_kib.to_le_bytes());
    aad.extend(&kdf.iterations.to_le_bytes());
    aad.extend(salt.as_slice());
    aad.extend(nonce);
    Ok(aad)
}
fn make_slot(secret: &str, vault_key: &[u8; 32]) -> Result<KeySlot, String> {
    let mut salt = [0; 16];
    fill_os_random(&mut salt)?;
    let mut nonce = [0; 12];
    fill_os_random(&mut nonce)?;
    let kdf = encode_kdf(&salt);
    let kek = Zeroizing::new(derive_key(secret, &kdf)?);
    let wrapped = Aes256Gcm::new_from_slice(kek.as_ref())
        .map_err(|_| "无法初始化密钥包装".to_string())?
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &vault_key[..],
                aad: &slot_aad(&kdf, &nonce, b"kek")?,
            },
        )
        .map_err(|_| "无法包装保险库密钥".to_string())?;
    Ok(KeySlot {
        kdf,
        nonce: STANDARD.encode(nonce),
        wrapped_key: STANDARD.encode(wrapped),
    })
}
fn unwrap_slot(slot: &KeySlot, kek: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>, String> {
    let nonce_vec = Zeroizing::new(
        STANDARD
            .decode(&slot.nonce)
            .map_err(|_| CORRUPT.to_string())?,
    );
    let nonce: [u8; 12] = nonce_vec
        .as_slice()
        .try_into()
        .map_err(|_| CORRUPT.to_string())?;
    let wrapped = Zeroizing::new(
        STANDARD
            .decode(&slot.wrapped_key)
            .map_err(|_| CORRUPT.to_string())?,
    );
    if wrapped.len() != 48 {
        return Err(CORRUPT.into());
    }
    let plain = Zeroizing::new(
        Aes256Gcm::new_from_slice(kek)
            .map_err(|_| CORRUPT.to_string())?
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &wrapped,
                    aad: &slot_aad(&slot.kdf, &nonce, b"kek")?,
                },
            )
            .map_err(|_| "密码不正确".to_string())?,
    );
    let key: [u8; 32] = plain
        .as_slice()
        .try_into()
        .map_err(|_| CORRUPT.to_string())?;
    Ok(Zeroizing::new(key))
}
fn local_unlock_kek(token: &[u8; 32]) -> Zeroizing<[u8; 32]> {
    let mut hash = Sha256::new();
    hash.update(b"keynest-local-unlock-v1\0");
    hash.update(token);
    Zeroizing::new(hash.finalize().into())
}
fn local_unlock_aad(nonce: &[u8; 12]) -> Vec<u8> {
    let mut aad = b"keynest-local-unlock-v1\0wrapped-vault-key\0".to_vec();
    aad.extend(nonce);
    aad
}
fn make_local_unlock_slot(
    token: &[u8; 32],
    vault_key: &[u8; 32],
) -> Result<LocalUnlockSlot, String> {
    let mut nonce = [0u8; 12];
    fill_os_random(&mut nonce)?;
    let kek = local_unlock_kek(token);
    let wrapped = Aes256Gcm::new_from_slice(kek.as_ref())
        .map_err(|_| "无法初始化本机免密密钥包装".to_string())?
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &vault_key[..],
                aad: &local_unlock_aad(&nonce),
            },
        )
        .map_err(|_| "无法保存本机免密凭证".to_string())?;
    Ok(LocalUnlockSlot {
        nonce: STANDARD.encode(nonce),
        wrapped_key: STANDARD.encode(wrapped),
    })
}
fn unwrap_local_unlock(
    slot: &LocalUnlockSlot,
    token: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, String> {
    const INVALID: &str = "本机免密凭证已失效，请使用访问密码解锁";
    let nonce_vec = Zeroizing::new(
        STANDARD
            .decode(&slot.nonce)
            .map_err(|_| INVALID.to_string())?,
    );
    let nonce: [u8; 12] = nonce_vec
        .as_slice()
        .try_into()
        .map_err(|_| INVALID.to_string())?;
    let wrapped = Zeroizing::new(
        STANDARD
            .decode(&slot.wrapped_key)
            .map_err(|_| INVALID.to_string())?,
    );
    if wrapped.len() != 48 {
        return Err(INVALID.into());
    }
    let kek = local_unlock_kek(token);
    let plain = Zeroizing::new(
        Aes256Gcm::new_from_slice(kek.as_ref())
            .map_err(|_| INVALID.to_string())?
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &wrapped,
                    aad: &local_unlock_aad(&nonce),
                },
            )
            .map_err(|_| INVALID.to_string())?,
    );
    let key: [u8; 32] = plain
        .as_slice()
        .try_into()
        .map_err(|_| INVALID.to_string())?;
    Ok(Zeroizing::new(key))
}
fn slot_kdf_legacy(envelope: &Envelope) -> Result<&Kdf, String> {
    let slot = envelope.master.as_ref().ok_or("保险库缺少主密钥槽")?;
    if slot.nonce.len() == 16
        && slot.wrapped_key.len() >= 44
        && !slot.nonce.contains("/")
        && !slot.nonce.contains("+")
    {
        Ok(&slot.kdf)
    } else {
        Ok(&slot.kdf)
    }
}
fn validate_master_slot(envelope: &Envelope, secret: &str) -> Result<(), String> {
    if envelope.schema != SCHEMA {
        return Err("保险库版本不受支持".into());
    }
    let slot = envelope.master.as_ref().ok_or("保险库缺少主密钥槽")?;
    let kek = Zeroizing::new(derive_key(secret, &slot.kdf)?);
    unwrap_slot(slot, &kek).map(|_| ()).map_err(|e| {
        if e == "密码不正确" {
            "主密码不正确".into()
        } else {
            e
        }
    })
}
fn payload_aad(nonce: &[u8; 12]) -> Vec<u8> {
    let mut aad = b"keynest-v2\0payload\0".to_vec();
    aad.extend(nonce);
    aad
}
fn seal_envelope(
    envelope: &Envelope,
    data: &VaultData,
    vault_key: &[u8; 32],
) -> Result<String, String> {
    let mut nonce = [0u8; 12];
    fill_os_random(&mut nonce)?;
    let plain =
        Zeroizing::new(serde_json::to_vec(data).map_err(|_| "无法序列化保险库".to_string())?);
    let key = payload_key(vault_key)?;
    let ciphertext = Aes256Gcm::new_from_slice(key.as_ref())
        .map_err(|_| "无法初始化加密".to_string())?
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &plain,
                aad: &payload_aad(&nonce),
            },
        )
        .map_err(|_| "无法加密保险库".to_string())?;
    let mut out = envelope.clone();
    out.nonce = STANDARD.encode(nonce);
    out.ciphertext = STANDARD.encode(ciphertext);
    serde_json::to_string(&out).map_err(|_| "无法序列化密文".to_string())
}
fn seal_new_passwordless(
    data: &VaultData,
    vault_key: &[u8; 32],
    token: &[u8; 32],
) -> Result<String, String> {
    let envelope = Envelope {
        schema: SCHEMA,
        master: None,
        local_unlock: Some(make_local_unlock_slot(token, vault_key)?),
        master_hint: None,
        access: None,
        access_hint: None,
        nonce: String::new(),
        ciphertext: String::new(),
        legacy_kdf: None,
    };
    seal_envelope(&envelope, data, vault_key)
}
fn seal_new_protected(
    data: &VaultData,
    vault_key: &[u8; 32],
    master: &str,
) -> Result<String, String> {
    let envelope = Envelope {
        schema: SCHEMA,
        master: Some(make_slot(master, vault_key)?),
        local_unlock: None,
        master_hint: None,
        access: None,
        access_hint: None,
        nonce: String::new(),
        ciphertext: String::new(),
        legacy_kdf: None,
    };
    seal_envelope(&envelope, data, vault_key)
}
fn decode_payload(envelope: &Envelope, vault_key: &[u8; 32]) -> Result<VaultData, String> {
    if !matches!(
        envelope.schema,
        SCHEMA | V6_SCHEMA | V5_SCHEMA | V4_SCHEMA | V3_SCHEMA | V2_SCHEMA
    ) {
        return Err("保险库版本不受支持".into());
    }
    let nonce_vec = STANDARD
        .decode(&envelope.nonce)
        .map_err(|_| CORRUPT.to_string())?;
    let nonce: [u8; 12] = nonce_vec.try_into().map_err(|_| CORRUPT.to_string())?;
    let ciphertext = STANDARD
        .decode(&envelope.ciphertext)
        .map_err(|_| CORRUPT.to_string())?;
    if ciphertext.len() < 16 {
        return Err(CORRUPT.into());
    }
    let key = payload_key(vault_key)?;
    let cipher =
        Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| "无法初始化解密".to_string())?;
    let plain = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &ciphertext,
                    aad: &payload_aad(&nonce),
                },
            )
            .map_err(|_| CORRUPT.to_string())?,
    );
    let data: VaultData = serde_json::from_slice(&plain).map_err(|_| CORRUPT.to_string())?;
    validate_vault_data(&data)?;
    Ok(data)
}
fn decode_legacy(envelope: &Envelope, key: &[u8; 32]) -> Result<(VaultData, [u8; 32]), String> {
    // v1 format, kept only for verified one-way migration.
    if envelope.schema != LEGACY_SCHEMA
        || envelope.legacy_kdf.is_none()
        || envelope.nonce.is_empty()
        || envelope.ciphertext.is_empty()
    {
        return Err(CORRUPT.into());
    }
    let kdf = envelope.legacy_kdf.as_ref().unwrap();
    let nonce_vec = Zeroizing::new(
        STANDARD
            .decode(&envelope.nonce)
            .map_err(|_| CORRUPT.to_string())?,
    );
    let nonce: [u8; 12] = nonce_vec
        .as_slice()
        .try_into()
        .map_err(|_| CORRUPT.to_string())?;
    let ct = Zeroizing::new(
        STANDARD
            .decode(&envelope.ciphertext)
            .map_err(|_| CORRUPT.to_string())?,
    );
    let plain = Zeroizing::new(
        Aes256Gcm::new_from_slice(key)
            .map_err(|_| CORRUPT.to_string())?
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &ct,
                    aad: &envelope_aad(kdf, &nonce)?,
                },
            )
            .map_err(|_| "主密码不正确".to_string())?,
    );
    let decoded: LegacyDecoded = serde_json::from_slice(&plain).map_err(|_| CORRUPT.to_string())?;
    let check_vec = Zeroizing::new(
        STANDARD
            .decode(&decoded.master_check)
            .map_err(|_| CORRUPT.to_string())?,
    );
    if check_vec.len() != 32 {
        return Err(CORRUPT.into());
    }
    let mut master_check = [0u8; 32];
    if check_vec.len() != 32 {
        return Err(CORRUPT.into());
    }
    master_check.copy_from_slice(&check_vec);
    let data = decoded.data;
    validate_vault_data(&data)?;
    Ok((data, master_check))
}
#[derive(Deserialize)]
struct LegacyDecoded {
    data: VaultData,
    #[serde(rename = "masterCheck")]
    master_check: String,
}
#[derive(Serialize)]
struct LegacyEncode<'a> {
    data: &'a VaultData,
    #[serde(rename = "masterCheck")]
    master_check: String,
}
fn open_file(bytes: &[u8], secret: &str) -> Result<Opened, String> {
    let envelope: Envelope = serde_json::from_slice(bytes).map_err(|_| CORRUPT.to_string())?;
    match envelope.schema {
        LEGACY_SCHEMA => {
            let kdf = envelope.legacy_kdf.as_ref().ok_or(CORRUPT.to_string())?;
            let access_key = Zeroizing::new(derive_key(secret, kdf)?);
            let (mut data, master_check) = decode_legacy(&envelope, &access_key)?;
            drop(access_key);
            let _ = master_check;
            let mut vk = Zeroizing::new([0u8; 32]);
            fill_os_random(&mut *vk)?;
            validate_vault_data(&data)?;
            data.sync = SyncMeta::new();
            data.legacy_master = None;
            identity(&mut data);
            // Assign each migrated entry an explicit initial version in the new device namespace.
            let migrated_device = data.sync.device_id.clone();
            for meta in data.sync.records.values_mut() {
                if meta.version.is_empty() {
                    meta.version.insert(migrated_device.clone(), 1);
                }
            }
            // The password that opened the v1 file becomes the single master
            // password; the old separate v1 master verifier is retired.
            let upgraded = Envelope {
                schema: SCHEMA,
                master: Some(make_slot(secret, &vk)?),
                local_unlock: None,
                master_hint: None,
                access: None,
                access_hint: None,
                nonce: String::new(),
                ciphertext: String::new(),
                legacy_kdf: None,
            };
            let encoded = seal_envelope(&upgraded, &data, &vk)?;
            Ok(Opened {
                data,
                vault_key: vk,
                migrated: Some(encoded),
            })
        }
        SCHEMA => {
            let slot = envelope
                .master
                .as_ref()
                .ok_or("当前保险库未开启密码保护，无需输入密码")?;
            let kek = Zeroizing::new(derive_key(secret, &slot.kdf)?);
            let vk = unwrap_slot(slot, &kek).map_err(|e| {
                if e == "密码不正确" {
                    "主密码不正确".into()
                } else {
                    e
                }
            })?;
            let data = decode_payload(&envelope, &vk)?;
            Ok(Opened {
                data,
                vault_key: vk,
                migrated: None,
            })
        }
        V6_SCHEMA | V5_SCHEMA | V4_SCHEMA | V3_SCHEMA | V2_SCHEMA => {
            // Try the legacy access slot first (the password 0.1–0.6 asked for
            // at startup), then the legacy master slot. The password that
            // actually authenticates becomes the only master password after the
            // atomic schema 7 migration; the other old slot stops working.
            let mut candidates: Vec<(&KeySlot, Option<&String>)> = Vec::new();
            if let Some(slot) = envelope.access.as_ref() {
                candidates.push((slot, envelope.access_hint.as_ref()));
            }
            if let Some(slot) = envelope.master.as_ref() {
                candidates.push((slot, envelope.master_hint.as_ref()));
            }
            if candidates.is_empty() {
                return Err("保险库缺少密钥槽".into());
            }
            let mut matched: Option<(&KeySlot, Option<&String>, Zeroizing<[u8; 32]>)> = None;
            for (slot, hint) in candidates {
                let kek = Zeroizing::new(derive_key(secret, &slot.kdf)?);
                if let Ok(key) = unwrap_slot(slot, &kek) {
                    matched = Some((slot, hint, key));
                    break;
                }
            }
            let (slot, hint, vk) = matched.ok_or("主密码不正确")?;
            let mut data = decode_payload(&envelope, &vk)?;
            // A vault migrated from v1 previously carried an opaque legacy
            // master verifier. It is replaced by the real single slot below.
            data.legacy_master = None;
            let upgraded = Envelope {
                schema: SCHEMA,
                master: Some(slot.clone()),
                local_unlock: None,
                master_hint: hint.cloned(),
                access: None,
                access_hint: None,
                nonce: String::new(),
                ciphertext: String::new(),
                legacy_kdf: None,
            };
            let encoded = seal_envelope(&upgraded, &data, &vk)?;
            Ok(Opened {
                data,
                vault_key: vk,
                migrated: Some(encoded),
            })
        }
        _ => Err("保险库版本不受支持".into()),
    }
}

fn validate_vault_data(data: &VaultData) -> Result<(), String> {
    if data.entries.len() + data.tasks.len() + data.notes.len() > MAX_RECORDS {
        return Err("保险库记录数量超出限制".into());
    }
    let mut ids = HashSet::new();
    for entry in &data.entries {
        let input = EntryInput {
            account: entry.account.clone(),
            password: entry.password.clone(),
            url: entry.url.clone(),
            notes: entry.notes.clone(),
            hint: entry.hint.clone(),
        };
        if validate_entry(&input).is_err() || entry.id.is_empty() || !ids.insert(entry.id.clone()) {
            return Err(CORRUPT.into());
        }
    }
    for task in &data.tasks {
        work::validate_task(task)?;
        if !ids.insert(task.id.clone()) {
            return Err(CORRUPT.into());
        }
    }
    for note in &data.notes {
        work::validate_note(note)?;
        if !ids.insert(note.id.clone()) {
            return Err(CORRUPT.into());
        }
    }
    if data.material_locations.len() > work::MAX_MATERIALS {
        return Err("本机资料挂载数量超出限制".into());
    }
    for (id, location) in &data.material_locations {
        if id.is_empty() || id.len() > 100 || work::validate_location(location).is_err() {
            return Err("本机资料挂载信息无效".into());
        }
    }
    if data.remembered_patterns.len() > MAX_REMEMBERED_PATTERNS {
        return Err("记住的规律数量超出限制".into());
    }
    let mut pattern_ids = HashSet::new();
    for rule in &data.remembered_patterns {
        if Uuid::parse_str(&rule.id).is_err()
            || !pattern_ids.insert(rule.id.as_str())
            || validate_pattern_name(&rule.name).is_err()
            || crate::generator::generate_pattern(&rule.options).is_err()
        {
            return Err("保险库中的规律记忆数据无效".into());
        }
    }
    if !data.sync.vault_id.is_empty() || !data.sync.device_id.is_empty() {
        data.sync.validate()?;
        for (id, kind) in data
            .entries
            .iter()
            .map(|e| (&e.id, RecordKind::Entry))
            .chain(data.tasks.iter().map(|t| (&t.id, RecordKind::Task)))
            .chain(data.notes.iter().map(|n| (&n.id, RecordKind::Note)))
        {
            let meta = data.sync.records.get(id).ok_or("记录缺少同步版本")?;
            if meta.deleted || meta.version.is_empty() || meta.kind != kind {
                return Err(CORRUPT.into());
            }
        }
    } else if !data.tasks.is_empty() || !data.notes.is_empty() {
        return Err(CORRUPT.into());
    }
    Ok(())
}

fn saved_envelope(session: &Session) -> Result<Envelope, String> {
    serde_json::from_slice(&session.saved()?)
        .map_err(|_| "密文格式不可识别，请重新解锁".to_string())
}
fn hints_from_envelope(envelope: &Envelope) -> PasswordHints {
    // Legacy schema 2–6 vaults may still carry an access hint for the password
    // the old unlock screen asked for. Show that clue until migration completes.
    let legacy_access = envelope.schema != SCHEMA && envelope.access.is_some();
    let source = if legacy_access {
        envelope
            .access_hint
            .as_ref()
            .or(envelope.master_hint.as_ref())
    } else {
        envelope.master_hint.as_ref()
    };
    PasswordHints {
        master_hint: source
            .map(String::as_str)
            .map(str::trim)
            .filter(|hint| {
                !hint.is_empty()
                    && hint.chars().count() <= MAX_HINT
                    && !hint.chars().any(char::is_control)
            })
            .map(str::to_owned),
    }
}

fn backup_path(path: &Path) -> Option<PathBuf> {
    let mut p = path.as_os_str().to_os_string();
    p.push(".bak");
    Some(PathBuf::from(p))
}
fn staging_path(path: &Path) -> Option<PathBuf> {
    let mut p = path.as_os_str().to_os_string();
    p.push(".new");
    Some(PathBuf::from(p))
}
fn recovery_pending(path: &Path) -> bool {
    backup_path(path).is_some_and(|p| p.exists()) || staging_path(path).is_some_and(|p| p.exists())
}

fn quarantine_path(path: &Path) -> Result<PathBuf, String> {
    for attempt in 0..1000 {
        let mut name = path.as_os_str().to_os_string();
        name.push(if attempt == 0 {
            ".damaged".to_string()
        } else {
            format!(".damaged-{attempt}")
        });
        let candidate = PathBuf::from(name);
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err("无法为损坏的保险库分配保留文件名".into())
}

fn structurally_valid(path: &Path) -> bool {
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    let Ok(envelope) = serde_json::from_slice::<Envelope>(&bytes) else {
        return false;
    };
    let valid_slot = |slot: &KeySlot| {
        slot.kdf.algorithm == "argon2id13"
            && slot.kdf.memory_kib == KDF_MEMORY
            && slot.kdf.iterations == KDF_TIME
            && STANDARD.decode(&slot.kdf.salt).is_ok_and(|v| v.len() == 16)
            && STANDARD.decode(&slot.nonce).is_ok_and(|v| v.len() == 12)
            && STANDARD
                .decode(&slot.wrapped_key)
                .is_ok_and(|v| v.len() == 48)
    };
    let valid_local = |slot: &LocalUnlockSlot| {
        STANDARD.decode(&slot.nonce).is_ok_and(|v| v.len() == 12)
            && STANDARD
                .decode(&slot.wrapped_key)
                .is_ok_and(|v| v.len() == 48)
    };
    let valid_slots = match envelope.schema {
        SCHEMA => {
            envelope.access.is_none()
                && envelope.access_hint.is_none()
                && match (&envelope.master, &envelope.local_unlock) {
                    (Some(master), None) => valid_slot(master),
                    (None, Some(local)) => valid_local(local),
                    _ => false,
                }
        }
        V6_SCHEMA | V5_SCHEMA | V4_SCHEMA | V3_SCHEMA => {
            envelope.master.as_ref().is_some_and(valid_slot)
                && envelope.access.as_ref().is_none_or(valid_slot)
                && envelope.local_unlock.as_ref().is_none_or(valid_local)
        }
        LEGACY_SCHEMA => envelope.legacy_kdf.as_ref().is_some_and(|k| {
            k.algorithm == "argon2id13"
                && k.memory_kib == KDF_MEMORY
                && k.iterations == KDF_TIME
                && STANDARD.decode(&k.salt).is_ok_and(|v| v.len() == 16)
        }),
        _ => false,
    };
    valid_slots
        && STANDARD
            .decode(&envelope.nonce)
            .is_ok_and(|v| v.len() == 12)
        && STANDARD
            .decode(&envelope.ciphertext)
            .is_ok_and(|v| v.len() >= 16)
}

fn remove_if_exists(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

fn io_error(e: io::Error, context: &str) -> String {
    match e.kind() {
        io::ErrorKind::PermissionDenied => format!("{context}失败：没有访问权限，请检查数据目录"),
        io::ErrorKind::StorageFull => format!("{context}失败：磁盘空间不足"),
        _ => format!("{context}失败：{e}"),
    }
}

fn write_exact(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| io_error(e, "创建数据目录"))?;
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| io_error(e, "创建新保险库"))?;
    file.write_all(bytes)
        .map_err(|e| io_error(e, "写入保险库"))?;
    file.sync_all().map_err(|e| io_error(e, "同步保险库"))?;
    Ok(())
}

/// Serialize writers by the caller's mutex, refuse to replace another window's
/// revision, fsync the temp copy, and keep the last committed revision for the
/// very short window between the two renames. The extra files are removed on
/// success; an interrupted replace is handled visibly by `recover`.
fn write_verified_update(path: &Path, next: &[u8], previous: &[u8]) -> Result<(), String> {
    let current = fs::read(path).map_err(|e| io_error(e, "读取保险库"))?;
    if current != previous {
        return Err("保险库已被其他窗口修改，当前界面未保存；请重新解锁后再试".into());
    }
    let (Some(temp), Some(backup)) = (staging_path(path), backup_path(path)) else {
        return Err("保险库路径无效".into());
    };
    if temp.exists() || backup.exists() {
        return Err("检测到上次未处理的写入，请先锁定并恢复备份".into());
    }
    write_exact(&temp, next).map_err(|e| format!("写入临时密文失败：{e}"))?;
    if let Err(e) = fs::rename(path, &backup) {
        let _ = fs::remove_file(&temp);
        return Err(io_error(e, "保留上一版备份"));
    }
    if let Err(e) = fs::rename(&temp, path) {
        if let Err(restore) = fs::rename(&backup, path) {
            return Err(format!(
                "替换保险库失败（{e}），且旧版未能自动恢复（{restore}）。请重新启动并恢复备份"
            ));
        }
        let _ = fs::remove_file(&temp);
        return Err(io_error(e, "替换保险库"));
    }
    if let Err(e) = fs::remove_file(&backup) {
        return Err(format!(
            "新版本已写入，但未能清理上一版备份：{e}。请重新启动后执行恢复"
        ));
    }
    Ok(())
}

// ---- Tasks, notes and local material mounts (schema v3) ----
enum MaterialFileAction {
    Created {
        target: PathBuf,
        dir: PathBuf,
    },
    Moved {
        source: PathBuf,
        target: PathBuf,
        dir: PathBuf,
        renamed: bool,
    },
}
impl MaterialFileAction {
    fn rollback(self) {
        match self {
            Self::Created { target, dir } => {
                let _ = fs::remove_file(target);
                let _ = fs::remove_dir(dir);
            }
            Self::Moved {
                source,
                target,
                dir,
                renamed,
            } => {
                if renamed {
                    if fs::rename(&target, &source).is_err() {
                        if fs::copy(&target, &source).is_ok() {
                            let _ = fs::remove_file(&target);
                        }
                    }
                } else if fs::copy(&target, &source).is_ok() {
                    let _ = fs::remove_file(&target);
                }
                let _ = fs::remove_dir(dir);
            }
        }
    }
}

fn stamp_workspace_change(data: &mut VaultData, id: &str, kind: RecordKind) {
    let device = ensure_identity(data);
    let clock = bump_clock(data);
    let meta = data.sync.records.entry(id.to_owned()).or_default();
    meta.kind = kind;
    meta.version.insert(device, clock);
    meta.deleted = false;
    if meta.created_by.is_empty() {
        meta.created_by = data.sync.device_id.clone();
    }
}

fn owner_materials<'a>(
    kind: RecordKind,
    data: &'a VaultData,
    owner: &str,
) -> Result<&'a Vec<MaterialRef>, String> {
    match kind {
        RecordKind::Task => data
            .tasks
            .iter()
            .find(|t| t.id == owner)
            .map(|t| &t.materials),
        RecordKind::Note => data
            .notes
            .iter()
            .find(|n| n.id == owner)
            .map(|n| &n.materials),
        RecordKind::Entry => None,
    }
    .ok_or_else(|| "任务或笔记不存在，可能已被删除".to_string())
}

fn material_name_from_path(path: &Path) -> String {
    let raw = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || c == '/' || c == '\\' {
                '_'
            } else {
                c
            }
        })
        .collect();
    let mut name: String = cleaned
        .trim()
        .trim_end_matches(['.', ' '])
        .chars()
        .take(200)
        .collect();
    if name.is_empty() {
        name = "未命名资料".into();
    }
    name
}

fn managed_filename(name: &str) -> String {
    let mut safe: String = name
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*' | '/' | '\\') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    safe = safe.trim_end_matches(['.', ' ']).to_owned();
    if safe.is_empty() {
        safe = "file".into();
    }
    let stem = safe
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        safe = format!("_{safe}");
    }
    safe
}

fn friendly_local_path(path: &Path) -> String {
    let text = path.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return rest.to_owned();
        }
    }
    text
}

fn checked_source_file(path: &Path) -> Result<PathBuf, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|_| "无法读取所选资料，请确认文件存在且可访问".to_string())?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("仅支持挂载单个普通文件；符号链接、文件夹和设备请先处理为普通文件".into());
    }
    path.canonicalize()
        .map_err(|_| "无法定位所选资料，请确认文件仍然存在".to_string())
}

fn move_file_into_store(source: &Path, target: &Path) -> Result<bool, String> {
    match fs::rename(source, target) {
        Ok(()) => Ok(true),
        Err(_) => {
            let expected = fs::metadata(source)
                .map_err(|_| "无法读取原文件以移动到资料目录".to_string())?
                .len();
            fs::copy(source, target)
                .map_err(|_| "无法把文件移动到牢坚果资料目录（原文件未删除）".to_string())?;
            let copied = fs::metadata(target).map(|m| m.len()).unwrap_or(u64::MAX);
            if copied != expected {
                let _ = fs::remove_file(target);
                return Err("移动文件时校验长度不一致，已保留原文件并取消操作".into());
            }
            if let Err(_) = fs::remove_file(source) {
                let _ = fs::remove_file(target);
                return Err(
                    "复制成功但无法删除原文件；为保证不丢失数据，已撤销移动并保留原文件".into(),
                );
            }
            Ok(false)
        }
    }
}

fn validate_owner_kind(kind: &str) -> Result<RecordKind, String> {
    match kind {
        "task" => Ok(RecordKind::Task),
        "note" => Ok(RecordKind::Note),
        _ => Err("资料所属类型无效，只支持任务或笔记".into()),
    }
}

impl VaultStore {
    pub fn managed_root(&self) -> PathBuf {
        let vault = self.path();
        let absolute = vault.canonicalize().unwrap_or(vault);
        let parent = absolute.parent().map(Path::to_path_buf).unwrap_or_default();
        let mut name = absolute
            .file_name()
            .map(|n| n.to_os_string())
            .unwrap_or_else(|| "vault".into());
        name.push(".materials");
        parent.join(name)
    }

    fn render_workspace(&self, data: &VaultData) -> WorkspaceView {
        work::workspace_view(
            &data.tasks,
            &data.notes,
            &data.material_locations,
            friendly_local_path(&self.managed_root()),
        )
    }

    pub fn workspace(&self) -> Result<WorkspaceView, String> {
        let session = self.session();
        Ok(self.render_workspace(session.data()?))
    }

    pub fn create_task(&self, input: TaskInput) -> Result<WorkspaceView, String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        if data.entries.len() + data.tasks.len() + data.notes.len() >= MAX_RECORDS {
            return Err("保险库已达到最大记录数量".into());
        }
        let title = work::clean_title(&input.title, work::TASK_TITLE_MAX, "任务")?;
        if !(1..=4).contains(&input.quadrant) {
            return Err("请为任务选择 1–4 四象限之一".into());
        }
        let details = work::normalize_multiline(&input.details);
        work::validate_text(&details, work::MAX_BODY_CHARS, "任务详情")?;
        let source = work::clean_source(&input.source)?;
        let due_date = work::clean_due_date(&input.due_date)?;
        let existing_notes: HashSet<String> = data.notes.iter().map(|n| n.id.clone()).collect();
        let note_ids = work::clean_note_ids(&input.note_ids, &existing_notes)?;
        let at = now();
        let task = Task {
            id: Uuid::new_v4().to_string(),
            title,
            details,
            quadrant: input.quadrant,
            source,
            due_date,
            completed: input.completed,
            note_ids,
            materials: vec![],
            created_at: at,
            updated_at: at,
        };
        let id = task.id.clone();
        data.tasks.push(task);
        stamp_workspace_change(&mut data, &id, RecordKind::Task);
        let view = self.render_workspace(&data);
        self.commit(&mut session, &data)?;
        Ok(view)
    }

    pub fn update_task(&self, id: &str, input: TaskInput) -> Result<WorkspaceView, String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        let title = work::clean_title(&input.title, work::TASK_TITLE_MAX, "任务")?;
        if !(1..=4).contains(&input.quadrant) {
            return Err("请为任务选择 1–4 四象限之一".into());
        }
        let details = work::normalize_multiline(&input.details);
        work::validate_text(&details, work::MAX_BODY_CHARS, "任务详情")?;
        let source = work::clean_source(&input.source)?;
        let due_date = work::clean_due_date(&input.due_date)?;
        let existing_notes: HashSet<String> = data.notes.iter().map(|n| n.id.clone()).collect();
        let note_ids = work::clean_note_ids(&input.note_ids, &existing_notes)?;
        let at = now();
        let task = data
            .tasks
            .iter_mut()
            .find(|t| t.id == id)
            .ok_or("任务不存在或已被删除")?;
        if data.sync.records.get(id).is_some_and(|m| m.deleted) {
            return Err("任务不存在或已被删除".into());
        }
        task.title = title;
        task.details = details;
        task.quadrant = input.quadrant;
        task.source = source;
        task.due_date = due_date;
        task.completed = input.completed;
        task.note_ids = note_ids;
        task.updated_at = at.max(task.updated_at.saturating_add(1));
        stamp_workspace_change(&mut data, id, RecordKind::Task);
        let view = self.render_workspace(&data);
        self.commit(&mut session, &data)?;
        Ok(view)
    }

    pub fn delete_task(&self, id: &str) -> Result<WorkspaceView, String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        if !data.tasks.iter().any(|t| t.id == id)
            || data.sync.records.get(id).is_some_and(|m| m.deleted)
        {
            return Err("任务不存在或已被删除".into());
        }
        data.tasks.retain(|t| t.id != id);
        let device = ensure_identity(&mut data);
        let clock = bump_clock(&mut data);
        let meta = data.sync.records.entry(id.to_owned()).or_default();
        meta.kind = RecordKind::Task;
        meta.version.insert(device, clock);
        meta.deleted = true;
        prune_material_locations(&mut data);
        let view = self.render_workspace(&data);
        self.commit(&mut session, &data)?;
        Ok(view)
    }

    pub fn create_note(&self, input: NoteInput) -> Result<WorkspaceView, String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        if data.entries.len() + data.tasks.len() + data.notes.len() >= MAX_RECORDS {
            return Err("保险库已达到最大记录数量".into());
        }
        let title = work::clean_title(&input.title, work::NOTE_TITLE_MAX, "笔记")?;
        let body = work::normalize_multiline(&input.body);
        work::validate_text(&body, work::MAX_BODY_CHARS, "笔记正文")?;
        let source_url = work::clean_url(&input.source_url)?;
        let category = work::clean_category(&input.category)?;
        let at = now();
        let note = Note {
            id: Uuid::new_v4().to_string(),
            title,
            body,
            source_url,
            category,
            materials: vec![],
            created_at: at,
            updated_at: at,
        };
        let id = note.id.clone();
        data.notes.push(note);
        stamp_workspace_change(&mut data, &id, RecordKind::Note);
        let view = self.render_workspace(&data);
        self.commit(&mut session, &data)?;
        Ok(view)
    }

    pub fn update_note(&self, id: &str, input: NoteInput) -> Result<WorkspaceView, String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        let title = work::clean_title(&input.title, work::NOTE_TITLE_MAX, "笔记")?;
        let body = work::normalize_multiline(&input.body);
        work::validate_text(&body, work::MAX_BODY_CHARS, "笔记正文")?;
        let source_url = work::clean_url(&input.source_url)?;
        let category = work::clean_category(&input.category)?;
        let at = now();
        let note = data
            .notes
            .iter_mut()
            .find(|n| n.id == id)
            .ok_or("笔记不存在或已被删除")?;
        if data.sync.records.get(id).is_some_and(|m| m.deleted) {
            return Err("笔记不存在或已被删除".into());
        }
        note.title = title;
        note.body = body;
        note.source_url = source_url;
        note.category = category;
        note.updated_at = at.max(note.updated_at.saturating_add(1));
        stamp_workspace_change(&mut data, id, RecordKind::Note);
        let view = self.render_workspace(&data);
        self.commit(&mut session, &data)?;
        Ok(view)
    }

    pub fn delete_note(&self, id: &str) -> Result<WorkspaceView, String> {
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        if !data.notes.iter().any(|n| n.id == id)
            || data.sync.records.get(id).is_some_and(|m| m.deleted)
        {
            return Err("笔记不存在或已被删除".into());
        }
        data.notes.retain(|n| n.id != id);
        let at = now();
        let mut affected = Vec::new();
        for task in data.tasks.iter_mut() {
            let before = task.note_ids.len();
            task.note_ids.retain(|linked| linked != id);
            if task.note_ids.len() != before {
                task.updated_at = at.max(task.updated_at.saturating_add(1));
                affected.push(task.id.clone());
            }
        }
        for task_id in affected {
            stamp_workspace_change(&mut data, &task_id, RecordKind::Task);
        }
        let device = ensure_identity(&mut data);
        let clock = bump_clock(&mut data);
        let meta = data.sync.records.entry(id.to_owned()).or_default();
        meta.kind = RecordKind::Note;
        meta.version.insert(device, clock);
        meta.deleted = true;
        prune_material_locations(&mut data);
        let view = self.render_workspace(&data);
        self.commit(&mut session, &data)?;
        Ok(view)
    }

    /// Stage a local file mapping for a new material reference. The metadata
    /// ref (id + display name) is synced; `MaterialLocation` is device-only.
    fn stage_material(
        &self,
        id: &str,
        display_name: &str,
        mode: MaterialMode,
        source: &Path,
    ) -> Result<(MaterialLocation, Option<MaterialFileAction>), String> {
        let canonical = checked_source_file(source)?;
        match mode {
            MaterialMode::Link => Ok((
                MaterialLocation {
                    mode,
                    path: friendly_local_path(&canonical),
                },
                None,
            )),
            MaterialMode::Copy | MaterialMode::Move => {
                let root = self.managed_root();
                let dir = root.join(id);
                fs::create_dir_all(&dir).map_err(|e| format!("无法创建牢坚果资料目录：{e}"))?;
                let target = dir.join(managed_filename(display_name));
                if target.exists() {
                    return Err("资料目录中已存在同名目标，请重试".into());
                }
                if mode == MaterialMode::Copy {
                    let expected = fs::metadata(&canonical)
                        .map_err(|_| "无法读取原文件大小".to_string())?
                        .len();
                    if let Err(e) = fs::copy(&canonical, &target) {
                        let _ = fs::remove_dir(&dir);
                        return Err(format!("无法复制资料到牢坚果资料目录：{e}"));
                    }
                    let copied = fs::metadata(&target).map(|m| m.len()).unwrap_or(u64::MAX);
                    if copied != expected {
                        let _ = fs::remove_file(&target);
                        let _ = fs::remove_dir(&dir);
                        return Err("复制后文件长度不一致，已取消操作并保留原文件".into());
                    }
                    Ok((
                        MaterialLocation {
                            mode,
                            path: friendly_local_path(&target),
                        },
                        Some(MaterialFileAction::Created { target, dir }),
                    ))
                } else {
                    let renamed = move_file_into_store(&canonical, &target)?;
                    Ok((
                        MaterialLocation {
                            mode,
                            path: friendly_local_path(&target),
                        },
                        Some(MaterialFileAction::Moved {
                            source: canonical,
                            target,
                            dir,
                            renamed,
                        }),
                    ))
                }
            }
        }
    }

    pub fn attach_material_path(
        &self,
        owner_kind: &str,
        owner_id: &str,
        mode: &str,
        source: &Path,
    ) -> Result<WorkspaceView, String> {
        let kind = validate_owner_kind(owner_kind)?;
        let mode = MaterialMode::parse(mode)?;
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        let refs = owner_materials(kind, &data, owner_id)?;
        if refs.len() >= work::MAX_MATERIALS_PER_RECORD {
            return Err("单条记录挂载的资料已达上限".into());
        }
        if data.material_locations.len() >= work::MAX_MATERIALS {
            return Err("本机资料挂载数量已达上限".into());
        }
        let name = material_name_from_path(source);
        let id = Uuid::new_v4().to_string();
        let (location, action) = self.stage_material(&id, &name, mode, source)?;
        let at = now();
        match kind {
            RecordKind::Task => {
                let task = data
                    .tasks
                    .iter_mut()
                    .find(|t| t.id == owner_id)
                    .ok_or("任务不存在")?;
                task.materials.push(MaterialRef {
                    id: id.clone(),
                    name,
                });
                task.updated_at = at.max(task.updated_at.saturating_add(1));
            }
            RecordKind::Note => {
                let note = data
                    .notes
                    .iter_mut()
                    .find(|n| n.id == owner_id)
                    .ok_or("笔记不存在")?;
                note.materials.push(MaterialRef {
                    id: id.clone(),
                    name,
                });
                note.updated_at = at.max(note.updated_at.saturating_add(1));
            }
            RecordKind::Entry => return Err("账户不支持挂载资料".into()),
        }
        stamp_workspace_change(&mut data, owner_id, kind);
        data.material_locations.insert(id, location);
        let view = self.render_workspace(&data);
        if let Err(e) = self.commit(&mut session, &data) {
            if let Some(action) = action {
                action.rollback();
            }
            return Err(format!("资料挂载未保存：{e}"));
        }
        Ok(view)
    }

    /// Locate a local file for a material name that arrived from another
    /// device. No new synced ref/version is created; only this device's mount
    /// table changes.
    pub fn bind_material_path(
        &self,
        owner_kind: &str,
        owner_id: &str,
        material_id: &str,
        mode: &str,
        source: &Path,
    ) -> Result<WorkspaceView, String> {
        let kind = validate_owner_kind(owner_kind)?;
        let mode = MaterialMode::parse(mode)?;
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        let refs = owner_materials(kind, &data, owner_id)?;
        let material = refs
            .iter()
            .find(|m| m.id == material_id)
            .ok_or("该记录没有此资料引用")?
            .clone();
        if data.material_locations.contains_key(material_id) {
            return Err("该资料已在本机挂载；如需更换请先解除挂载".into());
        }
        let (location, action) = self.stage_material(material_id, &material.name, mode, source)?;
        data.material_locations
            .insert(material_id.to_owned(), location);
        let view = self.render_workspace(&data);
        if let Err(e) = self.commit(&mut session, &data) {
            if let Some(action) = action {
                action.rollback();
            }
            return Err(format!("本机资料挂载未保存：{e}"));
        }
        Ok(view)
    }

    /// Remove a material reference from one task/note. Managed files and the
    /// original mapped file are never deleted here; only the local mapping is
    /// forgotten when no task or note still refers to it.
    pub fn detach_material(
        &self,
        owner_kind: &str,
        owner_id: &str,
        material_id: &str,
    ) -> Result<WorkspaceView, String> {
        let kind = validate_owner_kind(owner_kind)?;
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        let at = now();
        match kind {
            RecordKind::Task => {
                let task = data
                    .tasks
                    .iter_mut()
                    .find(|t| t.id == owner_id)
                    .ok_or("任务不存在")?;
                let before = task.materials.len();
                task.materials.retain(|m| m.id != material_id);
                if task.materials.len() == before {
                    return Err("该任务没有此资料引用".into());
                }
                task.updated_at = at.max(task.updated_at.saturating_add(1));
            }
            RecordKind::Note => {
                let note = data
                    .notes
                    .iter_mut()
                    .find(|n| n.id == owner_id)
                    .ok_or("笔记不存在")?;
                let before = note.materials.len();
                note.materials.retain(|m| m.id != material_id);
                if note.materials.len() == before {
                    return Err("该笔记没有此资料引用".into());
                }
                note.updated_at = at.max(note.updated_at.saturating_add(1));
            }
            RecordKind::Entry => return Err("账户不支持挂载资料".into()),
        }
        stamp_workspace_change(&mut data, owner_id, kind);
        prune_material_locations(&mut data);
        let view = self.render_workspace(&data);
        self.commit(&mut session, &data)?;
        Ok(view)
    }

    /// Authorize a security setting change with the single master password.
    pub fn authorize_master(&self, candidate: &str) -> Result<(), String> {
        let _io = self.io();
        let session = self.session();
        if !session.is_unlocked() {
            return Err(LOCKED.into());
        }
        session.check_master_authorization(candidate)
    }

    pub fn remembered_patterns(&self) -> Result<Vec<RememberedPattern>, String> {
        let session = self.session();
        let mut rules = session.data()?.remembered_patterns.clone();
        rules.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(rules)
    }

    pub fn remember_pattern(
        &self,
        input: RememberedPatternInput,
    ) -> Result<(Vec<RememberedPattern>, RememberedPattern), String> {
        validate_pattern_name(&input.name)?;
        input.options.validate()?;
        crate::generator::generate_pattern(&input.options)?;
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        let at = now();
        let saved = if let Some(id) = input.id.as_deref() {
            let rule = data
                .remembered_patterns
                .iter_mut()
                .find(|r| r.id == id)
                .ok_or("这条规律已不存在，请重新填写名称后记住")?;
            rule.name = input.name.trim().to_owned();
            rule.options = input.options;
            rule.updated_at = at.max(rule.updated_at.saturating_add(1));
            rule.clone()
        } else {
            if data.remembered_patterns.len() >= MAX_REMEMBERED_PATTERNS {
                return Err("最多记住 100 条规律，请先删除不再使用的规律".into());
            }
            let rule = RememberedPattern {
                id: Uuid::new_v4().to_string(),
                name: input.name.trim().to_owned(),
                options: input.options,
                created_at: at,
                updated_at: at,
            };
            data.remembered_patterns.push(rule.clone());
            rule
        };
        self.commit(&mut session, &data)?;
        let mut rules = data.remembered_patterns;
        rules.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok((rules, saved))
    }

    pub fn forget_pattern(&self, id: &str) -> Result<Vec<RememberedPattern>, String> {
        if Uuid::parse_str(id).is_err() {
            return Err("规律编号无效".into());
        }
        let _io = self.io();
        let mut session = self.session();
        let mut data = session.data()?.clone();
        let before = data.remembered_patterns.len();
        data.remembered_patterns.retain(|r| r.id != id);
        if data.remembered_patterns.len() == before {
            return Err("这条规律已不存在".into());
        }
        self.commit(&mut session, &data)?;
        let mut rules = data.remembered_patterns;
        rules.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(rules)
    }
}

fn validate_pattern_name(name: &str) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("请给这条规律起一个名字".into());
    }
    if trimmed.chars().count() > 40 {
        return Err("规律名称不能超过 40 个字符".into());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("规律名称不能包含换行或控制字符".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    fn v1_file(path: &PathBuf, data: &VaultData, master: &str, access: &str) -> ([u8; 32], String) {
        let mut salt = [0u8; 16];
        fill_os_random(&mut salt).unwrap();
        let kdf = encode_kdf(&salt);
        let key = derive_key(access, &kdf).unwrap();
        let check = derive_key(master, &kdf).unwrap();
        let mut nonce = [0u8; 12];
        fill_os_random(&mut nonce).unwrap();
        let plain = Zeroizing::new(
            serde_json::to_vec(&LegacyEncode {
                data: &data,
                master_check: STANDARD.encode(check),
            })
            .unwrap(),
        );
        let ct = Aes256Gcm::new_from_slice(&key)
            .unwrap()
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &plain,
                    aad: &envelope_aad(&kdf, &nonce).unwrap(),
                },
            )
            .unwrap();
        let value = serde_json::json!({"schema":1,"kdf":kdf,"nonce":STANDARD.encode(nonce),"ciphertext":STANDARD.encode(ct)});
        fs::write(path, serde_json::to_vec(&value).unwrap()).unwrap();
        let envelope: Envelope = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        let opened = open_file(&fs::read(path).unwrap(), access).unwrap();
        let _ = envelope;
        (key, STANDARD.encode(kdf.salt))
    }

    #[test]
    fn v1_unlock_migrates_atomically_to_single_master_password() {
        let tmp = Temp::new();
        let data = VaultData {
            entries: vec![Entry {
                id: "legacy-1".into(),
                account: "legacy@example.com".into(),
                password: "legacy secret".into(),
                url: "https://example.com".into(),
                notes: "keep notes".into(),
                hint: String::new(),
                created_at: 100,
                updated_at: 120,
            }],
            tasks: vec![],
            notes: vec![],
            material_locations: BTreeMap::new(),
            remembered_patterns: vec![],
            sync: SyncMeta::default(),
            legacy_master: None,
        };
        // v1 decrypts with the old daily access password; that password is the
        // one that becomes the single master password after migration.
        let (_original_key, _salt) = v1_file(&tmp.vault(), &data, MASTER, ACCESS);
        let legacy = fs::read(tmp.vault()).unwrap();
        let store = VaultStore::new(tmp.vault(), false);
        assert!(store.unlock(MASTER).is_err());
        let opened = store.unlock(ACCESS).unwrap();
        assert_eq!(opened.entries[0].account, "legacy@example.com");
        assert!(opened.password_protected);
        let migrated: Envelope = serde_json::from_slice(&fs::read(tmp.vault()).unwrap()).unwrap();
        assert_eq!(migrated.schema, SCHEMA);
        assert!(
            migrated.master.is_some()
                && migrated.access.is_none()
                && migrated.local_unlock.is_none()
        );
        assert!(!backup_path(&tmp.vault()).unwrap().exists());
        assert_ne!(fs::read(tmp.vault()).unwrap(), legacy);
        store.lock();
        assert!(store.unlock(MASTER).is_err());
        let logged = store.unlock(ACCESS).unwrap();
        assert_eq!(logged.entries.len(), 1);
        let vault_key_before = *store.session().vault_key().unwrap();
        assert!(store.change_master(MASTER, UPDATED).is_err());
        assert!(store.change_master(ACCESS, UPDATED).is_ok());
        assert_eq!(
            *store.session().vault_key().unwrap(),
            vault_key_before,
            "master change must not rotate the Vault Key"
        );
        assert!(store.authorize_master(UPDATED).is_ok());
        store.lock();
        assert!(store.unlock(ACCESS).is_err());
        assert!(store.unlock(UPDATED).is_ok());
        assert_eq!(*store.session().vault_key().unwrap(), vault_key_before);
    }

    #[test]
    fn concurrent_updates_create_preserved_conflict_copy_and_tombstone_wins_edit_race() {
        let tmp = Temp::new();
        let a = VaultStore::new(tmp.vault(), false);
        a.create_protected(MASTER).unwrap();
        let record = a.create_entry(entry()).unwrap();
        let peer = StorePeer::copy(tmp.vault());
        peer.unlock(MASTER).unwrap();
        a.update_entry(
            &record.id,
            other("computer@example.com", "new-computer-secret"),
        )
        .unwrap();
        peer.update_entry(&record.id, other("phone@example.com", "new-phone-secret"))
            .unwrap();
        let remote = peer.sync_snapshot().unwrap();
        let stats = a.merge_records(&remote, "phone").unwrap();
        assert_eq!(stats.conflicts, 1);
        assert_eq!(a.sync_snapshot().unwrap().len(), 2);
        let after = a.sync_snapshot().unwrap();
        assert_eq!(after.len(), 2);
        let conflict = after.iter().find(|r| r.conflict_of.is_some()).unwrap();
        let winner_password = after
            .iter()
            .find(|r| r.conflict_of.is_none())
            .unwrap()
            .entry
            .as_ref()
            .unwrap()
            .password
            .as_str();
        let copy_password = conflict.entry.as_ref().unwrap().password.as_str();
        assert!(
            (winner_password == "new-computer-secret" && copy_password == "new-phone-secret")
                || (winner_password == "new-phone-secret"
                    && copy_password == "new-computer-secret")
        );
        // Same merge on the other replica converges to identical conflict ID.
        let peer_snapshot = peer
            .merge_records(&a.sync_snapshot().unwrap(), "computer")
            .unwrap();
        // The initiating peer already received the complete converged snapshot,
        // so applying it is idempotent and does not create a second conflict.
        let _ = peer_snapshot;
        let b_snap = peer.sync_snapshot().unwrap();
        assert_eq!(b_snap.len(), 2);
        assert!(b_snap
            .iter()
            .any(|r| r.id == conflict.id && r.entry.as_ref().unwrap().password == copy_password));
        assert!(b_snap
            .iter()
            .any(|r| r.conflict_of.is_none()
                && r.entry.as_ref().unwrap().password == winner_password));
        // Idempotent retry does not multiply conflicts.
        let again = a.merge_records(&remote, "phone").unwrap();
        assert_eq!(again.conflicts, 0);
        assert_eq!(a.sync_snapshot().unwrap().len(), 2);
        // Deletion race on an independently cloned pair of the original vault.
        let tmp2 = Temp::new();
        let c = VaultStore::new(tmp2.vault(), false);
        c.create_protected(MASTER).unwrap();
        let r2 = c
            .create_entry(other("race@example.com", "before-race"))
            .unwrap();
        let phone = StorePeer::copy(tmp2.vault());
        phone.unlock(MASTER).unwrap();
        c.delete_entry(&r2.id).unwrap();
        phone
            .update_entry(&r2.id, other("survive@example.com", "survive-secret"))
            .unwrap();
        c.merge_records(&phone.sync_snapshot().unwrap(), "phone")
            .unwrap();
        let snap = c.sync_snapshot().unwrap();
        assert!(snap
            .iter()
            .any(|r| r.id == r2.id && r.deleted && r.entry.is_none()));
        assert!(snap.iter().any(|r| r
            .entry
            .as_ref()
            .is_some_and(|e| e.password == "survive-secret")));
    }
    struct StorePeer(VaultStore);
    impl StorePeer {
        fn copy(path: PathBuf) -> Self {
            let dir = path.parent().unwrap().join("b");
            fs::create_dir_all(&dir).unwrap();
            fs::copy(&path, dir.join("vault.kv")).unwrap();
            // A device clone carries the encryption key but is a distinct sync device identity.
            let clone = VaultStore::new(dir.join("vault.kv"), false);
            clone.unlock(MASTER).unwrap();
            let mut data = clone.session().data().unwrap().clone();
            let old_device = data.sync.device_id.clone();
            data.sync.device_id = Uuid::new_v4().to_string();
            data.sync.device_name = "Phone clone".into();
            for meta in data.sync.records.values_mut() {
                let old = meta.version.remove(&old_device);
                if let Some(v) = old {
                    meta.version.insert(data.sync.device_id.clone(), v);
                }
            }
            clone.commit(&mut clone.session(), &data).unwrap();
            clone.lock();
            Self(clone)
        }
        fn unlock(&self, p: &str) -> Result<UnlockResult, String> {
            self.0.unlock(p)
        }
        fn lock(&self) {
            self.0.lock()
        }
        fn update_entry(&self, id: &str, input: EntryInput) -> Result<Entry, String> {
            self.0.update_entry(id, input)
        }
        fn sync_snapshot(&self) -> Result<Vec<SyncRecord>, String> {
            self.0.sync_snapshot()
        }
        fn merge_records(
            &self,
            records: &[SyncRecord],
            remote: &str,
        ) -> Result<MergeStats, String> {
            self.0.merge_records(records, remote)
        }
    }
    use super::*;
    use crate::sync::RecordMeta;
    use std::sync::atomic::{AtomicU16, Ordering};

    static NEXT: AtomicU16 = AtomicU16::new(0);
    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "keynest-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::SeqCst)
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn vault(&self) -> PathBuf {
            self.0.join("private.kv")
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const MASTER: &str = "right horse ocean lamp";
    const ACCESS: &str = "copper 72";
    const UPDATED: &str = "new long master phrase";

    fn entry() -> EntryInput {
        EntryInput {
            account: "demo@example.com".into(),
            password: "P@ssword-9".into(),
            url: "https://example.com".into(),
            notes: "two\nlines".into(),
            hint: String::new(),
        }
    }
    fn other(account: &str, password: &str) -> EntryInput {
        EntryInput {
            account: account.into(),
            password: password.into(),
            url: "".into(),
            notes: "".into(),
            hint: String::new(),
        }
    }

    #[test]
    fn passwordless_default_is_encrypted_and_bad_inputs_are_rejected() {
        let tmp = Temp::new();
        let store = VaultStore::new(tmp.vault(), false);
        let token = [0x42u8; 32];
        let opened = store.create_passwordless(&token).unwrap();
        assert!(!opened.password_protected);
        assert!(!store.is_uninitialized());
        // A second create on the same file is refused.
        assert!(store.create_passwordless(&token).is_err());
        assert!(store.create_protected(MASTER).is_err());
        let text = String::from_utf8(fs::read(tmp.vault()).unwrap()).unwrap();
        for plaintext in [STANDARD.encode(token).as_str(), "masterCheck", "entries"] {
            assert!(!text.contains(plaintext));
        }
        for field in ["nonce", "ciphertext", "schema", "localUnlock", "wrappedKey"] {
            assert!(text.contains(field));
        }
        // Schema 7 passwordless envelopes have no password slot and no access slot.
        assert!(text.contains("\"schema\":7"));
        assert!(!text.contains("\"master\""));
        assert!(!text.contains("\"access\""));
        assert!(!text.contains("argon2id13"));
        // A wrong device token never opens the vault.
        store.lock();
        assert!(store.unlock_local(&STANDARD.encode([0x43u8; 32])).is_err());
        assert!(store.unlock_local("not-a-token").is_err());
        let reopened = store.unlock_local(&STANDARD.encode(token)).unwrap();
        assert_eq!(reopened.entries.len(), 0);
        // Password protection can only be enabled with a valid master password.
        assert!(store.enable_password("short").is_err());
        let still_passwordless: Envelope =
            serde_json::from_slice(&fs::read(tmp.vault()).unwrap()).unwrap();
        assert!(still_passwordless.master.is_none() && still_passwordless.local_unlock.is_some());
    }

    #[test]
    fn single_master_password_protects_changes_and_can_be_switched_off() {
        let tmp = Temp::new();
        let store = VaultStore::new(tmp.vault(), false);
        let token = [0x42u8; 32];
        store.create_passwordless(&token).unwrap();
        let record = store.create_entry(entry()).unwrap();
        // No master password exists yet, so there is nothing to authorize.
        assert!(store.change_master(MASTER, UPDATED).is_err());
        assert!(store.authorize_master(MASTER).is_err());
        store.enable_password(MASTER).unwrap();
        let envelope: Envelope = serde_json::from_slice(&fs::read(tmp.vault()).unwrap()).unwrap();
        assert!(envelope.master.is_some() && envelope.local_unlock.is_none());
        assert!(envelope.master_hint.is_none());
        store.lock();
        // Once enabled, the old device token no longer opens the vault.
        assert!(store.unlock_local(&STANDARD.encode(token)).is_err());
        assert!(store.create_entry(entry()).is_err());
        assert!(store.unlock("wrong secret").is_err());
        let opened = store.unlock(MASTER).unwrap();
        assert!(opened.password_protected);
        assert_eq!(opened.entries.len(), 1);
        assert!(store.authorize_master(MASTER).is_ok());
        assert!(store.authorize_master(ACCESS).is_err());
        assert!(store.change_master(ACCESS, UPDATED).is_err());
        assert!(store.change_master(MASTER, UPDATED).unwrap().updated_at > 0);
        store.lock();
        assert!(store.unlock(MASTER).is_err());
        let opened = store.unlock(UPDATED).unwrap();
        assert_eq!(opened.entries.len(), 1);
        store
            .update_entry(&record.id, other("new@example.com", "another-pass@123"))
            .unwrap();
        // Switching protection off needs the current master password.
        let fresh_token = [0x77u8; 32];
        assert!(store
            .disable_password("wrong master", &fresh_token)
            .is_err());
        assert!(store
            .disable_password(MASTER, &fresh_token)
            .unwrap_err()
            .contains("主密码不正确"));
        store.disable_password(UPDATED, &fresh_token).unwrap();
        let off: Envelope = serde_json::from_slice(&fs::read(tmp.vault()).unwrap()).unwrap();
        assert!(off.master.is_none() && off.master_hint.is_none() && off.access.is_none());
        assert!(off.local_unlock.is_some());
        assert_eq!(store.status().unwrap()["passwordProtected"], false);
        store.lock();
        assert!(store.unlock(UPDATED).is_err());
        let reopened = store.unlock_local(&STANDARD.encode(fresh_token)).unwrap();
        assert_eq!(reopened.entries[0].account, "new@example.com");
        // Protection can be switched back on later with a new master password.
        store.enable_password("second long master phrase").unwrap();
        store.lock();
        assert!(store.unlock_local(&STANDARD.encode(fresh_token)).is_err());
        assert!(store.unlock("second long master phrase").is_ok());
    }

    #[test]
    fn disk_holds_only_ciphertext_and_many_encrypted_writes_reopen() {
        let tmp = Temp::new();
        let store = VaultStore::new(tmp.vault(), false);
        store.create_protected(MASTER).unwrap();
        let saved = store.create_entry(entry()).unwrap();
        let sealed = fs::read(tmp.vault()).unwrap();
        let text = String::from_utf8(sealed.clone()).unwrap();
        for plaintext in [
            MASTER,
            ACCESS,
            &saved.account,
            &saved.password,
            &saved.notes,
            "data@example",
            "two\\nlines",
            "masterCheck",
            "dataKey",
        ] {
            assert!(!text.contains(plaintext));
        }
        assert!(!backup_path(&tmp.vault()).unwrap().exists());
        assert!(!staging_path(&tmp.vault()).unwrap().exists());
        let reopened = VaultStore::new(tmp.vault(), false);
        reopened.unlock(MASTER).unwrap();
        let id = reopened
            .create_entry(other("theirs", "generated-other-secret"))
            .unwrap()
            .id
            .clone();
        assert!(store.update_entry(&saved.id, entry()).is_err()); // stale revision is refused
        reopened.delete_entry(&id).unwrap();
        store.lock();
        store.unlock(MASTER).unwrap(); // acquire a fresh session on the latest revision
        let replaced = EntryInput {
            account: "renamed@example.com".into(),
            password: "other-pass@9".into(),
            url: "https://example.com".into(),
            notes: "two\nlines".into(),
            hint: String::new(),
        };
        for i in 0..4 {
            let input = EntryInput {
                account: replaced.account.clone(),
                password: format!("other-pass@{}", i + 9),
                url: replaced.url.clone(),
                notes: replaced.notes.clone(),
                hint: String::new(),
            };
            store.update_entry(&saved.id, input).unwrap();
            assert!(tmp.vault().is_file());
            assert!(
                !backup_path(&tmp.vault()).unwrap().exists(),
                "no pending backup after a successful save"
            );
            assert!(
                !staging_path(&tmp.vault()).unwrap().exists(),
                "no pending staging file after a successful save"
            );
        }
        store.lock();
        let fresh = VaultStore::new(tmp.vault(), false);
        let opened = fresh.unlock(MASTER).unwrap();
        assert_eq!(opened.entries[0].account, "renamed@example.com");
        let input = EntryInput {
            account: "renamed@example.com".into(),
            password: "other-pass@9".into(),
            url: "https://example.com".into(),
            notes: "two\nlines".into(),
            hint: String::new(),
        };
        let read = fresh.update_entry(&saved.id, input).unwrap();
        assert_eq!(read.password, "other-pass@9");
        assert_eq!(read.notes, "two\nlines");
        assert_ne!(fs::read(tmp.vault()).unwrap(), sealed);
    }

    #[test]
    fn corruption_wrong_schema_and_wrong_key_are_handled() {
        let tmp = Temp::new();
        let store = VaultStore::new(tmp.vault(), false);
        store.create_protected(MASTER).unwrap();
        let encoded = fs::read(tmp.vault()).unwrap();
        let mut envelope: Envelope = serde_json::from_slice(&encoded).unwrap();
        envelope.ciphertext.push('a');
        fs::write(tmp.vault(), serde_json::to_vec(&envelope).unwrap()).unwrap();
        assert!(store.unlock(MASTER).is_err());
        fs::write(tmp.vault(), &encoded).unwrap();
        let mut envelope: Envelope = serde_json::from_slice(&encoded).unwrap();
        envelope.schema += 1;
        fs::write(tmp.vault(), serde_json::to_vec(&envelope).unwrap()).unwrap();
        assert!(store.unlock(MASTER).is_err());
        fs::write(tmp.vault(), &encoded).unwrap();
        let mut envelope: Envelope = serde_json::from_slice(&encoded).unwrap();
        envelope.master.as_mut().unwrap().kdf.memory_kib = 1024;
        fs::write(tmp.vault(), serde_json::to_vec(&envelope).unwrap()).unwrap();
        assert!(store.unlock(MASTER).is_err());
        fs::write(tmp.vault(), &encoded).unwrap();
        let changed = encoded
            .iter()
            .enumerate()
            .map(|(i, &b)| if i == encoded.len() - 3 { b ^ 1 } else { b })
            .collect::<Vec<_>>();
        fs::write(tmp.vault(), &changed).unwrap();
        assert!(store.unlock(MASTER).is_err());
        fs::write(tmp.vault(), b"not json").unwrap();
        assert!(store.unlock(MASTER).is_err());
    }

    #[test]
    fn recovery_handles_each_interrupted_replace_state() {
        let tmp = Temp::new();
        let store = VaultStore::new(tmp.vault(), false);
        store.create_protected(MASTER).unwrap();
        let original = fs::read(tmp.vault()).unwrap();
        let backup = backup_path(&tmp.vault()).unwrap();
        let rollback = staging_path(&tmp.vault()).unwrap();
        // Crash after writing the new temp copy, before moving the old one.
        fs::write(&rollback, b"incomplete new revision").unwrap();
        assert!(store.unlock(MASTER).is_ok());
        assert!(store.recover().is_err()); // unlocked cannot restore
        store.lock();
        assert!(store.status().unwrap()["recoveryPending"]
            .as_bool()
            .unwrap());
        store.recover().unwrap();
        assert_eq!(fs::read(tmp.vault()).unwrap(), original);
        assert!(!rollback.exists() && !backup.exists());
        // Crash after old revision was moved to backup, before installing temp.
        fs::rename(tmp.vault(), &backup).unwrap();
        fs::write(&rollback, b"uncommitted new copy").unwrap();
        assert!(!store.is_uninitialized());
        assert!(store.status().unwrap()["initialized"].as_bool().unwrap());
        store.recover().unwrap();
        assert_eq!(fs::read(tmp.vault()).unwrap(), original);
        assert!(!rollback.exists() && !backup.exists());
        // Crash after installing the new revision, before dropping old backup.
        fs::write(&backup, &original).unwrap();
        store.recover().unwrap();
        assert_eq!(fs::read(tmp.vault()).unwrap(), original);
        assert!(!backup.exists());
    }

    #[test]
    fn damaged_primary_is_preserved_when_backup_is_recovered() {
        let tmp = Temp::new();
        let store = VaultStore::new(tmp.vault(), false);
        store.create_protected(MASTER).unwrap();
        let original = fs::read(tmp.vault()).unwrap();
        fs::write(backup_path(&tmp.vault()).unwrap(), &original).unwrap();
        fs::write(tmp.vault(), b"damaged").unwrap();
        store.lock();
        let status = store.recover().unwrap();
        assert_eq!(status["recoveryPending"], false);
        assert_eq!(fs::read(tmp.vault()).unwrap(), original);
        let mut damaged_name = tmp.vault().into_os_string();
        damaged_name.push(".damaged");
        assert_eq!(fs::read(PathBuf::from(damaged_name)).unwrap(), b"damaged");
        store.unlock(MASTER).unwrap();
    }

    #[test]
    fn workspace_crud_links_notes_to_tasks_and_persists_encrypted() {
        let tmp = Temp::new();
        let store = VaultStore::new(tmp.vault(), false);
        store.create_protected(MASTER).unwrap();
        let note = store
            .create_note(NoteInput {
                title: "  ERP 导出字段说明  ".into(),
                body: "第一行\r\n第二行：虚构数据".into(),
                source_url: " https://erp.example.test/report?id=7 ".into(),
                category: "数据".into(),
            })
            .unwrap();
        assert_eq!(note.notes.len(), 1);
        let note_id = note.notes[0].id.clone();
        assert_eq!(note.notes[0].title, "ERP 导出字段说明");
        assert_eq!(note.notes[0].body, "第一行\n第二行：虚构数据");
        assert!(store
            .create_note(NoteInput {
                title: " ".into(),
                body: String::new(),
                source_url: String::new(),
                category: "资料".into()
            })
            .is_err());
        assert!(store
            .create_note(NoteInput {
                title: "x".into(),
                body: String::new(),
                source_url: "javascript:alert(1)".into(),
                category: "资料".into()
            })
            .is_err());

        let task_view = store
            .create_task(TaskInput {
                title: "整理 ERP 异常数据".into(),
                details: "口头补充：先核对客户名单".into(),
                quadrant: 1,
                source: "ERP / 口头".into(),
                due_date: "2026-12-31".into(),
                completed: false,
                note_ids: vec![note_id.clone(), "missing-note-id".into()],
            })
            .unwrap();
        assert_eq!(task_view.tasks.len(), 1);
        let task = &task_view.tasks[0];
        let task_id = task.id.clone();
        assert_eq!(task.quadrant, 1);
        assert_eq!(task.note_ids, vec![note_id.clone()]);
        assert_eq!(task.materials.len(), 0);
        for (bad_q, bad_date) in [(0, ""), (5, ""), (2, "2026-02-30"), (2, "not-a-date")] {
            assert!(store
                .create_task(TaskInput {
                    title: "x".into(),
                    details: String::new(),
                    quadrant: bad_q,
                    source: String::new(),
                    due_date: bad_date.into(),
                    completed: false,
                    note_ids: vec![]
                })
                .is_err());
        }
        let raw = fs::read_to_string(tmp.vault()).unwrap();
        for plaintext in [
            "ERP 导出字段说明",
            "整理 ERP 异常数据",
            "先核对客户名单",
            "https://erp.example.test/report",
        ] {
            assert!(
                !raw.contains(plaintext),
                "workspace plaintext leaked to disk: {plaintext}"
            );
        }
        store.lock();
        let reopened = store.unlock(MASTER).unwrap();
        assert_eq!(reopened.entries.len(), 0);
        let view = store.workspace().unwrap();
        assert_eq!(view.tasks[0].title, "整理 ERP 异常数据");
        assert_eq!(view.notes[0].body, "第一行\n第二行：虚构数据");

        let changed_note = store
            .update_note(
                &note_id,
                NoteInput {
                    title: "ERP 字段说明 v2".into(),
                    body: "更新".into(),
                    source_url: String::new(),
                    category: "笔记".into(),
                },
            )
            .unwrap();
        assert_eq!(changed_note.notes[0].category, "笔记");
        let done = store
            .update_task(
                &task_id,
                TaskInput {
                    title: "整理 ERP 异常数据".into(),
                    details: "已完成核对".into(),
                    quadrant: 2,
                    source: "ERP".into(),
                    due_date: String::new(),
                    completed: true,
                    note_ids: vec![note_id.clone()],
                },
            )
            .unwrap();
        assert!(done.tasks[0].completed);
        assert_eq!(done.tasks[0].quadrant, 2);
        let note_removed = store.delete_note(&note_id).unwrap();
        assert!(note_removed.notes.is_empty());
        assert!(
            note_removed.tasks[0].note_ids.is_empty(),
            "deleting a note unlinks it from tasks"
        );
        assert!(!note_removed.tasks[0].completed || note_removed.tasks[0].details == "已完成核对");
        let emptied = store.delete_task(&task_id).unwrap();
        assert!(emptied.tasks.is_empty());
        store.lock();
        store.unlock(MASTER).unwrap();
        assert!(store.workspace().unwrap().tasks.is_empty());
        assert!(store.workspace().unwrap().notes.is_empty());
    }

    #[test]
    fn material_link_copy_move_stay_local_and_snapshot_only_has_names() {
        let tmp = Temp::new();
        let store = VaultStore::new(tmp.vault(), false);
        store.create_protected(MASTER).unwrap();
        let task_id = store
            .create_task(TaskInput {
                title: "准备客户走访资料".into(),
                details: String::new(),
                quadrant: 2,
                source: "微信".into(),
                due_date: String::new(),
                completed: false,
                note_ids: vec![],
            })
            .unwrap()
            .tasks[0]
            .id
            .clone();
        let sources = tmp.0.join("系统资料");
        fs::create_dir_all(&sources).unwrap();
        let linked_path = sources.join("mapped-secret.txt");
        let copied_path = sources.join("copy-secret.txt");
        let moved_path = sources.join("move-secret.txt");
        fs::write(&linked_path, "mapped-sentinel-content").unwrap();
        fs::write(&copied_path, "copied-sentinel-content").unwrap();
        fs::write(&moved_path, "moved-sentinel-content").unwrap();

        let linked = store
            .attach_material_path("task", &task_id, "link", &linked_path)
            .unwrap();
        let mapped = &linked.tasks[0].materials[0];
        assert_eq!(mapped.name, "mapped-secret.txt");
        let info = mapped.local.as_ref().unwrap();
        assert_eq!(info.mode, MaterialMode::Link);
        assert!(info.available && !info.managed);
        assert_eq!(
            PathBuf::from(&info.path).canonicalize().unwrap(),
            linked_path.canonicalize().unwrap()
        );
        assert_eq!(
            fs::read_to_string(&linked_path).unwrap(),
            "mapped-sentinel-content"
        );

        let copied = store
            .attach_material_path("task", &task_id, "copy", &copied_path)
            .unwrap();
        let copied_id = copied.tasks[0]
            .materials
            .iter()
            .find(|m| m.name == "copy-secret.txt")
            .unwrap()
            .id
            .clone();
        let copied_local = copied.tasks[0]
            .materials
            .iter()
            .find(|m| m.id == copied_id)
            .unwrap()
            .local
            .clone()
            .unwrap();
        assert_eq!(copied_local.mode, MaterialMode::Copy);
        assert!(copied_local.available && copied_local.managed);
        assert_eq!(
            fs::read_to_string(&copied_local.path).unwrap(),
            "copied-sentinel-content"
        );
        assert_eq!(
            fs::read_to_string(&copied_path).unwrap(),
            "copied-sentinel-content",
            "copy keeps the original file"
        );
        assert!(PathBuf::from(&copied_local.path)
            .canonicalize()
            .unwrap()
            .starts_with(store.managed_root().canonicalize().unwrap()));

        let moved = store
            .attach_material_path("task", &task_id, "move", &moved_path)
            .unwrap();
        let moved_local = moved.tasks[0]
            .materials
            .iter()
            .find(|m| m.name == "move-secret.txt")
            .unwrap()
            .local
            .clone()
            .unwrap();
        assert_eq!(moved_local.mode, MaterialMode::Move);
        assert!(moved_local.available && moved_local.managed);
        assert_eq!(
            fs::read_to_string(&moved_local.path).unwrap(),
            "moved-sentinel-content"
        );
        assert!(
            !moved_path.exists(),
            "move removes the original after storing the managed file"
        );
        assert!(PathBuf::from(&moved_local.path)
            .canonicalize()
            .unwrap()
            .starts_with(store.managed_root().canonicalize().unwrap()));

        // A directory, missing path and unknown mode must not create a material.
        assert!(store
            .attach_material_path("task", &task_id, "link", &sources)
            .is_err());
        assert!(store
            .attach_material_path("task", &task_id, "link", &sources.join("absent.txt"))
            .is_err());
        assert!(store
            .attach_material_path("task", &task_id, "teleport", &linked_path)
            .is_err());
        assert!(store
            .attach_material_path("entry", &task_id, "link", &linked_path)
            .is_err());
        assert_eq!(store.workspace().unwrap().tasks[0].materials.len(), 3);

        let snapshot = serde_json::to_string(&store.sync_snapshot().unwrap()).unwrap();
        for expected in [
            "mapped-secret.txt",
            "copy-secret.txt",
            "move-secret.txt",
            "\"kind\":\"task\"",
            "\"materials\"",
        ] {
            assert!(
                snapshot.contains(expected),
                "snapshot should contain {expected}: {snapshot}"
            );
        }
        for secret in [
            "mapped-sentinel-content",
            "copied-sentinel-content",
            "moved-sentinel-content",
            &linked_path.to_string_lossy().replace('\\', "\\\\"),
            &copied_local.path,
            "materialLocations",
            "materialLocations",
            "\\\"mode\\\":\\\"move\\\"",
        ] {
            assert!(
                !snapshot.contains(secret),
                "local path/content/mode leaked into sync snapshot: {secret}"
            );
        }

        // Detach drops the synced ref and local mapping only when unreferenced.
        // It never deletes the mapped source or the app-managed copy.
        let detached = store.detach_material("task", &task_id, &copied_id).unwrap();
        assert!(detached.tasks[0]
            .materials
            .iter()
            .all(|m| m.id != copied_id));
        assert_eq!(detached.tasks[0].materials.len(), 2);
        assert!(
            Path::new(&copied_local.path).is_file(),
            "detach must not delete managed files"
        );
        assert!(fs::read_to_string(&copied_path).unwrap() == "copied-sentinel-content");
        assert!(store
            .attach_material_path("task", &task_id, "link", &sources)
            .is_err());
        assert_eq!(store.workspace().unwrap().tasks[0].materials.len(), 2);

        store.lock();
        store.unlock(MASTER).unwrap();
        let reopened = store.workspace().unwrap();
        let relinked = reopened.tasks[0]
            .materials
            .iter()
            .find(|m| m.name == "move-secret.txt")
            .unwrap();
        assert!(relinked.local.as_ref().unwrap().available);
        assert_eq!(relinked.local.as_ref().unwrap().mode, MaterialMode::Move);
    }

    #[test]
    fn v2_envelope_migrates_atomically_to_current_and_retains_entries() {
        let tmp = Temp::new();
        let mut vault_key = [0u8; 32];
        fill_os_random(&mut vault_key).unwrap();
        let mut sync = SyncMeta::new();
        let device = sync.device_id.clone();
        sync.records.insert(
            "legacy-account".into(),
            RecordMeta {
                kind: RecordKind::Entry,
                version: [(device, 1)].into_iter().collect(),
                deleted: false,
                conflict_of: None,
                created_by: sync.device_id.clone(),
            },
        );
        let data = VaultData {
            entries: vec![Entry {
                id: "legacy-account".into(),
                account: "old@example.test".into(),
                password: "legacy-password-2".into(),
                url: "https://example.test".into(),
                notes: "keep".into(),
                hint: String::new(),
                created_at: 100,
                updated_at: 120,
            }],
            tasks: vec![],
            notes: vec![],
            material_locations: BTreeMap::new(),
            remembered_patterns: vec![],
            sync,
            legacy_master: None,
        };
        let envelope = Envelope {
            schema: V2_SCHEMA,
            access: Some(make_slot(ACCESS, &vault_key).unwrap()),
            master: Some(make_slot(MASTER, &vault_key).unwrap()),
            nonce: String::new(),
            ciphertext: String::new(),
            local_unlock: None,
            master_hint: Some("旧主密码提醒".into()),
            access_hint: Some("旧访问密码提醒".into()),
            legacy_kdf: None,
        };
        let encoded = seal_envelope(&envelope, &data, &vault_key).unwrap();
        fs::write(tmp.vault(), encoded.as_bytes()).unwrap();
        let old = fs::read(tmp.vault()).unwrap();
        let store = VaultStore::new(tmp.vault(), false);
        assert!(store.unlock("neither of the old passwords").is_err());
        // The legacy access password (what 0.2–0.6 asked for at startup) is
        // accepted and becomes the single master password.
        let opened = store.unlock(ACCESS).unwrap();
        assert_eq!(opened.entries.len(), 1);
        assert_eq!(opened.entries[0].password, "legacy-password-2");
        assert!(opened.password_protected);
        let envelope: Envelope = serde_json::from_slice(&fs::read(tmp.vault()).unwrap()).unwrap();
        assert_eq!(envelope.schema, SCHEMA);
        assert!(envelope.master.is_some() && envelope.access.is_none());
        assert!(envelope.local_unlock.is_none());
        assert_eq!(envelope.master_hint.as_deref(), Some("旧访问密码提醒"));
        assert!(envelope.access_hint.is_none());
        assert_ne!(fs::read(tmp.vault()).unwrap(), old);
        let workspace = store.workspace().unwrap();
        assert!(workspace.tasks.is_empty() && workspace.notes.is_empty());
        let vk = Zeroizing::new(vault_key);
        let decoded = decode_payload(&envelope, &vk).unwrap();
        assert_eq!(decoded.entries[0].account, "old@example.test");
        assert!(
            decoded.tasks.is_empty()
                && decoded.notes.is_empty()
                && decoded.material_locations.is_empty()
        );
        store.lock();
        // Only the password that was used for the upgrade survives; the old
        // separate master password is retired along with the access slot.
        assert!(store.unlock(MASTER).is_err());
        assert!(store.unlock(ACCESS).unwrap().password_protected);
        assert!(store.authorize_master(ACCESS).is_ok());
        assert!(store.change_master(ACCESS, UPDATED).is_ok());
        store.lock();
        assert!(store.unlock(ACCESS).is_err());
        assert!(store.unlock(MASTER).is_err());
        assert!(store.unlock(UPDATED).is_ok());
        assert!(store.authorize_master(UPDATED).is_ok());
    }

    #[test]
    fn remembered_patterns_are_encrypted_editable_forgettable_and_local_only() {
        let tmp = Temp::new();
        let store = VaultStore::new(tmp.vault(), false);
        store.create_protected(MASTER).unwrap();
        let options = PatternOptions {
            prefix: "Firm-".into(),
            url: "https://login.example.com/team".into(),
            length: 8,
            source: crate::generator::UrlSource::Domain,
            avoid_ambiguous: true,
            extra: "!".into(),
            policy: crate::generator::PatternPolicy {
                require_upper: true,
                require_lower: true,
                forbid_symbols: true,
            },
        };
        let input = RememberedPatternInput {
            id: None,
            name: "公司邮箱规则".into(),
            options: options.clone(),
        };
        let (rules, saved) = store.remember_pattern(input).unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(saved.name, "公司邮箱规则");
        assert_eq!(saved.options, options);
        assert!(Uuid::parse_str(&saved.id).is_ok());
        // Prefix/name are sensitive local conventions: neither the vault file
        // nor a sync snapshot may contain plaintext or the remembered list.
        let disk = fs::read_to_string(tmp.vault()).unwrap();
        assert!(!disk.contains("公司邮箱规则") && !disk.contains("Firm-"));
        let snapshot = serde_json::to_string(&store.sync_snapshot().unwrap()).unwrap();
        assert!(!snapshot.contains("公司邮箱") && !snapshot.contains("Firm-"));
        assert!(!snapshot.contains("rememberedPatterns"));

        // Update by id preserves creation timestamp and changes persisted form.
        let mut changed = options.clone();
        changed.prefix = "Team-".into();
        let (rules, updated) = store
            .remember_pattern(RememberedPatternInput {
                id: Some(saved.id.clone()),
                name: "公司邮箱新版".into(),
                options: changed.clone(),
            })
            .unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(updated.id, saved.id);
        assert_eq!(updated.created_at, saved.created_at);
        assert!(updated.updated_at > saved.updated_at);
        assert_eq!(updated.options, changed);
        assert!(store
            .remember_pattern(RememberedPatternInput {
                id: None,
                name: "   ".into(),
                options: options.clone()
            })
            .is_err());

        // Rules are encrypted payload data: a fresh unlock can list them, but
        // daily access verification is still required after a wrong password.
        store.lock();
        store.unlock(MASTER).unwrap();
        let loaded = store.remembered_patterns().unwrap();
        assert_eq!(loaded[0].name, "公司邮箱新版");
        assert!(store.authorize_master(MASTER).is_ok());
        assert_eq!(
            store.authorize_master("wrong-password").unwrap_err(),
            "主密码不正确"
        );
        assert!(store.authorize_master(ACCESS).is_err());

        let after_forget = store.forget_pattern(&saved.id).unwrap();
        assert!(after_forget.is_empty());
        assert!(store.forget_pattern(&saved.id).is_err());
        let disk_after = fs::read_to_string(tmp.vault()).unwrap();
        assert!(!disk_after.contains("Team-") && !disk_after.contains("公司邮箱新版"));
    }

    #[test]
    fn real_v3_payload_without_patterns_migrates_to_current_and_keeps_workspace() {
        let tmp = Temp::new();
        let seed = VaultStore::new(tmp.vault(), false);
        seed.create_protected(MASTER).unwrap();
        seed.create_entry(entry()).unwrap();
        seed.create_task(TaskInput {
            title: "旧版任务".into(),
            details: "v3 中已保存的详情".into(),
            quadrant: 2,
            source: "ERP".into(),
            due_date: "2026-12-31".into(),
            completed: false,
            note_ids: vec![],
        })
        .unwrap();
        seed.create_note(NoteInput {
            title: "旧版笔记".into(),
            body: "v3 中已保存的正文".into(),
            source_url: "https://notes.example.test/v3".into(),
            category: "数据".into(),
        })
        .unwrap();
        let data = {
            let session = seed.session();
            session.data().unwrap().clone()
        };
        // Simulate a genuine 0.3 payload: schema 3 and no rememberedPatterns key.
        let mut legacy_json = serde_json::to_value(&data).unwrap();
        legacy_json
            .as_object_mut()
            .unwrap()
            .remove("remembered_patterns");
        assert!(legacy_json.get("remembered_patterns").is_none());
        let mut legacy_v3 = [0u8; 32];
        fill_os_random(&mut legacy_v3).unwrap();
        let nonce = [7u8; 12];
        let plain = Zeroizing::new(serde_json::to_vec(&legacy_json).unwrap());
        let payload_key = payload_key(&legacy_v3).unwrap();
        let ciphertext = Aes256Gcm::new_from_slice(payload_key.as_ref())
            .unwrap()
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &plain,
                    aad: &payload_aad(&nonce),
                },
            )
            .unwrap();
        let envelope = Envelope {
            schema: V3_SCHEMA,
            access: Some(make_slot(ACCESS, &legacy_v3).unwrap()),
            master: Some(make_slot(MASTER, &legacy_v3).unwrap()),
            nonce: STANDARD.encode(nonce),
            ciphertext: STANDARD.encode(ciphertext),
            local_unlock: None,
            master_hint: None,
            access_hint: None,
            legacy_kdf: None,
        };
        let old_bytes = serde_json::to_vec(&envelope).unwrap();
        fs::write(tmp.vault(), &old_bytes).unwrap();
        seed.lock();
        let opened = seed.unlock(MASTER).unwrap();
        assert_eq!(opened.entries.len(), 1);
        assert_eq!(opened.entries[0].password, "P@ssword-9");
        let envelope_now: Envelope =
            serde_json::from_slice(&fs::read(tmp.vault()).unwrap()).unwrap();
        assert_eq!(envelope_now.schema, SCHEMA);
        assert_ne!(fs::read(tmp.vault()).unwrap(), old_bytes);
        let workspace = seed.workspace().unwrap();
        assert_eq!(workspace.tasks[0].title, "旧版任务");
        assert_eq!(workspace.tasks[0].details, "v3 中已保存的详情");
        assert_eq!(workspace.notes[0].title, "旧版笔记");
        assert_eq!(workspace.notes[0].body, "v3 中已保存的正文");
        assert_eq!(
            workspace.notes[0].source_url,
            "https://notes.example.test/v3"
        );
        assert!(seed.remembered_patterns().unwrap().is_empty());
        seed.lock();
        seed.unlock(MASTER).expect("access slot survives migration");
        assert!(
            seed.authorize_master(MASTER).is_ok(),
            "master slot survives migration"
        );
    }

    #[test]
    fn passwordless_token_is_encrypted_random_device_only_revocable_and_survives_protection_changes(
    ) {
        let tmp = Temp::new();
        let seed = VaultStore::new(tmp.vault(), false);
        let token = [0x5a; 32];
        let token_b64 = STANDARD.encode(token);
        let opened = seed.create_passwordless(&token).unwrap();
        assert!(!opened.password_protected);
        seed.create_entry(entry()).unwrap();
        let first_disk = fs::read(tmp.vault()).unwrap();
        let envelope: Envelope = serde_json::from_slice(&first_disk).unwrap();
        assert_eq!(envelope.schema, SCHEMA);
        assert!(envelope.master.is_none());
        let slot = envelope.local_unlock.as_ref().unwrap();
        assert_eq!(STANDARD.decode(&slot.nonce).unwrap().len(), 12);
        assert_eq!(STANDARD.decode(&slot.wrapped_key).unwrap().len(), 48);
        assert!(!String::from_utf8_lossy(&first_disk).contains(&token_b64));
        assert!(String::from_utf8_lossy(&first_disk).contains("\"localUnlock\""));
        assert!(!String::from_utf8_lossy(&first_disk).contains("argon2id13"));
        seed.lock();
        let wrong = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
        assert!(seed.unlock_local(wrong).err().unwrap().contains("失效"));
        let opened = seed.unlock_local(&token_b64).unwrap();
        assert!(!opened.password_protected);
        assert_eq!(opened.entries[0].password, "P@ssword-9");
        seed.create_entry(other("second@example.com", "Synthetic-Password-2"))
            .unwrap();
        // Turning password protection on swaps the local slot for one master slot.
        seed.enable_password("Synthetic replacement master 2")
            .unwrap();
        let second_disk = fs::read(tmp.vault()).unwrap();
        let second_envelope: Envelope = serde_json::from_slice(&second_disk).unwrap();
        assert_ne!(
            first_disk, second_disk,
            "enabling protection rewrites the envelope with fresh material"
        );
        assert!(second_envelope.local_unlock.is_none());
        assert!(second_envelope.master.is_some());
        assert!(String::from_utf8_lossy(&second_disk).contains("argon2id13"));
        seed.lock();
        assert!(seed.unlock_local(&token_b64).is_err());
        let reopened = seed.unlock("Synthetic replacement master 2").unwrap();
        assert!(reopened.password_protected);
        assert_eq!(reopened.entries.len(), 2);
        assert!(seed
            .authorize_master("Synthetic replacement master 2")
            .is_ok());
        // Turning protection off issues a brand-new random device slot.
        let fresh = [0x6b; 32];
        seed.disable_password("Synthetic replacement master 2", &fresh)
            .unwrap();
        let third_disk = fs::read(tmp.vault()).unwrap();
        let third: Envelope = serde_json::from_slice(&third_disk).unwrap();
        assert!(third.master.is_none() && third.access.is_none());
        assert!(third.local_unlock.is_some());
        assert_ne!(third_disk, second_disk);
        seed.lock();
        assert!(seed.unlock_local(&token_b64).is_err());
        let auto = seed.unlock_local(&STANDARD.encode(fresh)).unwrap();
        assert_eq!(auto.entries.len(), 2);
        assert_eq!(seed.status().unwrap()["passwordProtected"], false);
    }

    #[test]
    fn actual_v4_envelope_without_local_slot_migrates_to_current() {
        let tmp = Temp::new();
        let seed = VaultStore::new(tmp.vault(), false);
        seed.create_protected(MASTER).unwrap();
        seed.create_entry(entry()).unwrap();
        seed.remember_pattern(RememberedPatternInput {
            id: None,
            name: "v4规则".into(),
            options: PatternOptions {
                prefix: "Firm-".into(),
                url: "https://login.example.com/team".into(),
                length: 8,
                source: crate::generator::UrlSource::Domain,
                avoid_ambiguous: true,
                extra: "!".into(),
                policy: crate::generator::PatternPolicy::default(),
            },
        })
        .unwrap();
        let mut old_envelope: Envelope =
            serde_json::from_slice(&fs::read(tmp.vault()).unwrap()).unwrap();
        old_envelope.schema = V4_SCHEMA;
        old_envelope.local_unlock = None;
        let old_bytes = serde_json::to_vec(&old_envelope).unwrap();
        fs::write(tmp.vault(), &old_bytes).unwrap();
        seed.lock();
        let opened = seed.unlock(MASTER).unwrap();
        assert_eq!(opened.entries[0].account, "demo@example.com");
        let migrated_bytes = fs::read(tmp.vault()).unwrap();
        assert_ne!(migrated_bytes, old_bytes);
        let migrated: Envelope = serde_json::from_slice(&migrated_bytes).unwrap();
        assert_eq!(migrated.schema, SCHEMA);
        assert!(migrated.local_unlock.is_none());
        assert_eq!(seed.remembered_patterns().unwrap().len(), 1);
        assert_eq!(seed.remembered_patterns().unwrap()[0].name, "v4规则");
    }

    #[test]
    fn actual_v5_envelope_with_local_slot_migrates_passwordless_to_schema7() {
        let tmp = Temp::new();
        let seed = VaultStore::new(tmp.vault(), false);
        let token = [0x31u8; 32];
        let token_b64 = STANDARD.encode(token);
        seed.create_passwordless(&token).unwrap();
        let mut with_hint = entry();
        with_hint.hint = "迁移后保留的账户密码提醒".into();
        let saved = seed.create_entry(with_hint).unwrap();
        let mut old_envelope: Envelope =
            serde_json::from_slice(&fs::read(tmp.vault()).unwrap()).unwrap();
        assert_eq!(old_envelope.schema, SCHEMA);
        let vk = unwrap_local_unlock(old_envelope.local_unlock.as_ref().unwrap(), &token).unwrap();
        // Rebuild as a genuine 0.5/0.6 vault in 免密模式: local slot plus the old
        // master/access slots and public hints.
        old_envelope.schema = V6_SCHEMA;
        old_envelope.access = Some(make_slot(ACCESS, &vk).unwrap());
        old_envelope.master = Some(make_slot(MASTER, &vk).unwrap());
        old_envelope.master_hint = Some("旧版公开提示".into());
        old_envelope.access_hint = Some("旧版访问提示".into());
        let old_bytes = serde_json::to_vec(&old_envelope).unwrap();
        fs::write(tmp.vault(), &old_bytes).unwrap();
        seed.lock();
        let auto = seed.unlock_local(&token_b64).unwrap();
        assert!(!auto.password_protected);
        assert_eq!(auto.entries[0].id, saved.id);
        assert_eq!(auto.entries[0].hint, "迁移后保留的账户密码提醒");
        let migrated: Envelope = serde_json::from_slice(&fs::read(tmp.vault()).unwrap()).unwrap();
        assert_eq!(migrated.schema, SCHEMA);
        assert!(migrated.local_unlock.is_some());
        assert!(migrated.master.is_none() && migrated.access.is_none());
        assert!(migrated.master_hint.is_none() && migrated.access_hint.is_none());
        let raw = String::from_utf8(fs::read(tmp.vault()).unwrap()).unwrap();
        assert!(!raw.contains("旧版访问提示") && !raw.contains("旧版公开提示"));
        assert_ne!(fs::read(tmp.vault()).unwrap(), old_bytes);
        // A vault that was in passwordless mode stays passwordless after upgrade;
        // its retired passwords no longer open it.
        seed.lock();
        assert!(seed.unlock(ACCESS).is_err());
        assert!(seed.unlock(MASTER).is_err());
        assert!(seed.unlock_local(&token_b64).is_ok());
    }

    #[test]
    fn master_password_hint_is_public_guarded_editable_and_account_hints_stay_encrypted() {
        let tmp = Temp::new();
        let seed = VaultStore::new(tmp.vault(), false);
        let token = [0x24u8; 32];
        seed.create_passwordless(&token).unwrap();
        // Passwordless vaults have no password prompt, therefore no public hint.
        assert_eq!(seed.status().unwrap()["hints"]["masterHint"], Value::Null);
        assert!(seed.set_password_hints(MASTER, Some("提醒")).is_err());
        seed.enable_password(MASTER).unwrap();
        let hints = seed
            .set_password_hints(MASTER, Some("  第一只宠物的名字  "))
            .unwrap();
        assert_eq!(hints.master_hint.as_deref(), Some("第一只宠物的名字"));
        let raw_initial = String::from_utf8(fs::read(tmp.vault()).unwrap()).unwrap();
        assert!(raw_initial.contains("第一只宠物的名字"));
        assert!(!raw_initial.contains(MASTER));
        assert!(!raw_initial.contains("\"accessHint\""));
        assert_eq!(
            seed.status().unwrap()["hints"]["masterHint"],
            "第一只宠物的名字"
        );
        assert!(seed
            .set_password_hints("wrong master", Some("合法提醒"))
            .is_err());
        assert!(seed
            .set_password_hints(MASTER, Some(&"提".repeat(MAX_HINT + 1)))
            .err()
            .unwrap()
            .contains("不能超过"));
        assert!(seed
            .set_password_hints(MASTER, Some("right horse ocean lamp 的后半段"))
            .err()
            .unwrap()
            .contains("密码提示不能包含密码"));
        assert_eq!(
            seed.status().unwrap()["hints"]["masterHint"],
            "第一只宠物的名字",
            "rejected hints never alter the stored public reminder"
        );
        let hints = seed
            .set_password_hints(MASTER, Some("  新提醒：三段回忆  "))
            .unwrap();
        assert_eq!(hints.master_hint.as_deref(), Some("新提醒：三段回忆"));
        assert!(seed
            .set_password_hints(MASTER, None)
            .unwrap()
            .master_hint
            .is_none());
        seed.set_password_hints(MASTER, Some("新提醒：三段回忆"))
            .unwrap();
        let raw_after_hints = String::from_utf8(fs::read(tmp.vault()).unwrap()).unwrap();
        assert!(raw_after_hints.contains("新提醒：三段回忆"));
        assert!(!raw_after_hints.contains(MASTER));

        let mut input = entry();
        input.hint = "  网站首字母加固定数字  ".into();
        let saved = seed.create_entry(input).unwrap();
        assert_eq!(saved.hint, "网站首字母加固定数字");
        let raw_with_entry = String::from_utf8(fs::read(tmp.vault()).unwrap()).unwrap();
        assert!(!raw_with_entry.contains("网站首字母加固定数字"));
        assert!(!raw_with_entry.contains("P@ssword-9"));
        let mut bad_entry = entry();
        bad_entry.hint = "密码就是 P@ssword-9".into();
        assert!(seed.create_entry(bad_entry).is_err());
        seed.lock();
        let opened = seed.unlock(MASTER).unwrap();
        assert_eq!(opened.entries[0].hint, "网站首字母加固定数字");
        let mut update = entry();
        update.hint = "更新后的账户回忆线索".into();
        let revised = seed.update_entry(&saved.id, update).unwrap();
        assert_eq!(revised.hint, "更新后的账户回忆线索");
        seed.lock();
        assert_eq!(
            seed.unlock(MASTER).unwrap().entries[0].hint,
            "更新后的账户回忆线索"
        );

        // Password changes clear stale public reminders, never account hints.
        seed.change_master(MASTER, UPDATED).unwrap();
        let cleared: Envelope = serde_json::from_slice(&fs::read(tmp.vault()).unwrap()).unwrap();
        assert!(cleared.master_hint.is_none() && cleared.access_hint.is_none());
        assert_eq!(seed.status().unwrap()["hints"]["masterHint"], Value::Null);
        assert!(seed
            .set_password_hints(UPDATED, Some("新主密码的新提醒"))
            .is_ok());
        assert_eq!(
            seed.status().unwrap()["hints"]["masterHint"],
            "新主密码的新提醒"
        );
        // Disabling password protection removes the master slot and its hint.
        let fresh = [0x55u8; 32];
        seed.disable_password(UPDATED, &fresh).unwrap();
        assert_eq!(seed.status().unwrap()["hints"]["masterHint"], Value::Null);
        let raw_off = String::from_utf8(fs::read(tmp.vault()).unwrap()).unwrap();
        assert!(!raw_off.contains("新主密码的新提醒") && !raw_off.contains("\"master\""));
        seed.lock();
        let auto = seed.unlock_local(&STANDARD.encode(fresh)).unwrap();
        assert_eq!(auto.entries[0].hint, "更新后的账户回忆线索");
    }
}
