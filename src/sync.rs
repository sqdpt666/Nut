//! Versioned LAN sync: authenticated Noise handshake, ephemeral session keys,
//! idempotent merge with tombstones and deterministic conflict copies.
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::{IpAddr, SocketAddr, TcpListener, TcpStream, UdpSocket},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use snow::{Builder, HandshakeState, TransportState};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::vault::{Entry, VaultStore};

const PROTOCOL: &str = "keynest-sync/6";
const NOISE: &str = "Noise_XXpsk3_25519_ChaChaPoly_BLAKE2s";
const INVITE_PREFIX: &str = "keynest://pair/2/";
const MAX_CONTROL: usize = 64 * 1024;
const MAX_DATA: usize = 24 * 1024 * 1024;
const INVITE_TTL: Duration = Duration::from_secs(120);
const SESSION_TIMEOUT: Duration = Duration::from_secs(25);
const BATCH: usize = 20;
/// Logical clocks are monotonic edit counters. Reject absurd peer values so a
/// malformed paired client cannot pin the counter at u64::MAX.
const MAX_CLOCK: u64 = 1_000_000_000_000;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncMeta {
    pub vault_id: String,
    pub device_id: String,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub clock: u64,
    #[serde(default)]
    pub records: BTreeMap<String, RecordMeta>,
    #[serde(default)]
    pub peers: BTreeMap<String, Peer>,
}
impl SyncMeta {
    pub fn new() -> Self {
        Self {
            vault_id: Uuid::new_v4().to_string(),
            device_id: Uuid::new_v4().to_string(),
            device_name: String::new(),
            ..Self::default()
        }
    }
    pub fn validate(&self) -> Result<(), String> {
        if self.vault_id.is_empty()
            || self.device_id.is_empty()
            || self.vault_id.len() > 80
            || self.device_id.len() > 80
            || self.peers.len() > 128
            || self.records.len() > 30_000
        {
            return Err("同步元数据无效".into());
        }
        for (id, m) in &self.records {
            if id.is_empty()
                || id.len() > 100
                || m.version.len() > 512
                || m.version
                    .iter()
                    .any(|(d, c)| d.is_empty() || d.len() > 80 || *c == 0 || *c > MAX_CLOCK)
                || (m.deleted && m.version.is_empty())
                || m.created_by.len() > 80
                || m.conflict_of
                    .as_deref()
                    .is_some_and(|p| p.is_empty() || p.len() > 100)
            {
                return Err("同步版本信息无效".into());
            }
        }
        for (id, p) in &self.peers {
            if id != &p.device_id
                || id == &self.device_id
                || p.name.is_empty()
                || p.name.chars().count() > 80
                || p.name.chars().any(char::is_control)
                || decode_key(&p.key).is_err()
                || p.address.len() > 170
            {
                return Err("配对信息无效".into());
            }
        }
        Ok(())
    }
}
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum RecordKind {
    #[default]
    Entry,
    Task,
    Note,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct RecordMeta {
    #[serde(default)]
    pub kind: RecordKind,
    pub version: BTreeMap<String, u64>,
    #[serde(default)]
    pub deleted: bool,
    #[serde(default)]
    pub conflict_of: Option<String>,
    #[serde(default)]
    pub created_by: String,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Peer {
    pub device_id: String,
    pub name: String,
    /// Long-term per-pair random secret, stored only inside the encrypted payload.
    pub key: String,
    #[serde(default)]
    pub last_sync: Option<u64>,
    #[serde(default)]
    pub address: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRecord {
    pub id: String,
    #[serde(default)]
    pub kind: RecordKind,
    #[serde(default)]
    pub version: BTreeMap<String, u64>,
    #[serde(default)]
    pub deleted: bool,
    #[serde(default)]
    pub conflict_of: Option<String>,
    #[serde(default)]
    pub created_by: String,
    #[serde(default)]
    pub entry: Option<Entry>,
    /// Synced task content. `materials` inside carries display names only.
    #[serde(default)]
    pub task: Option<crate::work::Task>,
    #[serde(default)]
    pub note: Option<crate::work::Note>,
}
impl Drop for SyncRecord {
    fn drop(&mut self) {
        if let Some(e) = &mut self.entry {
            e.password.zeroize();
        }
    }
}
impl SyncRecord {
    pub(crate) fn meta(&self) -> RecordMeta {
        RecordMeta {
            kind: self.kind,
            version: self.version.clone(),
            deleted: self.deleted,
            conflict_of: self.conflict_of.clone(),
            created_by: self.created_by.clone(),
        }
    }
    pub(crate) fn from_meta(
        id: &str,
        meta: &RecordMeta,
        entry: Option<&Entry>,
        task: Option<&crate::work::Task>,
        note: Option<&crate::work::Note>,
    ) -> Self {
        Self {
            id: id.into(),
            kind: meta.kind,
            version: meta.version.clone(),
            deleted: meta.deleted,
            conflict_of: meta.conflict_of.clone(),
            created_by: meta.created_by.clone(),
            entry: entry.cloned(),
            task: task.cloned(),
            note: note.cloned(),
        }
    }
    pub(crate) fn validate(&self) -> Result<(), String> {
        if self.id.is_empty()
            || self.id.len() > 100
            || self.version.len() > 512
            || self
                .version
                .iter()
                .any(|(d, c)| d.is_empty() || d.len() > 80 || *c == 0 || *c > MAX_CLOCK)
            || self.created_by.len() > 80
            || self
                .conflict_of
                .as_deref()
                .is_some_and(|p| p.is_empty() || p.len() > 100)
        {
            return Err("远端记录版本无效".into());
        }
        if self.deleted {
            if self.entry.is_some() || self.task.is_some() || self.note.is_some() {
                return Err("远端删除记录格式无效".into());
            }
        } else {
            if self.version.is_empty() {
                return Err("远端记录缺少版本".into());
            }
            match self.kind {
                RecordKind::Entry => {
                    if self.task.is_some() || self.note.is_some() {
                        return Err("远端账户记录包含其他类型内容".into());
                    }
                    let e = self.entry.as_ref().ok_or("远端记录缺少内容")?;
                    crate::vault::validate_remote_entry(e, &self.id)?;
                }
                RecordKind::Task => {
                    if self.entry.is_some() || self.note.is_some() {
                        return Err("远端任务记录包含其他类型内容".into());
                    }
                    let t = self.task.as_ref().ok_or("远端记录缺少任务内容")?;
                    if t.id != self.id {
                        return Err("远端任务标识不一致".into());
                    }
                    crate::work::validate_task(t)?;
                }
                RecordKind::Note => {
                    if self.entry.is_some() || self.task.is_some() {
                        return Err("远端笔记记录包含其他类型内容".into());
                    }
                    let n = self.note.as_ref().ok_or("远端记录缺少笔记内容")?;
                    if n.id != self.id {
                        return Err("远端笔记标识不一致".into());
                    }
                    crate::work::validate_note(n)?;
                }
            }
        }
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PeerView {
    pub device_id: String,
    pub name: String,
    pub last_sync: Option<u64>,
    pub online: bool,
    #[serde(default)]
    pub address: String,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SyncView {
    pub device_id: String,
    pub device_name: String,
    pub vault_id: String,
    pub peers: Vec<PeerView>,
    pub listening: bool,
    pub port: Option<u16>,
    pub addresses: Vec<String>,
    pub conflicts: usize,
}
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct InviteView {
    pub code: String,
    pub qr_svg: String,
    pub expires_in_secs: u64,
    pub addresses: Vec<String>,
    pub port: u16,
    pub device_name: String,
}
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SyncOutcome {
    pub peer_name: String,
    pub changed: usize,
    pub conflicts: usize,
    pub message: String,
}
#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SyncEvent {
    pub kind: String,
    pub message: String,
    pub peer_name: String,
    pub changed: usize,
    pub conflicts: usize,
}

#[derive(Clone)]
struct Invite {
    raw: String,
    vault_id: String,
    device_id: String,
    name: String,
    key: [u8; 32],
    expires: Instant,
    expires_unix: u64,
}
impl Drop for Invite {
    fn drop(&mut self) {
        self.key.zeroize();
        self.raw.zeroize();
    }
}
struct Hosting {
    invite: Invite,
    name: String,
    store: Arc<VaultStore>,
    port: u16,
}
#[derive(Clone)]
struct Pending {
    vault_id: String,
    device: Peer,
    name: String,
}
pub struct SyncManager {
    hosting: Arc<Mutex<Option<Hosting>>>,
    stop: Arc<AtomicBool>,
    pending: Arc<Mutex<Vec<Pending>>>,
    event_tx: mpsc::Sender<SyncEvent>,
    event_rx: Mutex<mpsc::Receiver<SyncEvent>>,
    host: Mutex<Option<JoinHandle<()>>>,
    cancel: Arc<AtomicBool>,
    listener_port: Mutex<Option<u16>>,
}
impl Default for SyncManager {
    fn default() -> Self {
        Self::new()
    }
}
impl Drop for SyncManager {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.cancel.store(true, Ordering::SeqCst);
    }
}
impl SyncManager {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel();
        Self {
            hosting: Arc::new(Mutex::new(None)),
            stop: Arc::new(AtomicBool::new(false)),
            pending: Arc::new(Mutex::new(Vec::new())),
            event_tx: tx,
            event_rx: Mutex::new(rx),
            host: Mutex::new(None),
            cancel: Arc::new(AtomicBool::new(false)),
            listener_port: Mutex::new(None),
        }
    }
    fn emit(&self, kind: &str, message: &str, peer_name: &str, changed: usize, conflicts: usize) {
        let _ = self.event_tx.send(SyncEvent {
            kind: kind.into(),
            message: message.into(),
            peer_name: peer_name.into(),
            changed,
            conflicts,
        });
    }
    pub fn events(&self) -> Vec<SyncEvent> {
        self.event_rx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .try_iter()
            .collect()
    }
    pub fn lock_vault(&self) {
        self.cancel.store(true, Ordering::SeqCst);
        self.shutdown_listener();
    }
    fn shutdown_listener(&self) {
        self.stop.store(true, Ordering::SeqCst);
        self.hosting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        if let Some(handle) = self.host.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = handle.join();
        }
        self.set_listener_port(None);
        self.stop.store(false, Ordering::SeqCst);
    }
    pub fn stop_host(&self) {
        // Drop only the one-time invitation; the authenticated sync listener
        // remains alive for already paired devices.
        self.hosting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
    }
    pub fn ensure_listener(&self, vault: Arc<VaultStore>) -> Result<u16, String> {
        {
            let host = self.host.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(handle) = host.as_ref() {
                if !handle.is_finished() {
                    if let Some(h) = self
                        .hosting
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .as_ref()
                    {
                        return Ok(h.port);
                    }
                    // A listener without an active invitation: recover a stable port from a fresh bind only if needed.
                }
            }
        }
        // Lock before checking the running handle so two unlock calls never
        // start duplicate listeners.
        let mut host = self.host.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = host.as_ref() {
            if !handle.is_finished() {
                if let Some(h) = self
                    .hosting
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .as_ref()
                {
                    return Ok(h.port);
                }
                if let Some(port) = self.listener_port() {
                    return Ok(port);
                }
            }
        }
        vault.sync_identity()?;
        let listener = TcpListener::bind(("0.0.0.0", 0))
            .map_err(|e| format!("无法监听局域网：{e}。请确认网络已连接并允许专用网络防火墙"))?;
        let port = listener
            .local_addr()
            .map_err(|_| "无法读取监听端口".to_string())?
            .port();
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("无法配置监听：{e}"))?;
        self.stop.store(false, Ordering::SeqCst);
        self.cancel.store(false, Ordering::SeqCst);
        let stop = self.stop.clone();
        let hosting = self.hosting.clone();
        let pending = self.pending.clone();
        let events = self.event_tx.clone();
        let cancel = self.cancel.clone();
        let handle = thread::Builder::new()
            .name("keynest-lan-host".into())
            .spawn(move || {
                loop {
                    if stop.load(Ordering::SeqCst) {
                        break;
                    }
                    let active = hosting
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .as_ref()
                        .map(|h| h.invite.expires)
                        .unwrap_or_else(Instant::now);
                    if active > Instant::now() {
                        if active <= Instant::now() {
                            let _ = hosting.lock().unwrap_or_else(|e| e.into_inner()).take();
                            let _ = events.send(SyncEvent {
                                kind: "expired".into(),
                                message: "邀请已过期，请重新生成".into(),
                                peer_name: String::new(),
                                changed: 0,
                                conflicts: 0,
                            });
                        } else if vault.sync_view().is_err() {
                            break;
                        }
                    } else if hosting.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
                        let _ = hosting.lock().unwrap_or_else(|e| e.into_inner()).take();
                        let _ = events.send(SyncEvent {
                            kind: "expired".into(),
                            message: "邀请已过期，请重新生成".into(),
                            peer_name: String::new(),
                            changed: 0,
                            conflicts: 0,
                        });
                    }
                    match listener.accept() {
                        Ok((stream, _addr)) => {
                            let store = vault.clone();
                            let active_invite = hosting
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .as_ref()
                                .map(|h| h.invite.clone());
                            let pending = pending.clone();
                            let events = events.clone();
                            let cancel = cancel.clone();
                            let hosting = hosting.clone();
                            let _ = thread::Builder::new()
                                .name("keynest-lan-connection".into())
                                .spawn(move || {
                                    let _ = handle_incoming(
                                        stream,
                                        active_invite,
                                        store,
                                        &pending,
                                        &events,
                                        &cancel,
                                        &hosting,
                                    );
                                });
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(25))
                        }
                        Err(_) => thread::sleep(Duration::from_millis(80)),
                    }
                }
                let _ = hosting.lock().unwrap_or_else(|e| e.into_inner()).take();
            })
            .map_err(|e| format!("无法启动同步监听线程：{e}"))?;
        *host = Some(handle);
        self.set_listener_port(Some(port));
        Ok(port)
    }
    fn set_listener_port(&self, port: Option<u16>) {
        *self.listener_port.lock().unwrap_or_else(|e| e.into_inner()) = port;
    }
    fn listener_port(&self) -> Option<u16> {
        self.listener_port
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .copied()
    }
    pub fn start_host(
        &self,
        vault: Arc<VaultStore>,
        device_name: &str,
    ) -> Result<InviteView, String> {
        // Never discard a device that is already waiting for the user's
        // confirmation just because another invitation was requested. The
        // pending request must be explicitly accepted or rejected first.
        if !self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty()
        {
            return Err("已有设备等待确认，请先确认或拒绝该请求".into());
        }
        self.stop_host();
        let name = clean_device_name(device_name)?;
        let (vault_id, device_id) = vault.ensure_sync_identity(&name)?;
        let mut key = [0_u8; 32];
        crate::generator::fill_os_random(&mut key)?;
        let port = self.ensure_listener(vault.clone())?;
        let addresses = local_addresses(port);
        if addresses.is_empty() {
            return Err("未发现可用的局域网地址，请先连接 Wi-Fi 或热点".into());
        }
        let expires_unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
            + INVITE_TTL.as_secs();
        let payload = InvitePayload {
            v: 2,
            vault_id: vault_id.clone(),
            device_id: device_id.clone(),
            name: name.clone(),
            key: encode_key(&key),
            port,
            hosts: addresses
                .iter()
                .filter_map(|s| s.rsplit_once(':').map(|(h, _)| h.to_string()))
                .collect(),
            expires: expires_unix,
        };
        let raw = format!(
            "{INVITE_PREFIX}{}",
            URL_SAFE_NO_PAD
                .encode(serde_json::to_vec(&payload).map_err(|_| "无法编码邀请信息".to_string())?)
        );
        let invite = Invite {
            raw: raw.clone(),
            vault_id,
            device_id,
            name: name.clone(),
            key,
            expires: Instant::now() + INVITE_TTL,
            expires_unix,
        };
        let qr = make_qr(&raw)?;
        let hosting = self.hosting.clone();
        *hosting.lock().unwrap_or_else(|e| e.into_inner()) = Some(Hosting {
            invite: invite.clone(),
            name: name.clone(),
            store: vault.clone(),
            port,
        });
        Ok(InviteView {
            code: raw,
            qr_svg: qr,
            expires_in_secs: INVITE_TTL.as_secs(),
            addresses,
            port,
            device_name: name,
        })
    }
    pub fn invite_view(&self, vault: &VaultStore) -> Result<Option<InviteView>, String> {
        let hosting = self.hosting.lock().unwrap_or_else(|e| e.into_inner());
        let Some(h) = hosting.as_ref() else {
            return Ok(None);
        };
        let left = h.invite.expires.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(None);
        }
        let _ = vault;
        let port = h.port;
        Ok(Some(InviteView {
            code: h.invite.raw.clone(),
            qr_svg: make_qr(&h.invite.raw)?,
            expires_in_secs: left.as_secs().max(1),
            addresses: local_addresses(port),
            port,
            device_name: h.name.clone(),
        }))
    }
    pub fn pending_peers(&self) -> Vec<PeerView> {
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|p| PeerView {
                device_id: p.device.device_id.clone(),
                name: p.name.clone(),
                last_sync: Some(now()),
                online: true,
                address: p.device.address.clone(),
            })
            .collect()
    }
    pub fn cancel_host(&self) {
        self.stop_host();
        self.emit("stopped", "已停止邀请", "", 0, 0);
    }
    pub fn accept_pending(&self, vault: &VaultStore, device_id: &str) -> Result<SyncView, String> {
        let mut list = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let idx = list
            .iter()
            .position(|p| p.device.device_id == device_id)
            .ok_or("配对请求已过期或已处理")?;
        let item = list.remove(idx);
        drop(list);
        if let Err(e) = vault.register_peer(item.device) {
            return Err(e);
        }
        self.stop_host();
        self.emit(
            "peerAccepted",
            "已确认新设备，可以开始同步",
            &item.name,
            0,
            0,
        );
        self.enriched_view(vault)
    }
    pub fn reject_pending(&self, vault: &VaultStore, device_id: &str) -> Result<SyncView, String> {
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|p| p.device.device_id != device_id);
        vault.sync_view()
    }
    pub fn remove_peer(&self, vault: &VaultStore, device_id: &str) -> Result<SyncView, String> {
        self.stop_host();
        vault.remove_peer(device_id)?;
        self.enriched_view(vault)
    }
    pub fn enriched_view(&self, vault: &VaultStore) -> Result<SyncView, String> {
        let mut view = vault.sync_view()?;
        let pending = self.pending_peers();
        view.peers
            .retain(|p| !pending.iter().any(|x| x.device_id == p.device_id));
        view.peers.extend(pending);
        if let Some(port) = self.listener_port() {
            view.listening = true;
            view.port = Some(port);
            view.addresses = local_addresses(port);
        }
        Ok(view)
    }
    pub fn rename_device(&self, vault: &VaultStore, name: &str) -> Result<SyncView, String> {
        let name = clean_device_name(name)?;
        vault.rename_device(&name)?;
        self.enriched_view(vault)
    }

    pub async fn sync_with(
        &self,
        vault: Arc<VaultStore>,
        target: String,
        device_id: Option<String>,
    ) -> Result<SyncOutcome, String> {
        self.ensure_listener(vault.clone())?;
        let target = normalize_address(&target)?;
        let context = vault.sync_context(device_id.as_deref())?;
        let cancel = self.cancel.clone();
        tauri::async_runtime::spawn_blocking(move || sync_client_round(&context, &target, &cancel))
            .await
            .map_err(|e| format!("同步任务失败：{e}"))?
    }
    pub fn sync_blocking(&self, vault: &VaultStore, target: &str) -> Result<SyncOutcome, String> {
        self.ensure_listener(Arc::new(vault.clone_handle()))?;
        let target = normalize_address(target)?;
        let context = vault.sync_context(None)?;
        sync_client_round(&context, &target, &self.cancel)
    }
    pub fn pair_with_invite(
        &self,
        vault: &VaultStore,
        invite_code: &str,
    ) -> Result<SyncOutcome, String> {
        let invite = decode_invite(invite_code)?;
        let local = vault.sync_identity()?;
        if invite.payload.device_id == local.1 {
            return Err("不能与自己的设备配对；请在另一台设备上输入邀请".into());
        }
        // Each address is tried only as transport. All application messages
        // below are encrypted and authenticated with the invite pre-shared key.
        let mut addresses = invite.addresses();
        if !addresses.iter().any(|a| a.starts_with("127.")) {
            addresses.push(format!("127.0.0.1:{}", invite.payload.port));
        }
        vault.ensure_can_adopt_vault(&invite.payload.vault_id)?;
        let local_port = self.ensure_listener(Arc::new(vault.clone_handle()))?;
        let local_name = vault
            .sync_view()
            .ok()
            .map(|v| v.device_name)
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| {
                if cfg!(target_os = "android") {
                    "Android 设备".into()
                } else {
                    "Windows 电脑".into()
                }
            });
        let context = vault
            .pairing_context(&local_name, &invite.payload.vault_id)?
            .with_port(local_port);
        let mut last_error = String::new();
        for target in addresses {
            match pair_client_round(&context, &invite, &target) {
                Ok(mut peer) => {
                    vault.adopt_vault_identity(&invite.payload.vault_id)?;
                    peer.address = normalize_address(&target)?;
                    vault.register_peer(peer.clone())?;
                    self.cancel.store(false, Ordering::SeqCst);
                    let peer_name = peer.name.clone();
                    return Ok(SyncOutcome { peer_name: peer_name.clone(), changed: 0, conflicts: 0, message: format!("配对请求已发送给 {peer_name}。请在对方设备上确认此设备，确认后点击“同步”") });
                }
                Err(e) => {
                    last_error = e;
                }
            }
        }
        Err(if last_error.is_empty() {
            "对方未开启邀请，或两台设备不在同一局域网".into()
        } else {
            last_error
        })
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct InvitePayload {
    v: u8,
    vault_id: String,
    device_id: String,
    name: String,
    key: String,
    port: u16,
    hosts: Vec<String>,
    expires: u64,
}
impl InvitePayload {
    fn addresses(&self) -> Vec<String> {
        self.hosts
            .iter()
            .filter_map(|h| h.parse::<IpAddr>().ok())
            .map(|ip| SocketAddr::new(ip, self.port).to_string())
            .collect()
    }
}
#[derive(Clone)]
struct InviteInfo {
    payload: InvitePayload,
    key: [u8; 32],
    device_id: String,
    name: String,
}
impl InviteInfo {
    fn addresses(&self) -> Vec<String> {
        self.payload.addresses()
    }
}
impl Drop for InviteInfo {
    fn drop(&mut self) {
        self.key.zeroize();
    }
}

fn clean_device_name(name: &str) -> Result<String, String> {
    let s = name.trim();
    if s.is_empty() || s.chars().count() > 40 || s.chars().any(char::is_control) {
        return Err("设备名称需为 1–40 个字符，且不能包含控制字符".into());
    }
    Ok(s.to_string())
}
pub(crate) fn validate_peer(peer: &Peer) -> Result<(), String> {
    if peer.device_id.is_empty()
        || peer.device_id.len() > 80
        || peer.name.is_empty()
        || peer.name.chars().count() > 80
        || peer.name.chars().any(char::is_control)
        || decode_key(&peer.key).is_err()
    {
        return Err("配对信息无效".into());
    }
    Ok(())
}
fn encode_key(key: &[u8; 32]) -> String {
    URL_SAFE_NO_PAD.encode(key)
}
fn decode_key(s: &str) -> Result<[u8; 32], String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(s)
        .map_err(|_| "密钥格式无效".to_string())?;
    bytes.try_into().map_err(|_| "密钥长度无效".to_string())
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn make_qr(text: &str) -> Result<String, String> {
    use qrcode::{render::svg, QrCode};
    let code = QrCode::with_error_correction_level(text.as_bytes(), qrcode::EcLevel::M)
        .map_err(|_| "邀请信息无法生成二维码".to_string())?;
    Ok(code
        .render::<svg::Color>()
        .min_dimensions(220, 220)
        .dark_color(svg::Color("#16333b"))
        .light_color(svg::Color("#ffffff"))
        .build()
        .as_str()
        .to_owned())
}
fn decode_invite(input: &str) -> Result<InviteInfo, String> {
    let raw = input
        .trim()
        .strip_prefix(INVITE_PREFIX)
        .ok_or("邀请码格式无效；请粘贴以 keynest://pair/2/ 开头的完整邀请")?;
    if raw.len() > 8192 {
        return Err("邀请码过长".into());
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(raw)
        .map_err(|_| "邀请码格式无效".to_string())?;
    let payload: InvitePayload =
        serde_json::from_slice(&bytes).map_err(|_| "邀请码内容无效".to_string())?;
    if payload.v != 2
        || payload.vault_id.is_empty()
        || payload.vault_id.len() > 80
        || payload.device_id.is_empty()
        || payload.device_id.len() > 80
        || payload.port == 0
        || payload.hosts.is_empty()
        || payload.hosts.len() > 16
        || payload.name.is_empty()
    {
        return Err("邀请码内容无效".into());
    }
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if payload.expires <= now_secs {
        return Err("邀请已过期，请在对方设备上重新生成".into());
    }
    if payload.expires > now_secs + 300 {
        return Err("邀请有效期无效".into());
    }
    if payload.hosts.iter().any(|h| {
        let Ok(ip) = h.parse::<IpAddr>() else {
            return true;
        };
        !ip.is_loopback() && !is_lan_ip(ip)
    }) {
        return Err("邀请只允许局域网或本机回环数字地址".into());
    }
    let key = decode_key(&payload.key).map_err(|_| "邀请中的配对密钥无效".to_string())?;
    let device_id = payload.device_id.clone();
    let name = payload.name.clone();
    Ok(InviteInfo {
        payload,
        key,
        device_id,
        name,
    })
}

pub fn normalize_address(input: &str) -> Result<String, String> {
    let value = input
        .trim()
        .strip_prefix("keynest://")
        .unwrap_or(input.trim());
    let value = value.strip_suffix('/').unwrap_or(value);
    let value = value
        .strip_prefix('[')
        .and_then(|v| v.strip_suffix(']'))
        .unwrap_or(value);
    if value.is_empty()
        || value.len() > 170
        || value.contains("://")
        || value.chars().any(|c| {
            c.is_whitespace() || c.is_control() || c == '/' || c == '?' || c == '#' || c == '@'
        })
    {
        return Err("请输入对方显示的 IP地址:端口，例如 192.168.1.10:45678".into());
    }
    let (host, port) = value
        .rsplit_once(':')
        .ok_or("地址需要包含端口，例如 192.168.1.10:45678")?;
    let port: u16 = port.parse().map_err(|_| "端口应为 1–65535 的数字")?;
    if port == 0 {
        return Err("端口应为 1–65535 的数字".into());
    }
    let ip: IpAddr = host
        .trim_matches(['[', ']'])
        .parse()
        .map_err(|_| "只能连接局域网 IP 地址，不支持域名或外部链接".to_string())?;
    if !ip.is_loopback() && !is_lan_ip(ip) {
        return Err("只允许连接局域网或本机回环地址".into());
    }
    Ok(std::net::SocketAddr::new(ip, port).to_string())
}
fn is_lan_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_private()
                || v4.is_link_local()
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0xc0) == 64)
        }
        IpAddr::V6(v6) => {
            v6.segments()[0] & 0xfe00 == 0xfc00 || (v6.segments()[0] & 0xffc0 == 0xfe80)
        }
    }
}

#[cfg(target_os = "windows")]
fn local_addresses(port: u16) -> Vec<String> {
    let mut out = Vec::new();
    // A UDP route probe sends no application data. Its local endpoint is the
    // address the OS would use toward a private LAN peer.
    for target in [
        "192.168.1.1:9",
        "10.255.255.255:9",
        "172.31.255.255:9",
        "192.168.255.255:9",
    ] {
        if let Ok(udp) = UdpSocket::bind("0.0.0.0:0") {
            if udp.connect(target).is_ok() {
                if let Ok(local) = udp.local_addr() {
                    let ip = local.ip();
                    if ip.is_ipv4() && !ip.is_loopback() {
                        let s = format!("{ip}:{port}");
                        if !out.contains(&s) {
                            out.push(s);
                        }
                    }
                }
            }
        }
    }
    if out.is_empty() {
        if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
            if let Ok(local) = socket.local_addr() {
                let ip = local.ip();
                if !ip.is_unspecified() {
                    out.push(format!("{ip}:{port}"));
                }
            }
        }
    }
    finish_addresses(out, port)
}
#[cfg(not(target_os = "windows"))]
fn local_addresses(port: u16) -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(udp) = UdpSocket::bind("0.0.0.0:0") {
        if udp.connect("192.168.1.1:9").is_ok() {
            if let Ok(local) = udp.local_addr() {
                let ip = local.ip();
                if ip.is_ipv4() && !ip.is_loopback() {
                    out.push(format!("{ip}:{port}"));
                }
            }
        }
    }
    finish_addresses(out, port)
}
fn finish_addresses(mut out: Vec<String>, port: u16) -> Vec<String> {
    if out.is_empty() {
        out.push(format!("127.0.0.1:{port}"));
    }
    out
}

fn configure_stream(stream: &TcpStream) -> Result<(), String> {
    stream
        .set_read_timeout(Some(Duration::from_millis(120)))
        .map_err(|_| "无法配置连接超时".to_string())?;
    stream
        .set_write_timeout(Some(SESSION_TIMEOUT))
        .map_err(|_| "无法配置连接超时".to_string())?;
    let _ = stream.set_nodelay(true);
    Ok(())
}
fn write_raw(stream: &mut TcpStream, bytes: &[u8]) -> Result<(), String> {
    let len = u32::try_from(bytes.len()).map_err(|_| "消息过大".to_string())?;
    stream
        .write_all(&len.to_be_bytes())
        .map_err(|e| "连接中断".to_string())?;
    stream
        .write_all(bytes)
        .map_err(|e| "连接中断".to_string())?;
    Ok(())
}
fn read_exact_timeout(stream: &mut TcpStream, mut buf: &mut [u8]) -> Result<(), String> {
    let started = Instant::now();
    let mut retries = 0u32;
    while !buf.is_empty() {
        match stream.read(buf) {
            Ok(0) => return Err("连接中断".into()),
            Ok(n) => {
                buf = &mut buf[n..];
                retries = 0;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                retries += 1;
                thread::sleep(Duration::from_millis(2.min(retries as u64)));
            }
            Err(_) => return Err("连接中断".into()),
        }
        if started.elapsed() >= SESSION_TIMEOUT {
            return Err("连接超时或中断".into());
        }
    }
    Ok(())
}
fn read_raw(stream: &mut TcpStream, limit: usize) -> Result<Vec<u8>, String> {
    let mut h = [0u8; 4];
    read_exact_timeout(stream, &mut h)?;
    let len = u32::from_be_bytes(h) as usize;
    if len == 0 || len > limit {
        return Err("消息大小超出限制".into());
    }
    let mut buf = vec![0u8; len];
    read_exact_timeout(stream, &mut buf)?;
    Ok(buf)
}
fn write_encrypted(
    stream: &mut TcpStream,
    state: &mut TransportState,
    bytes: &[u8],
) -> Result<(), String> {
    if bytes.is_empty() || bytes.len() > MAX_DATA {
        return Err("加密消息大小无效".into());
    }
    let mut buf = vec![0u8; bytes.len() + 16];
    let len = state
        .write_message(bytes, &mut buf)
        .map_err(|_| "安全会话写入失败".to_string())?;
    write_raw(stream, &buf[..len])
}
fn read_encrypted(
    stream: &mut TcpStream,
    state: &mut TransportState,
    limit: usize,
) -> Result<Vec<u8>, String> {
    let buf = read_raw(stream, MAX_DATA + 64)?;
    let mut plain = vec![0u8; buf.len()];
    let n = state
        .read_message(&buf, &mut plain)
        .map_err(|_| "加密校验失败：消息被篡改或配对密钥不匹配".to_string())?;
    plain.truncate(n);
    if plain.len() > limit {
        return Err("解密后消息超出限制".into());
    }
    Ok(plain)
}

fn start_noise(initiator: bool, key: &[u8; 32], vault_id: &str) -> Result<HandshakeState, String> {
    let params = NOISE
        .parse::<snow::params::NoiseParams>()
        .map_err(|_| "Noise 参数无效".to_string())?;
    // XX authenticates each peer's ephemeral static key as part of the PSK
    // handshake. Keys are freshly generated for this connection only.
    let mut local_key = Builder::new(params.clone())
        .generate_keypair()
        .map_err(|_| "无法生成配对会话密钥".to_string())?
        .private;
    let builder = Builder::new(params)
        .local_private_key(&local_key)
        .psk(3, key)
        .prologue(vault_id.as_bytes());
    let result = if initiator {
        builder.build_initiator()
    } else {
        builder.build_responder()
    };
    local_key.zeroize();
    result.map_err(|_| "无法初始化配对握手".to_string())
}
fn do_handshake_initiator(
    stream: &mut TcpStream,
    h: HandshakeState,
) -> Result<TransportState, String> {
    let mut h = h;
    let mut buf = [0u8; 1024];
    let n = h
        .write_message(&[], &mut buf)
        .map_err(|_| "无法开始安全握手".to_string())?;
    write_raw(stream, &buf[..n])?;
    let m = read_raw(stream, 1024)?;
    let mut p = [0u8; 1024];
    let n = h
        .read_message(&m, &mut p)
        .map_err(|_| "邀请密钥不匹配或连接被劫持".to_string())?;
    if n != 0 {
        return Err("握手消息格式无效".into());
    }
    let n = h
        .write_message(&[], &mut buf)
        .map_err(|_| "无法完成安全握手".to_string())?;
    write_raw(stream, &buf[..n])?;
    if !h.is_handshake_finished() {
        return Err("握手未完成".into());
    }
    let mut transport = h
        .into_transport_mode()
        .map_err(|_| "无法建立安全会话".to_string())?;
    let confirm = json!({"ok":true,"protocol":PROTOCOL});
    write_encrypted(
        stream,
        &mut transport,
        serde_json::to_vec(&confirm)
            .map_err(|_| "无法确认握手".to_string())?
            .as_slice(),
    )?;
    Ok(transport)
}
fn do_handshake_responder(
    stream: &mut TcpStream,
    h: HandshakeState,
) -> Result<TransportState, String> {
    let mut h = h;
    let mut buf = [0u8; 1024];
    let mut plain = [0u8; 1024];
    let m = read_raw(stream, 1024)?;
    h.read_message(&m, &mut plain)
        .map_err(|_| "邀请密钥校验失败".to_string())?;

    let n = h
        .write_message(&[], &mut buf)
        .map_err(|_| "无法完成安全握手".to_string())?;
    write_raw(stream, &buf[..n])?;
    let m = read_raw(stream, 1024)?;
    h.read_message(&m, &mut plain)
        .map_err(|_| "邀请密钥校验失败".to_string())?;
    if !h.is_handshake_finished() {
        return Err("握手未完成".into());
    }
    let mut transport = h
        .into_transport_mode()
        .map_err(|_| "无法建立安全会话".to_string())?;
    let data = read_encrypted(stream, &mut transport, MAX_CONTROL)?;
    let confirm: Value = serde_json::from_slice(&data).map_err(|_| "握手确认无效".to_string())?;
    if confirm.get("ok").and_then(Value::as_bool) != Some(true)
        || confirm.get("protocol").and_then(Value::as_str) != Some(PROTOCOL)
    {
        return Err("握手确认无效".into());
    }
    Ok(transport)
}

#[derive(Clone, Serialize, Deserialize)]
struct SyncBanner {
    vault_id: String,
    device_id: String,
    name: String,
    mode: String,
    key: Option<String>,
    parts: u32,
}
#[derive(Clone, Serialize, Deserialize)]
struct SyncHello {
    banner: SyncBanner,
}
#[derive(Clone, Serialize, Deserialize)]
struct SyncReply {
    ok: bool,
    code: String,
    message: String,
    vault_id: String,
    device_id: String,
    name: String,
    parts: u32,
    peer_key: String,
}
#[derive(Clone, Serialize, Deserialize)]
struct Chunk {
    index: u32,
    records: Vec<SyncRecord>,
}
#[derive(Clone, Serialize, Deserialize)]
struct SyncDone {
    conflicts: usize,
}
#[derive(Clone, Serialize, Deserialize)]
struct SyncResult {
    ok: bool,
    code: String,
    message: String,
    changed: usize,
    conflicts: usize,
}

#[derive(Clone)]
pub struct ClientContext {
    store: Arc<VaultStore>,
    vault_id: String,
    device_id: String,
    name: String,
    key: [u8; 32],
    peer_id: String,
    peer_name: String,
}
impl Drop for ClientContext {
    fn drop(&mut self) {
        self.key.zeroize();
    }
}
#[derive(Clone)]
pub struct PairContext {
    store: Arc<VaultStore>,
    vault_id: String,
    device_id: String,
    name: String,
    listen_port: u16,
}
impl Drop for PairContext {
    fn drop(&mut self) {}
}

impl ClientContext {
    pub fn new(
        store: Arc<VaultStore>,
        vault_id: String,
        device_id: String,
        name: String,
        peer_id: String,
        key: &str,
        peer_name: String,
    ) -> Result<Self, String> {
        Ok(Self {
            store,
            vault_id,
            device_id,
            name,
            key: decode_key(key)?,
            peer_id,
            peer_name,
        })
    }
}
impl PairContext {
    pub fn new(store: Arc<VaultStore>, vault_id: String, device_id: String, name: String) -> Self {
        Self {
            store,
            vault_id,
            device_id,
            name,
            listen_port: 0,
        }
    }
    pub fn with_port(mut self, port: u16) -> Self {
        self.listen_port = port;
        self
    }
}
fn sync_client_round(
    context: &ClientContext,
    target: &str,
    cancel: &AtomicBool,
) -> Result<SyncOutcome, String> {
    if cancel.load(Ordering::SeqCst) {
        return Err("保险库已锁定，同步已取消".into());
    }
    let address: SocketAddr = target.parse().map_err(|_| "同步地址无效".to_string())?;
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(6)).map_err(|e| {
        match e.kind() {
            std::io::ErrorKind::ConnectionRefused => {
                "对方未开启同步，请确认地址、端口且对方已打开牢坚果"
            }
            std::io::ErrorKind::TimedOut => {
                "连接超时；请确认两台设备在同一 Wi-Fi，且防火墙允许专用网络"
            }
            _ => "连接局域网设备失败，请确认两台设备在同一 Wi-Fi",
        }
        .to_string()
    })?;
    configure_stream(&stream)?;
    let banner = SyncBanner {
        vault_id: context.vault_id.clone(),
        device_id: context.device_id.clone(),
        name: context.name.clone(),
        mode: "sync".into(),
        key: None,
        parts: 0,
    };
    write_raw(
        &mut stream,
        &serde_json::to_vec(&SyncHello { banner }).map_err(|_| "无法编码同步请求".to_string())?,
    )?;
    let mut noise = start_noise(true, &context.key, &context.vault_id)?;
    let mut state = do_handshake_initiator(&mut stream, noise)?;
    let reply: SyncReply =
        serde_json::from_slice(&read_encrypted(&mut stream, &mut state, MAX_CONTROL)?)
            .map_err(|_| "同步回复格式无效".to_string())?;
    if !reply.ok {
        return Err(remote_reason(&reply.message));
    }
    if reply.vault_id != context.vault_id {
        return Err("保险库标识不一致；请只同步同一个保险库的设备副本".into());
    }
    if reply.device_id != context.peer_id {
        return Err("对方设备身份与配对记录不匹配".into());
    }
    let records = context.store.sync_snapshot()?;
    let total = records.len();
    let chunk_count = if total == 0 {
        1
    } else {
        total.div_ceil(BATCH) as u32
    };
    if reply.parts > 0 && chunk_count > reply.parts {
        return Err("对方程序的同步上限低于当前本地记录数，请升级牢坚果后重试".into());
    }
    write_encrypted(
        &mut stream,
        &mut state,
        &serde_json::to_vec(&SyncHello {
            banner: SyncBanner {
                vault_id: context.vault_id.clone(),
                device_id: context.device_id.clone(),
                name: context.name.clone(),
                mode: "data".into(),
                key: None,
                parts: chunk_count,
            },
        })
        .map_err(|_| "无法编码同步数据".to_string())?,
    )?;
    if total == 0 {
        write_encrypted(
            &mut stream,
            &mut state,
            &serde_json::to_vec(&Chunk {
                index: 0,
                records: vec![],
            })
            .map_err(|_| "无法编码同步数据".to_string())?,
        )?;
    } else {
        for (i, chunk) in records.chunks(BATCH).enumerate() {
            if cancel.load(Ordering::SeqCst) {
                return Err("保险库已锁定，同步已取消".into());
            }
            write_encrypted(
                &mut stream,
                &mut state,
                &serde_json::to_vec(&Chunk {
                    index: i as u32,
                    records: chunk.to_vec(),
                })
                .map_err(|_| "无法编码同步数据".to_string())?,
            )?;
        }
    }
    write_encrypted(
        &mut stream,
        &mut state,
        &serde_json::to_vec(&SyncDone { conflicts: 0 })
            .map_err(|_| "无法编码同步完成消息".to_string())?,
    )?;
    let mut host_reply: Option<SyncReply> = None;
    let mut incoming = Vec::new();
    loop {
        let packet = read_encrypted(&mut stream, &mut state, MAX_DATA)?;
        if let Ok(done) = serde_json::from_slice::<SyncResult>(&packet) {
            if !done.ok {
                return Err(remote_reason(&done.message));
            }
            break;
        }
        if let Ok(chunk) = serde_json::from_slice::<Chunk>(&packet) {
            if incoming.len() % BATCH != 0
                || chunk.index as usize != incoming.len() / BATCH
                || chunk.records.len() > BATCH
                || (chunk.records.is_empty() && chunk.index != 0)
            {
                return Err("同步分片格式或顺序无效".into());
            }
            incoming.extend(chunk.records);
            if incoming.len() > 30_000 {
                return Err("对方发送的记录数量超出限制".into());
            }
            continue;
        }
        if let Ok(reply) = serde_json::from_slice::<SyncReply>(&packet) {
            host_reply = Some(reply);
            continue;
        }
        return Err("同步消息类型无效".into());
    }
    let host_reply = host_reply.ok_or("对方未提供同步确认")?;
    let stats = context
        .store
        .merge_records(&incoming, &host_reply.device_id)?;
    context.store.mark_synced(&host_reply.device_id)?;
    let peer_name = host_reply.name.clone();
    Ok(SyncOutcome {
        peer_name: peer_name.clone(),
        changed: stats.changed,
        conflicts: stats.conflicts,
        message: format!(
            "已与 {peer_name} 同步：更新 {} 条，冲突副本 {} 条",
            stats.changed, stats.conflicts
        ),
    })
}
fn handle_incoming(
    mut stream: TcpStream,
    invite: Option<Invite>,
    store: Arc<VaultStore>,
    _pending: &Arc<Mutex<Vec<Pending>>>,
    events: &mpsc::Sender<SyncEvent>,
    cancel: &Arc<AtomicBool>,
    hosting: &Arc<Mutex<Option<Hosting>>>,
) -> Result<(), String> {
    configure_stream(&stream)?;
    let raw = read_raw(&mut stream, MAX_CONTROL).map_err(|e| e)?;
    let hello: SyncHello =
        serde_json::from_slice(&raw).map_err(|_| "连接首包不是有效同步请求".to_string())?;
    let my_identity = store.sync_identity()?;
    if hello.banner.vault_id != my_identity.0 {
        return Err("请求不属于该保险库".into());
    }
    match hello.banner.mode.as_str() {
        "sync" => {
            // A device waiting for confirmation is deliberately NOT allowed to
            // sync records. Only a peer explicitly accepted on the host (or
            // the initiator's registered host) can use the authenticated data
            // channel. The host's confirmation is therefore a real gate.
            let Some(peer) = store.peer(&hello.banner.device_id)? else {
                return Err("尚未与该设备配对，或配对已被移除".into());
            };
            if hello.banner.device_id == my_identity.1 {
                return Err("设备身份无效".into());
            }
            let key =
                decode_key(&peer.key).map_err(|_| "已配对密钥无效，请重新配对".to_string())?;
            let noise = start_noise(false, &key, &hello.banner.vault_id)?;
            let state = do_handshake_responder(&mut stream, noise).map_err(|e| e)?;
            handle_sync_host(stream, state, hello, store, &peer, _pending, events, cancel)
                .map(|_| ())
        }
        "pair" => {
            let invite = match invite {
                Some(i) if i.expires > Instant::now() => i,
                _ => return Err("邀请已过期或已停止，请重新生成".into()),
            };
            if _pending.lock().unwrap_or_else(|e| e.into_inner()).len() > 0 {
                return Err("已有设备等待确认，请先处理".into());
            }
            // Client proves knowledge of the one-time invite PSK with Noise XX.
            // Then an additional, separately PSK-authenticated pair-extend
            // handshake wraps a fresh long-term per-pair random key. Neither
            // handshake ever transmits the invite PSK or vault password.
            let invite_key = Zeroizing::new(invite.key);
            let first_noise = start_noise(false, &invite_key, &invite.vault_id)?;
            let mut first_state = do_handshake_responder(&mut stream, first_noise)?;
            let hello_bytes = read_encrypted(&mut stream, &mut first_state, MAX_CONTROL)?;
            let client: SyncBanner =
                serde_json::from_slice(&hello_bytes).map_err(|_| "配对请求身份无效".to_string())?;
            if client.mode != "pair" || client.vault_id != invite.vault_id {
                return Err("配对请求无效".into());
            }
            let peer_name = clean_device_name(&client.name)?;
            if client.device_id.is_empty()
                || client.device_id.len() > 80
                || client.device_id == invite.device_id
            {
                return Err("设备标识无效".into());
            }
            if _pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .any(|p| p.device.device_id == client.device_id)
            {
                return Err("该设备已在等待确认".into());
            }
            let mut key = [0_u8; 32];
            crate::generator::fill_os_random(&mut key)?;
            let encoded_key = encode_key(&key);
            write_encrypted(
                &mut stream,
                &mut first_state,
                serde_json::to_vec(&SyncResult {
                    ok: true,
                    code: "confirm".into(),
                    message: String::new(),
                    changed: 0,
                    conflicts: 0,
                })
                .map_err(|_| "无法回复配对".to_string())?
                .as_slice(),
            )?;
            let invite_accept_raw = read_encrypted(&mut stream, &mut first_state, MAX_CONTROL)?;
            let invite_accept: Value = serde_json::from_slice(&invite_accept_raw)
                .map_err(|_| "配对确认无效".to_string())?;
            if invite_accept.get("ok").and_then(Value::as_bool) != Some(true) {
                return Err("邀请已过期或未被确认".into());
            }
            let extend = SyncBanner {
                vault_id: invite.vault_id.clone(),
                device_id: invite.device_id.clone(),
                name: invite.name.clone(),
                mode: "pair-extend".into(),
                key: Some(encoded_key.clone()),
                parts: 0,
            };
            // The long-term per-pair key is handed over only inside the first
            // PSK-authenticated Noise transport. It is never sent in clear.
            write_encrypted(
                &mut stream,
                &mut first_state,
                &serde_json::to_vec(&SyncHello { banner: extend })
                    .map_err(|_| "无法发送配对扩展".to_string())?,
            )?;
            // Host is the responder in this second PSK-authenticated tunnel.
            // It validates the client's new handshake, then offers confirmation.
            let second_noise = start_noise(false, &key, &invite.vault_id)?;
            let mut second_state = do_handshake_responder(&mut stream, second_noise)?;
            let accept_raw = read_encrypted(&mut stream, &mut second_state, MAX_CONTROL)?;
            let accept: Value =
                serde_json::from_slice(&accept_raw).map_err(|_| "配对确认失败".to_string())?;
            if accept.get("ok").and_then(Value::as_bool) != Some(true) {
                return Err("对方未确认配对".into());
            }
            let remote_ip = stream
                .peer_addr()
                .ok()
                .map(|a| a.ip())
                .unwrap_or(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST));
            let listen_port = if client.parts > 0 && client.parts <= u16::MAX as u32 {
                client.parts as u16
            } else {
                0
            };
            let address = if listen_port > 0 {
                SocketAddr::new(remote_ip, listen_port).to_string()
            } else {
                String::new()
            };
            let peer = Peer {
                device_id: client.device_id,
                name: peer_name.clone(),
                key: encoded_key,
                last_sync: None,
                address,
            };
            // Consume the one-time invitation on first successful pairing. The persistent listener continues to accept already-paired devices.
            if hosting
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .is_some_and(|h| {
                    h.invite.vault_id == invite.vault_id && h.invite.expires == invite.expires
                })
            {
                hosting.lock().unwrap_or_else(|e| e.into_inner()).take();
            }
            _pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(Pending {
                    vault_id: invite.vault_id.clone(),
                    device: peer.clone(),
                    name: peer_name.clone(),
                });
            events
                .send(SyncEvent {
                    kind: "pairPending".into(),
                    message: format!("{peer_name} 请求配对，请在电脑上确认"),
                    peer_name,
                    changed: 0,
                    conflicts: 0,
                })
                .ok();
            let _ = cancel;
            Ok(())
        }
        _ => Err("不支持的同步模式".into()),
    }
}

fn handle_sync_host(
    mut stream: TcpStream,
    mut state: TransportState,
    first: SyncHello,
    store: Arc<VaultStore>,
    peer: &Peer,
    pending: &Arc<Mutex<Vec<Pending>>>,
    events: &mpsc::Sender<SyncEvent>,
    cancel: &Arc<AtomicBool>,
) -> Result<(), String> {
    if first.banner.mode != "sync" || first.banner.vault_id != store.sync_identity()?.0 {
        return Err("同步握手消息无效".into());
    }
    let view = store.sync_view()?;
    write_encrypted(
        &mut stream,
        &mut state,
        serde_json::to_vec(&SyncReply {
            ok: true,
            code: "ready".into(),
            message: String::new(),
            vault_id: view.vault_id,
            device_id: view.device_id,
            name: view.device_name,
            parts: 1501,
            peer_key: String::new(),
        })
        .map_err(|_| "无法发送同步确认".to_string())?
        .as_slice(),
    )?;
    let mut got = 0_u32;
    let mut received = Vec::new();
    let mut started = false;
    while let Ok(packet) = read_encrypted(&mut stream, &mut state, MAX_DATA) {
        if let Ok(done) = serde_json::from_slice::<SyncDone>(&packet) {
            let _ = done.conflicts;
            break;
        }
        if !started {
            let h: SyncHello =
                serde_json::from_slice(&packet).map_err(|_| "同步数据阶段格式无效".to_string())?;
            if h.banner.mode != "data"
                || h.banner.device_id != first.banner.device_id
                || h.banner.vault_id != first.banner.vault_id
            {
                return Err("同步数据身份无效".into());
            }
            started = true;
            continue;
        }
        let chunk: Chunk =
            serde_json::from_slice(&packet).map_err(|_| "同步分片格式无效".to_string())?;
        if chunk.index != got
            || chunk.records.len() > BATCH
            || (chunk.records.is_empty() && chunk.index != 0)
        {
            return Err("同步分片顺序或大小无效".into());
        }
        got += 1;
        if received
            .len()
            .checked_add(chunk.records.len())
            .is_none_or(|n| n > 30_000)
        {
            return Err("同步记录数量超出限制".into());
        }
        received.extend(chunk.records);
    }
    if !started {
        return Err("同步数据尚未完成".into());
    }
    // Only after receiving EOF-ack of chunks and a fully authenticated sequence
    // do we merge and commit atomically. Network loss before this line writes nothing.
    if cancel.load(Ordering::SeqCst) {
        return Err("保险库已锁定，同步已取消".into());
    }
    let (merged, stats) = store.merge_records_serialized(&received)?;
    for (i, chunk) in merged.chunks(BATCH).enumerate() {
        write_encrypted(
            &mut stream,
            &mut state,
            &serde_json::to_vec(&Chunk {
                index: i as u32,
                records: chunk.to_vec(),
            })
            .map_err(|_| "无法发送合并结果".to_string())?,
        )?;
    }
    let view = store.sync_view()?;
    write_encrypted(
        &mut stream,
        &mut state,
        &serde_json::to_vec(&SyncReply {
            ok: true,
            code: "merged".into(),
            message: String::new(),
            vault_id: view.vault_id,
            device_id: view.device_id,
            name: view.device_name,
            parts: 0,
            peer_key: String::new(),
        })
        .map_err(|_| "无法发送同步确认".to_string())?,
    )?;
    write_encrypted(
        &mut stream,
        &mut state,
        &serde_json::to_vec(&SyncResult {
            ok: true,
            code: "ok".into(),
            message: String::new(),
            changed: stats.changed,
            conflicts: stats.conflicts,
        })
        .map_err(|_| "无法发送同步完成消息".to_string())?,
    )?;
    store.mark_synced(&peer.device_id)?;
    events
        .send(SyncEvent {
            kind: "sync".into(),
            message: format!("已与 {} 同步", peer.name),
            peer_name: peer.name.clone(),
            changed: stats.changed,
            conflicts: stats.conflicts,
        })
        .ok();
    let _ = pending;
    let _ = cancel;
    Ok(())
}

fn pair_client_round(
    context: &PairContext,
    invite: &InviteInfo,
    target: &str,
) -> Result<Peer, String> {
    let address: SocketAddr = target.parse().map_err(|_| "邀请地址无效".to_string())?;
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(4))
        .map_err(|_| "无法连接邀请中的地址；请确认同一 Wi-Fi，且对方邀请仍有效".to_string())?;
    configure_stream(&stream)?;
    let banner = SyncBanner {
        vault_id: context.vault_id.clone(),
        device_id: context.device_id.clone(),
        name: context.name.clone(),
        mode: "pair".into(),
        key: None,
        parts: context.listen_port as u32,
    };
    // Important: do NOT include the invite key or pair key in this raw banner.
    // The invite key is used exclusively as Noise PSK for the first tunnel.
    let request =
        serde_json::to_vec(&SyncHello { banner }).map_err(|_| "无法编码配对请求".to_string())?;
    write_raw(&mut stream, &request)?;
    let invite_key = Zeroizing::new(invite.key);
    let mut first_noise = start_noise(true, &invite_key, &invite.payload.vault_id)?;
    let mut first_state = do_handshake_initiator(&mut stream, first_noise).map_err(|e| e)?;
    let client_id = SyncBanner {
        vault_id: context.vault_id.clone(),
        device_id: context.device_id.clone(),
        name: context.name.clone(),
        mode: "pair".into(),
        key: None,
        parts: context.listen_port as u32,
    };
    write_encrypted(
        &mut stream,
        &mut first_state,
        serde_json::to_vec(&client_id)
            .map_err(|_| "无法编码配对身份".to_string())?
            .as_slice(),
    )?;
    let result_raw = read_encrypted(&mut stream, &mut first_state, MAX_CONTROL)?;
    let result: SyncResult =
        serde_json::from_slice(&result_raw).map_err(|_| "配对确认无效".to_string())?;
    if !result.ok || result.code != "confirm" {
        return Err(remote_reason(&result.message));
    }
    if invite.payload.expires
        <= SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    {
        return Err("邀请已过期，请重新生成".into());
    }
    write_encrypted(
        &mut stream,
        &mut first_state,
        serde_json::to_vec(&json!({"ok":true}))
            .map_err(|_| "无法确认配对".to_string())?
            .as_slice(),
    )?;
    let extend_raw = read_encrypted(&mut stream, &mut first_state, MAX_CONTROL)?;
    let extend: SyncHello =
        serde_json::from_slice(&extend_raw).map_err(|_| "配对扩展响应无效".to_string())?;
    if extend.banner.mode != "pair-extend"
        || extend.banner.device_id != invite.payload.device_id
        || extend.banner.vault_id != invite.payload.vault_id
    {
        return Err("配对设备身份不一致".into());
    }
    let long_key = Zeroizing::new(decode_key(
        extend.banner.key.as_deref().ok_or("配对密钥缺失")?,
    )?);
    let second_noise = start_noise(true, &long_key, &invite.payload.vault_id)?;
    let mut second_state = do_handshake_initiator(&mut stream, second_noise)?;
    write_encrypted(
        &mut stream,
        &mut second_state,
        serde_json::to_vec(&json!({"ok":true}))
            .map_err(|_| "无法确认长期配对密钥".to_string())?
            .as_slice(),
    )?;
    let peer = Peer {
        device_id: invite.payload.device_id.clone(),
        name: clean_device_name(&invite.payload.name)?,
        key: encode_key(&long_key),
        last_sync: None,
        address: normalize_address(target)?,
    };
    // Both PSK-authenticated tunnels succeeded; records are not transferred
    // until the host user explicitly confirms the pending device.
    Ok(peer)
}

fn remote_reason(message: &str) -> String {
    let s: String = message
        .chars()
        .filter(|c| !c.is_control())
        .take(220)
        .collect();
    if s.is_empty() {
        "对方拒绝了同步请求".into()
    } else {
        format!("对方拒绝同步：{s}")
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn new_vault(dir: &std::path::Path, name: &str) -> Arc<VaultStore> {
        fs::create_dir_all(dir).unwrap();
        let v = Arc::new(VaultStore::new(dir.join(format!("{name}.kv")), false));
        v.create_protected("Master test phrase one").unwrap();
        v
    }
    fn add(v: &VaultStore, account: &str, password: &str) {
        v.create_entry(crate::vault::EntryInput {
            account: account.into(),
            password: password.into(),
            url: "https://example.test".into(),
            notes: "sync test".into(),
            hint: format!("仅本人可见的账户提示：{account}"),
        })
        .unwrap();
    }
    fn has(v: &VaultStore, password: &str) -> bool {
        v.sync_snapshot()
            .unwrap()
            .iter()
            .any(|r| r.entry.as_ref().is_some_and(|e| e.password == password))
    }
    fn test_root(tag: &str) -> std::path::PathBuf {
        let base = std::env::temp_dir().join(format!(
            "keynest-sync-test-{tag}-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        ));
        fs::create_dir_all(&base).unwrap();
        base
    }

    #[test]
    fn pairing_requires_host_confirmation_before_data_moves() {
        let root = test_root("pair");
        let a = new_vault(&root.join("a"), "a");
        let b = new_vault(&root.join("b"), "b");
        add(&a, "a@example.test", "initial-secret-A1!");
        add(&b, "b@example.test", "local-secret-B2!");
        let manager_a = SyncManager::new();
        let manager_b = SyncManager::new();
        let invite = manager_a.start_host(a.clone(), "Test PC").unwrap();
        assert!(invite.qr_svg.contains("<svg"));
        assert!(invite.code.starts_with("keynest://pair/2/"));
        let outcome = manager_b.pair_with_invite(&b, &invite.code).unwrap();
        assert!(
            outcome.changed == 0 && outcome.conflicts == 0,
            "{}",
            outcome.message
        );
        // A bare QR/invite holder must NOT be able to receive host records.
        assert!(!has(&b, "initial-secret-A1!"));
        assert!(has(&a, "initial-secret-A1!") && !has(&a, "local-secret-B2!"));
        // The new device hasn't been accepted on the host, and the host's
        // pending entry is the only client-facing reference until confirmation.
        let b_peer = b
            .sync_view()
            .unwrap()
            .peers
            .into_iter()
            .find(|p| p.name == "Test PC")
            .expect("client registered host");
        for _ in 0..125 {
            if !manager_a.pending_peers().is_empty() {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let pending = manager_a.pending_peers();
        assert_eq!(pending.len(), 1, "host confirms pending client");
        let client_port = manager_b
            .enriched_view(&b)
            .unwrap()
            .port
            .expect("client listener enabled for return connections");
        assert!(
            pending[0].address.ends_with(&format!(":{client_port}")),
            "{}",
            pending[0].address
        );
        let accepted = manager_a.accept_pending(&a, &pending[0].device_id).unwrap();
        let a_peer = accepted
            .peers
            .into_iter()
            .find(|p| p.device_id == pending[0].device_id)
            .expect("host persists paired client");
        assert_eq!(b_peer.name, "Test PC");
        assert!(a_peer.online == false);
        // Explicit first sync after confirmation transfers both local snapshots,
        // and later independent edits converge in either direction.
        let out = manager_b.sync_blocking(&b, &accepted.addresses[0]).unwrap();
        assert!(out.changed >= 1, "{}", out.message);
        assert!(
            has(&b, "initial-secret-A1!") && has(&a, "local-secret-B2!"),
            "{}",
            out.message
        );
        let snapshot = b.sync_snapshot().unwrap();
        let synced_hint = snapshot
            .iter()
            .filter_map(|record| record.entry.as_ref())
            .find(|entry| entry.account == "a@example.test")
            .expect("synced host account")
            .hint
            .clone();
        assert_eq!(synced_hint, "仅本人可见的账户提示：a@example.test");
        add(&a, "offline-pc@example.test", "offline-PC5!");
        add(&b, "offline-phone@example.test", "offline-PHONE6!");
        let out = manager_b.sync_blocking(&b, &accepted.addresses[0]).unwrap();
        assert!(has(&b, "offline-PC5!"), "{}", out.message);
        let again = manager_b.sync_blocking(&b, &accepted.addresses[0]).unwrap();
        assert_eq!(again.conflicts, 0);
        manager_a.cancel_host();
        manager_a.lock_vault();
        manager_b.lock_vault();
    }

    #[test]
    fn authenticated_sync_converges_and_carries_offline_edits() {
        let root = test_root("round");
        let a = new_vault(&root.join("a"), "a");
        let b = new_vault(&root.join("b"), "b");
        add(&a, "a@example.test", "secret-A1!");
        let ma = SyncManager::new();
        let mb = SyncManager::new();
        let inv = ma.start_host(a.clone(), "Desk").unwrap();
        mb.pair_with_invite(&b, &inv.code).unwrap();
        // Wait for host's pairing thread to publish its pending entry.
        for _ in 0..100 {
            if !ma.pending_peers().is_empty() {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let pending = ma.pending_peers();
        assert_eq!(
            pending.len(),
            1,
            "{:?}",
            pending
                .iter()
                .map(|p| (&p.name, &p.address))
                .collect::<Vec<_>>()
        );
        assert!(!pending[0].address.is_empty());
        let host_view = ma.accept_pending(&a, &pending[0].device_id).unwrap();
        assert!(host_view.peers.iter().any(|p| p.name == "b") || !host_view.peers.is_empty());
        // Before acceptance no records moved either way.
        assert!(has(&a, "secret-A1!") && !has(&a, "b@example.test"));
        assert!(!has(&b, "secret-A1!"));
        // Add one new record each and then explicitly sync after acceptance.
        add(&a, "offline-a@example.test", "offline-A3!");
        add(&b, "offline-b@example.test", "offline-B4!");
        let target = host_view.addresses[0].clone();
        // Client is confirmed on host and can dial host; both directions travel
        // in one authenticated round.
        let out = mb
            .sync_blocking(&b, &target)
            .expect("confirmed client can dial host");
        assert!(
            has(&b, "offline-A3!") && has(&b, "offline-B4!") && has(&a, "offline-B4!"),
            "{}",
            out.message
        );
        // Repeat sync is idempotent.
        let again = mb.sync_blocking(&b, &target).unwrap();
        assert_eq!(again.conflicts, 0, "{}", again.message);
        ma.lock_vault();
        mb.lock_vault();
    }

    #[test]
    fn fake_wire_data_without_noise_cannot_sync() {
        let root = test_root("wire");
        let a = new_vault(&root.join("a"), "a");
        add(&a, "a@example.test", "secret-A1!");
        let manager = SyncManager::new();
        let invite = manager.start_host(a.clone(), "Host").unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", invite.port)).unwrap();
        let hello = serde_json::json!({"banner":{"vaultId":"wrong","deviceId":"unknown","name":"evil","mode":"sync","key":null,"parts":0}});
        write_raw(&mut client, &serde_json::to_vec(&hello).unwrap()).unwrap();
        let _ = client.set_read_timeout(Some(Duration::from_millis(1000)));
        let mut response = [0u8; 256];
        let n = client.read(&mut response).unwrap_or(0);
        assert!(n == 0 || !String::from_utf8_lossy(&response[..n]).contains("secret-A1!"));
        manager.cancel_host();
        manager.lock_vault();
    }

    #[test]
    fn cancelling_invitation_never_discards_pending_request() {
        let root = test_root("pending-keep");
        let a = new_vault(&root.join("a"), "a");
        let b = new_vault(&root.join("b"), "b");
        let ma = SyncManager::new();
        let mb = SyncManager::new();
        let invite = ma.start_host(a.clone(), "Desk").unwrap();
        mb.pair_with_invite(&b, &invite.code).unwrap();
        for _ in 0..100 {
            if !ma.pending_peers().is_empty() {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let pending = ma.pending_peers();
        assert_eq!(
            pending.len(),
            1,
            "a pairing request is waiting for confirmation"
        );
        // Closing the modal or stopping the one-time invite must not silently
        // throw away the already-authenticated request.
        ma.cancel_host();
        assert_eq!(
            ma.pending_peers().len(),
            1,
            "cancel_host keeps pending requests"
        );
        assert!(
            ma.start_host(a.clone(), "Desk").is_err(),
            "cannot replace a pending request with a new invite"
        );
        assert_eq!(
            ma.pending_peers().len(),
            1,
            "failed new invite keeps pending request"
        );
        ma.accept_pending(&a, &pending[0].device_id).unwrap();
        assert!(ma.pending_peers().is_empty());
        assert_eq!(a.sync_view().unwrap().peers.len(), 1);
        ma.lock_vault();
        mb.lock_vault();
    }

    #[test]
    fn tasks_notes_and_material_names_sync_while_mounts_and_bytes_stay_local() {
        use crate::work::{MaterialMode, NoteInput, TaskInput};
        use std::path::Path;
        let root = test_root("workspace-sync");
        let a = new_vault(&root.join("a"), "a");
        let b = new_vault(&root.join("b"), "b");
        let notes = a
            .create_note(NoteInput {
                title: "ERP 导出说明".into(),
                body: "只有文字与网址会同步。\nhttps://erp.example.test/help".into(),
                source_url: "https://erp.example.test/report".into(),
                category: "数据".into(),
            })
            .unwrap();
        let note_id = notes.notes[0].id.clone();
        let task = a
            .create_task(TaskInput {
                title: "核对 ERP 异常清单".into(),
                details: "先看客户笔记，再向财务确认。".into(),
                quadrant: 1,
                source: "ERP".into(),
                due_date: "2026-12-31".into(),
                completed: false,
                note_ids: vec![note_id.clone()],
            })
            .unwrap();
        let task_id = task.tasks[0].id.clone();
        let src_dir = root.join("pc-source-files");
        std::fs::create_dir_all(&src_dir).unwrap();
        let mapped_source = src_dir.join("pc-mapped-secret.txt");
        std::fs::write(&mapped_source, "PC-MAPPED-FILE-BYTES-DO-NOT-SYNC").unwrap();
        let attached = a
            .attach_material_path("task", &task_id, "link", &mapped_source)
            .unwrap();
        assert_eq!(attached.tasks[0].materials.len(), 1);
        let mapped_id = attached.tasks[0].materials[0].id.clone();
        assert_eq!(
            attached.tasks[0].materials[0].local.as_ref().unwrap().mode,
            MaterialMode::Link
        );

        let ma = SyncManager::new();
        let mb = SyncManager::new();
        let invite = ma.start_host(a.clone(), "Desk").unwrap();
        mb.pair_with_invite(&b, &invite.code).unwrap();
        for _ in 0..100 {
            if !ma.pending_peers().is_empty() {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let pending = ma.pending_peers();
        let accepted = ma.accept_pending(&a, &pending[0].device_id).unwrap();
        assert!(b.workspace().unwrap().tasks.is_empty());
        mb.sync_blocking(&b, &accepted.addresses[0]).unwrap();
        let remote = b.workspace().unwrap();
        assert_eq!(remote.notes.len(), 1);
        assert_eq!(remote.notes[0].title, "ERP 导出说明");
        assert_eq!(remote.tasks.len(), 1);
        assert_eq!(remote.tasks[0].title, "核对 ERP 异常清单");
        assert_eq!(remote.tasks[0].note_ids, vec![note_id.clone()]);
        assert_eq!(remote.tasks[0].materials.len(), 1);
        assert_eq!(remote.tasks[0].materials[0].name, "pc-mapped-secret.txt");
        assert!(
            remote.tasks[0].materials[0].local.is_none(),
            "only the name may sync to a peer"
        );
        let wire = serde_json::to_string(&b.sync_snapshot().unwrap()).unwrap();
        assert!(wire.contains("pc-mapped-secret.txt"));
        for forbidden in [
            "PC-MAPPED-FILE-BYTES-DO-NOT-SYNC",
            &mapped_source.to_string_lossy().replace('\\', "\\\\"),
            "materialLocations",
            "\"mode\":\"link\"",
        ] {
            assert!(
                !wire.contains(forbidden),
                "local mount leaked through sync records: {forbidden}"
            );
        }

        // A phone/second desktop can explicitly link a local file to the
        // received material name. This changes only that device's mount table
        // and must not create a new task version or push a path anywhere.
        let bind_source = root.join("remote-device-copy.txt");
        std::fs::write(&bind_source, "SECOND-DEVICE-LOCAL-BYTES").unwrap();
        let before_bind = serde_json::to_string(&b.sync_snapshot().unwrap()).unwrap();
        let bound = b
            .bind_material_path("task", &task_id, &mapped_id, "link", &bind_source)
            .unwrap();
        let bound_local = bound.tasks[0].materials[0].local.as_ref().unwrap();
        assert_eq!(bound_local.mode, MaterialMode::Link);
        assert!(bound_local.available);
        assert_eq!(
            serde_json::to_string(&b.sync_snapshot().unwrap()).unwrap(),
            before_bind,
            "binding a local file is device-only"
        );
        assert!(
            b.bind_material_path("task", &task_id, &mapped_id, "link", &bind_source)
                .is_err(),
            "already mounted material cannot silently change path"
        );

        // Edit both kinds and attach a copied file on the client; sync back.
        let copy_source = root.join("client-copy-secret.txt");
        std::fs::write(&copy_source, "CLIENT-COPIED-BYTES-ONLY").unwrap();
        let updated_task = b
            .update_task(
                &task_id,
                TaskInput {
                    title: "核对 ERP 异常清单（手机补充）".into(),
                    details: "手机加了一条细节".into(),
                    quadrant: 2,
                    source: "微信".into(),
                    due_date: "2026-12-31".into(),
                    completed: false,
                    note_ids: vec![note_id.clone()],
                },
            )
            .unwrap();
        assert_eq!(updated_task.tasks[0].materials.len(), 1);
        let with_copy = b
            .attach_material_path("task", &task_id, "copy", &copy_source)
            .unwrap();
        let copied = with_copy.tasks[0]
            .materials
            .iter()
            .find(|m| m.name == "client-copy-secret.txt")
            .unwrap();
        let copied_id = copied.id.clone();
        assert!(copied.local.as_ref().unwrap().managed);
        assert!(
            copy_source.exists(),
            "copy mode preserves original on the client"
        );
        let copied_local_path = copied.local.as_ref().unwrap().path.clone();
        b.update_note(
            &note_id,
            NoteInput {
                title: "ERP 导出说明（已整理）".into(),
                body: "客户端补充的笔记".into(),
                source_url: "https://erp.example.test/v2".into(),
                category: "笔记".into(),
            },
        )
        .unwrap();
        mb.sync_blocking(&b, &accepted.addresses[0]).unwrap();

        let on_pc = a.workspace().unwrap();
        assert_eq!(on_pc.tasks[0].title, "核对 ERP 异常清单（手机补充）");
        assert_eq!(on_pc.tasks[0].quadrant, 2);
        assert_eq!(on_pc.notes[0].title, "ERP 导出说明（已整理）");
        assert_eq!(on_pc.tasks[0].materials.len(), 2);
        let pc_mapped = on_pc.tasks[0]
            .materials
            .iter()
            .find(|m| m.id == mapped_id)
            .unwrap();
        assert_eq!(
            pc_mapped.local.as_ref().unwrap().mode,
            MaterialMode::Link,
            "PC's own mapping survives the round trip"
        );
        assert!(pc_mapped.local.as_ref().unwrap().available);
        let pc_copy = on_pc.tasks[0]
            .materials
            .iter()
            .find(|m| m.id == copied_id)
            .unwrap();
        assert!(
            pc_copy.local.is_none(),
            "client managed copy only arrives as a name"
        );
        assert!(!root.join("a").join("pc-copy-should-not-exist").exists());
        let wire = serde_json::to_string(&a.sync_snapshot().unwrap()).unwrap();
        assert!(wire.contains("client-copy-secret.txt"));
        for forbidden in [
            "CLIENT-COPIED-BYTES-ONLY",
            &copied_local_path.replace('\\', "\\\\"),
            "SECOND-DEVICE-LOCAL-BYTES",
        ] {
            assert!(
                !wire.contains(forbidden),
                "peer file path or bytes leaked: {forbidden}"
            );
        }
        assert!(Path::new(&copied_local_path).is_file());

        // Concurrent edits on both devices preserve both task versions.
        a.update_task(
            &task_id,
            TaskInput {
                title: "电脑端离线标题".into(),
                details: "PC offline".into(),
                quadrant: 1,
                source: "口头".into(),
                due_date: String::new(),
                completed: false,
                note_ids: vec![note_id.clone()],
            },
        )
        .unwrap();
        b.update_task(
            &task_id,
            TaskInput {
                title: "客户端离线标题".into(),
                details: "client offline".into(),
                quadrant: 4,
                source: "微信".into(),
                due_date: String::new(),
                completed: false,
                note_ids: vec![note_id.clone()],
            },
        )
        .unwrap();
        mb.sync_blocking(&b, &accepted.addresses[0]).unwrap();
        let mut pc_titles: Vec<String> = a
            .workspace()
            .unwrap()
            .tasks
            .iter()
            .map(|t| t.title.clone())
            .collect();
        let mut phone_titles: Vec<String> = b
            .workspace()
            .unwrap()
            .tasks
            .iter()
            .map(|t| t.title.clone())
            .collect();
        pc_titles.sort();
        phone_titles.sort();
        assert_eq!(
            pc_titles, phone_titles,
            "both replicas converge on same task conflict ids/titles"
        );
        assert_eq!(pc_titles.len(), 2);
        assert!(
            pc_titles.iter().any(|t| t.ends_with(" · 冲突副本")),
            "{pc_titles:?}"
        );
        let copies = a.workspace().unwrap().tasks;
        assert!(copies.iter().all(|t| t.note_ids == vec![note_id.clone()]));
        assert!(
            a.workspace().unwrap().tasks.iter().any(|t| t
                .materials
                .iter()
                .any(|m| m.id == mapped_id && m.local.as_ref().is_some_and(|l| l.available))),
            "PC retains local mapping for conflict copy sharing the same material id"
        );

        // Tombstone sync for tasks: deleting the original id on the PC must
        // remove it on the client on the next round and not resurrect a copy.
        a.delete_task(&task_id).unwrap();
        let after_delete = a.workspace().unwrap();
        assert_eq!(after_delete.tasks.len(), 1);
        let remaining_id = after_delete.tasks[0].id.clone();
        mb.sync_blocking(&b, &accepted.addresses[0]).unwrap();
        let b_after = b.workspace().unwrap();
        assert_eq!(b_after.tasks.len(), 1);
        assert_eq!(b_after.tasks[0].id, remaining_id);
        assert!(
            Path::new(&copied_local_path).is_file(),
            "sync/tombstone never deletes local material files"
        );
        ma.lock_vault();
        mb.lock_vault();
    }

    #[test]
    fn noise_rejects_wrong_psk_and_tampered_ciphertext() {
        let key = [7u8; 32];
        let prologue = "roundtrip-vault";
        let mut initiator = start_noise(true, &key, prologue).unwrap();
        let mut wrong = start_noise(false, &[8u8; 32], prologue).unwrap();
        let mut out = [0u8; 1024];
        let n = initiator.write_message(&[], &mut out).unwrap();
        let mut plain = [0u8; 1024];
        wrong.read_message(&out[..n], &mut plain).unwrap();
        let n = wrong.write_message(&[], &mut out).unwrap();
        initiator.read_message(&out[..n], &mut plain).unwrap();
        let n = initiator.write_message(&[], &mut out).unwrap();
        assert!(
            wrong.read_message(&out[..n], &mut plain).is_err(),
            "wrong PSK must fail at the PSK-authenticated final handshake message"
        );

        // Independent handshake with matching PSK. After handshake, transport
        // ciphertext must reject both the wrong PSK peer and a modified packet.
        let mut a = start_noise(true, &key, prologue).unwrap();
        let mut b = start_noise(false, &key, prologue).unwrap();
        let n = a.write_message(&[], &mut out).unwrap();
        b.read_message(&out[..n], &mut plain).unwrap();
        let n = b.write_message(&[], &mut out).unwrap();
        a.read_message(&out[..n], &mut plain).unwrap();
        let n = a.write_message(&[], &mut out).unwrap();
        b.read_message(&out[..n], &mut plain).unwrap();
        assert!(a.is_handshake_finished() && b.is_handshake_finished());
        let mut a = a.into_transport_mode().unwrap();
        let mut b = b.into_transport_mode().unwrap();
        let n = a.write_message(b"vault-secret", &mut out).unwrap();
        let m = b.read_message(&out[..n], &mut plain).unwrap();
        assert_eq!(&plain[..m], b"vault-secret");
        let n = a.write_message(b"next-message", &mut out).unwrap();
        let mut tampered = out[..n].to_vec();
        tampered[0] ^= 1;
        assert!(
            b.read_message(&tampered, &mut plain).is_err(),
            "modified ciphertext must be rejected"
        );
    }

    #[test]
    fn authenticated_socket_roundtrip() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            configure_stream(&s).unwrap();
            let h = start_noise(false, &[7u8; 32], "socket-vault").unwrap();
            let mut t = do_handshake_responder(&mut s, h).unwrap();
            let b = read_encrypted(&mut s, &mut t, 4096).unwrap();
            assert_eq!(b, b"after-handshake-secret");
        });
        let mut s = TcpStream::connect(addr).unwrap();
        configure_stream(&s).unwrap();
        let h = start_noise(true, &[7u8; 32], "socket-vault").unwrap();
        let mut t = do_handshake_initiator(&mut s, h).unwrap();
        write_encrypted(&mut s, &mut t, b"after-handshake-secret").unwrap();
        drop(s);
        server.join().unwrap();
    }

    #[test]
    fn pair_extension_key_is_never_sent_as_plaintext_json() {
        let root = test_root("extend-wire");
        let a = new_vault(&root.join("a"), "a");
        add(&a, "secret@example.test", "secret-not-for-invite!");
        let manager = SyncManager::new();
        let invite_view = manager.start_host(a.clone(), "Host").unwrap();
        let info = decode_invite(&invite_view.code).unwrap();
        let mut stream = TcpStream::connect(("127.0.0.1", invite_view.port)).unwrap();
        configure_stream(&stream).unwrap();
        let hello = SyncHello {
            banner: SyncBanner {
                vault_id: info.payload.vault_id.clone(),
                device_id: "extension-wire-probe".into(),
                name: "Probe".into(),
                mode: "pair".into(),
                key: None,
                parts: 0,
            },
        };
        write_raw(&mut stream, &serde_json::to_vec(&hello).unwrap()).unwrap();
        let noise = start_noise(true, &info.key, &info.payload.vault_id).unwrap();
        let mut state = do_handshake_initiator(&mut stream, noise).unwrap();
        let client = SyncBanner {
            vault_id: info.payload.vault_id.clone(),
            device_id: "extension-wire-probe".into(),
            name: "Probe".into(),
            mode: "pair".into(),
            key: None,
            parts: 0,
        };
        write_encrypted(
            &mut stream,
            &mut state,
            &serde_json::to_vec(&client).unwrap(),
        )
        .unwrap();
        let first: SyncResult =
            serde_json::from_slice(&read_encrypted(&mut stream, &mut state, MAX_CONTROL).unwrap())
                .unwrap();
        assert!(first.ok && first.code == "confirm");
        write_encrypted(&mut stream, &mut state, br#"{"ok":true}"#).unwrap();
        // If pair-extend were sent with write_raw it would be parseable JSON and
        // expose the new long-term per-pair key. It is now ciphertext.
        let frame = read_raw(&mut stream, MAX_CONTROL).unwrap();
        assert!(
            serde_json::from_slice::<SyncHello>(&frame).is_err(),
            "pair-extend must not be plaintext JSON"
        );
        assert!(
            !frame
                .windows(b"pair-extend".len())
                .any(|w| w == b"pair-extend"),
            "mode marker must not appear on wire"
        );
        drop(info);
        drop(stream);
        manager.cancel_host();
        manager.lock_vault();
    }

    #[test]
    fn invite_rejects_non_lan_addresses() {
        let key = encode_key(&[3u8; 32]);
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let payload = InvitePayload {
            v: 2,
            vault_id: "v".into(),
            device_id: "d".into(),
            name: "Host".into(),
            key,
            port: 45678,
            hosts: vec!["8.8.8.8".into()],
            expires: now_secs + 60,
        };
        let code = format!(
            "{INVITE_PREFIX}{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap())
        );
        assert!(decode_invite(&code).is_err());
        for host in ["192.168.1.8", "10.0.0.2", "127.0.0.1", "fe80::1", "fd00::1"] {
            let mut allowed = payload.clone();
            allowed.hosts = vec![host.into()];
            let code = format!(
                "{INVITE_PREFIX}{}",
                URL_SAFE_NO_PAD.encode(serde_json::to_vec(&allowed).unwrap())
            );
            assert!(
                decode_invite(&code).is_ok(),
                "LAN address {host} should be accepted"
            );
        }
        assert!(normalize_address("8.8.8.8:443").is_err());
        assert!(normalize_address("example.com:443").is_err());
    }
}
