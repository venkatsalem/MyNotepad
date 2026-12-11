use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use rand::RngCore;
use scrypt::{scrypt, Params};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use unicode_normalization::UnicodeNormalization;
use zeroize::Zeroize;

use crate::file_ops::{legacy_electron_data_dirs, resolve_app_data_dir};
use crate::text_codec::write_file_atomic;
use crate::types::{VaultEntry, VaultEntryInput, VaultResult, VaultStatus};

const FORMAT: &str = "mynotepad-vault";
const VERSION: u32 = 1;
const KEY_LEN: usize = 32;
const DEFAULT_N: u32 = 1 << 17;
const DEFAULT_R: u32 = 8;
const DEFAULT_P: u32 = 1;
const AUTO_LOCK_MINUTES: u32 = 5;
const CLIPBOARD_CLEAR_MS: u64 = 30_000;
const MIN_MASTER_LENGTH: usize = 6;
const VAULT_FILE_NAME: &str = "vault.mnvault";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct KdfParams {
    name: String,
    #[serde(rename = "N")]
    n: u32,
    r: u32,
    p: u32,
}

impl KdfParams {
    fn default_scrypt() -> Self {
        Self {
            name: "scrypt".to_owned(),
            n: DEFAULT_N,
            r: DEFAULT_R,
            p: DEFAULT_P,
        }
    }
}

/// Exact field order required for GCM Additional Authenticated Data compatibility
/// with existing Electron vault files.
#[derive(Serialize)]
struct HeaderAad<'a> {
    format: &'a str,
    version: u32,
    kdf: &'a KdfParams,
    salt: &'a str,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct VaultFile {
    format: String,
    version: u32,
    kdf: KdfParams,
    salt: String,
    iv: String,
    tag: String,
    ciphertext: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct VaultPlain {
    entries: Vec<VaultEntry>,
}

struct UnlockedState {
    key: [u8; KEY_LEN],
    salt: Vec<u8>,
    kdf: KdfParams,
    entries: Vec<VaultEntry>,
    last_activity: Instant,
}

impl Drop for UnlockedState {
    fn drop(&mut self) {
        self.key.zeroize();
        self.salt.zeroize();
        for entry in &mut self.entries {
            entry.password.zeroize();
            entry.notes.zeroize();
        }
    }
}

struct InnerVault {
    unlocked: Option<UnlockedState>,
    clipboard_secret: Option<String>,
    clipboard_gen: u64,
}

/// One scheduler thread for the auto-lock timer instead of one sleeping thread
/// per activity touch. The thread is parked on a condvar when idle.
struct IdleScheduler {
    deadline: Mutex<Option<Instant>>,
    cv: Condvar,
    app: Mutex<Option<AppHandle>>,
    inner: Arc<Mutex<InnerVault>>,
}

impl IdleScheduler {
    fn new(inner: Arc<Mutex<InnerVault>>) -> Arc<Self> {
        let scheduler = Arc::new(Self {
            deadline: Mutex::new(None),
            cv: Condvar::new(),
            app: Mutex::new(None),
            inner,
        });
        let worker = Arc::clone(&scheduler);
        thread::spawn(move || idle_loop(worker));
        scheduler
    }

    fn signal(&self, app: &AppHandle) {
        if let Ok(mut guard) = self.app.lock() {
            if guard.is_none() {
                *guard = Some(app.clone());
            }
        }
        if let Ok(mut deadline) = self.deadline.lock() {
            *deadline =
                Some(Instant::now() + Duration::from_secs(u64::from(AUTO_LOCK_MINUTES) * 60));
        }
        self.cv.notify_one();
    }

    fn clear(&self) {
        if let Ok(mut deadline) = self.deadline.lock() {
            *deadline = None;
        }
        self.cv.notify_one();
    }
}

fn idle_loop(scheduler: Arc<IdleScheduler>) {
    loop {
        let mut guard = scheduler.deadline.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            match *guard {
                None => {
                    guard = scheduler.cv.wait(guard).unwrap_or_else(|e| e.into_inner());
                }
                Some(at) => {
                    let now = Instant::now();
                    if now >= at {
                        break;
                    }
                    let (next, _) = scheduler
                        .cv
                        .wait_timeout(guard, at.saturating_duration_since(now))
                        .unwrap_or_else(|e| e.into_inner());
                    guard = next;
                }
            }
        }
        *guard = None;
        drop(guard);

        let should_lock = {
            let guard = scheduler.inner.lock().unwrap_or_else(|e| e.into_inner());
            match &guard.unlocked {
                Some(unlocked) => {
                    unlocked.last_activity.elapsed()
                        >= Duration::from_secs(u64::from(AUTO_LOCK_MINUTES) * 60)
                }
                None => false,
            }
        };
        if should_lock {
            let app = scheduler.app.lock().ok().and_then(|guard| guard.clone());
            if let Some(app) = app {
                let manager = VaultManager {
                    inner: Arc::clone(&scheduler.inner),
                    idle: Arc::clone(&scheduler),
                };
                manager.lock_with_reason(&app, "idle");
            }
        }
    }
}

#[derive(Clone)]
pub struct VaultManager {
    inner: Arc<Mutex<InnerVault>>,
    idle: Arc<IdleScheduler>,
}

impl VaultManager {
    pub fn new() -> Self {
        let inner = Arc::new(Mutex::new(InnerVault {
            unlocked: None,
            clipboard_secret: None,
            clipboard_gen: 0,
        }));
        let idle = IdleScheduler::new(Arc::clone(&inner));
        Self { inner, idle }
    }

    /// Clone the manager for use inside `spawn_blocking` closures.
    pub fn handle(&self) -> VaultManager {
        self.clone()
    }

    pub fn lock_with_reason(&self, app: &AppHandle, reason: &str) {
        let was_unlocked = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let had = guard.unlocked.take().is_some();
            clear_copied_secret_locked(&mut guard);
            had
        };
        self.idle.clear();
        if was_unlocked {
            let _ = app.emit("vault-locked", reason.to_owned());
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn new_uuid_v4() -> String {
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3],
        b[4], b[5],
        b[6], b[7],
        b[8], b[9],
        b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

fn resolve_vault_path(app: &AppHandle) -> PathBuf {
    let app_data_dir = resolve_app_data_dir(app);
    let target = app_data_dir.join(VAULT_FILE_NAME);
    if !target.exists() {
        for legacy in legacy_electron_data_dirs() {
            let legacy_vault = legacy.join(VAULT_FILE_NAME);
            if legacy_vault.is_file() {
                let _ = fs::create_dir_all(&app_data_dir);
                let _ = fs::copy(&legacy_vault, &target);
                break;
            }
        }
    }
    target
}

fn derive_key(password: &str, salt: &[u8], kdf: &KdfParams) -> Result<[u8; KEY_LEN], String> {
    if kdf.name != "scrypt"
        || kdf.n < (1 << 14)
        || kdf.n > (1 << 20)
        || !kdf.n.is_power_of_two()
        || kdf.r < 1
        || kdf.r > 16
        || kdf.p < 1
        || kdf.p > 4
    {
        return Err("The vault file is not in a format this version understands.".to_owned());
    }
    let log_n = kdf.n.trailing_zeros() as u8;
    let params = Params::new(log_n, kdf.r, kdf.p, KEY_LEN)
        .map_err(|_| "The vault file is not in a format this version understands.".to_owned())?;
    let mut normalized = password.nfc().collect::<String>();
    let mut key = [0u8; KEY_LEN];
    let res = scrypt(normalized.as_bytes(), salt, &params, &mut key);
    normalized.zeroize();
    res.map_err(|_| "Key derivation failed.".to_owned())?;
    Ok(key)
}

fn header_aad(kdf: &KdfParams, salt_b64: &str) -> Result<Vec<u8>, String> {
    serde_json::to_vec(&HeaderAad {
        format: FORMAT,
        version: VERSION,
        kdf,
        salt: salt_b64,
    })
    .map_err(|_| "Failed to serialize vault header.".to_owned())
}

fn seal_vault(
    plain: &VaultPlain,
    key_bytes: &[u8; KEY_LEN],
    salt: &[u8],
    kdf: &KdfParams,
) -> Result<VaultFile, String> {
    let salt_b64 = BASE64.encode(salt);
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let aad = header_aad(kdf, &salt_b64)?;
    let mut plain_json =
        serde_json::to_vec(plain).map_err(|_| "Failed to serialize vault contents.".to_owned())?;

    let key = Key::<Aes256Gcm>::from_slice(key_bytes);
    let cipher = Aes256Gcm::new(key);
    let nonce = Nonce::from_slice(&iv);
    let sealed = cipher
        .encrypt(
            nonce,
            Payload {
                msg: &plain_json,
                aad: &aad,
            },
        )
        .map_err(|_| "Failed to encrypt vault.".to_owned());
    plain_json.zeroize();
    let sealed = sealed?;

    if sealed.len() < 16 {
        return Err("Encrypted payload malformed.".to_owned());
    }
    let split = sealed.len() - 16;
    Ok(VaultFile {
        format: FORMAT.to_owned(),
        version: VERSION,
        kdf: kdf.clone(),
        salt: salt_b64,
        iv: BASE64.encode(iv),
        tag: BASE64.encode(&sealed[split..]),
        ciphertext: BASE64.encode(&sealed[..split]),
    })
}

fn read_vault_file(path: &Path) -> Result<VaultFile, String> {
    let raw =
        fs::read_to_string(path).map_err(|_| "The vault file could not be read.".to_owned())?;
    let parsed: VaultFile =
        serde_json::from_str(&raw).map_err(|_| "The vault file could not be read.".to_owned())?;

    let k = &parsed.kdf;
    let valid = parsed.format == FORMAT
        && parsed.version == VERSION
        && k.name == "scrypt"
        && k.n >= (1 << 14)
        && k.n <= (1 << 20)
        && k.n.is_power_of_two()
        && k.r >= 1
        && k.r <= 16
        && k.p >= 1
        && k.p <= 4
        && !parsed.salt.is_empty()
        && !parsed.iv.is_empty()
        && !parsed.tag.is_empty();

    if !valid {
        return Err("The vault file is not in a format this version understands.".to_owned());
    }
    Ok(parsed)
}

fn open_vault_file(file: &VaultFile, password: &str) -> Result<UnlockedState, String> {
    let salt = BASE64
        .decode(&file.salt)
        .map_err(|_| "Wrong master password (or the vault file is damaged).".to_owned())?;
    let iv = BASE64
        .decode(&file.iv)
        .map_err(|_| "Wrong master password (or the vault file is damaged).".to_owned())?;
    let tag = BASE64
        .decode(&file.tag)
        .map_err(|_| "Wrong master password (or the vault file is damaged).".to_owned())?;
    let ct = BASE64
        .decode(&file.ciphertext)
        .map_err(|_| "Wrong master password (or the vault file is damaged).".to_owned())?;

    if iv.len() != 12 || tag.len() != 16 {
        return Err("Wrong master password (or the vault file is damaged).".to_owned());
    }

    let mut key = derive_key(password, &salt, &file.kdf)?;
    let aad = header_aad(&file.kdf, &file.salt)?;
    let mut combined = Vec::with_capacity(ct.len() + tag.len());
    combined.extend_from_slice(&ct);
    combined.extend_from_slice(&tag);

    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key));
    let nonce = Nonce::from_slice(&iv);
    let decrypted = cipher.decrypt(
        nonce,
        Payload {
            msg: &combined,
            aad: &aad,
        },
    );

    let mut plain_bytes = match decrypted {
        Ok(bytes) => bytes,
        Err(_) => {
            key.zeroize();
            return Err("Wrong master password (or the vault file is damaged).".to_owned());
        }
    };

    let parsed: Result<VaultPlain, _> = serde_json::from_slice(&plain_bytes);
    plain_bytes.zeroize();

    match parsed {
        Ok(data) => Ok(UnlockedState {
            key,
            salt,
            kdf: file.kdf.clone(),
            entries: data.entries,
            last_activity: Instant::now(),
        }),
        Err(_) => {
            key.zeroize();
            Err("Wrong master password (or the vault file is damaged).".to_owned())
        }
    }
}

fn persist_unlocked(vault_path: &Path, state: &UnlockedState) -> Result<(), String> {
    let sealed = seal_vault(
        &VaultPlain {
            entries: state.entries.clone(),
        },
        &state.key,
        &state.salt,
        &state.kdf,
    )?;
    let json = serde_json::to_vec(&sealed).map_err(|_| "Failed to serialize vault.".to_owned())?;
    write_file_atomic(vault_path, &json)
}

fn sorted_entries(entries: &[VaultEntry]) -> Vec<VaultEntry> {
    let mut cloned = entries.to_vec();
    cloned.sort_by(|a, b| {
        a.title
            .to_lowercase()
            .cmp(&b.title.to_lowercase())
            .then_with(|| a.title.cmp(&b.title))
    });
    cloned
}

fn clean_entry_input(input: VaultEntryInput) -> Result<VaultEntryInput, String> {
    let title: String = input.title.trim().chars().take(500).collect();
    if title.is_empty() {
        return Err("A title is required.".to_owned());
    }
    Ok(VaultEntryInput {
        title,
        password: input.password.chars().take(10_000).collect(),
        notes: input.notes.chars().take(100_000).collect(),
    })
}

fn check_master_length(password: &str) -> Result<(), String> {
    if password.chars().count() < MIN_MASTER_LENGTH {
        return Err(format!(
            "The master password must be at least {} characters.",
            MIN_MASTER_LENGTH
        ));
    }
    Ok(())
}

fn clear_copied_secret_locked(inner: &mut InnerVault) {
    inner.clipboard_gen = inner.clipboard_gen.wrapping_add(1);
    if let Some(secret) = inner.clipboard_secret.take() {
        if let Ok(mut cb) = arboard::Clipboard::new() {
            if let Ok(current) = cb.get_text() {
                if current == secret {
                    let _ = cb.clear();
                }
            }
        }
    }
}

#[tauri::command]
pub fn vault_status(app: AppHandle, state: State<'_, VaultManager>) -> VaultStatus {
    let path = resolve_vault_path(&app);
    let unlocked = state
        .inner
        .lock()
        .map(|g| g.unlocked.is_some())
        .unwrap_or(false);
    VaultStatus {
        exists: path.is_file(),
        unlocked,
        auto_lock_minutes: AUTO_LOCK_MINUTES,
    }
}

#[tauri::command]
pub async fn vault_create(
    app: AppHandle,
    state: State<'_, VaultManager>,
    master_password: String,
) -> Result<VaultResult, String> {
    if let Err(e) = check_master_length(&master_password) {
        return Ok(VaultResult::err(e));
    }
    let path = resolve_vault_path(&app);
    if path.exists() {
        return Ok(VaultResult::err("A vault already exists."));
    }

    let manager = state.handle();
    let password = master_password;
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<UnlockedState, String> {
        let mut salt = vec![0u8; 16];
        rand::thread_rng().fill_bytes(&mut salt);
        let kdf = KdfParams::default_scrypt();
        let key = derive_key(&password, &salt, &kdf)?;
        let unlocked = UnlockedState {
            key,
            salt,
            kdf,
            entries: Vec::new(),
            last_activity: Instant::now(),
        };
        persist_unlocked(&path, &unlocked)?;
        Ok(unlocked)
    })
    .await;

    match result {
        Ok(Ok(unlocked)) => {
            {
                let mut guard = manager.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.unlocked = Some(unlocked);
            }
            manager.idle.signal(&app);
            Ok(VaultResult::ok(Vec::new()))
        }
        Ok(Err(e)) => Ok(VaultResult::err(e)),
        Err(_) => Ok(VaultResult::err("The vault operation failed.")),
    }
}

#[tauri::command]
pub async fn vault_unlock(
    app: AppHandle,
    state: State<'_, VaultManager>,
    master_password: String,
) -> Result<VaultResult, String> {
    {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.unlocked = None;
    }
    state.idle.clear();

    let manager = state.handle();
    let path = resolve_vault_path(&app);
    let password = master_password;
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<UnlockedState, String> {
        let file = read_vault_file(&path)?;
        open_vault_file(&file, &password)
    })
    .await;

    match result {
        Ok(Ok(unlocked)) => {
            let entries = sorted_entries(&unlocked.entries);
            {
                let mut guard = manager.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.unlocked = Some(unlocked);
            }
            manager.idle.signal(&app);
            Ok(VaultResult::ok(entries))
        }
        Ok(Err(e)) => Ok(VaultResult::err(e)),
        Err(_) => Ok(VaultResult::err("The vault operation failed.")),
    }
}

#[tauri::command]
pub fn vault_lock(app: AppHandle, state: State<'_, VaultManager>) {
    state.lock_with_reason(&app, "user");
}

#[tauri::command]
pub fn vault_list(app: AppHandle, state: State<'_, VaultManager>) -> VaultResult {
    let res = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref mut u) = guard.unlocked else {
            return VaultResult::err("The vault is locked.");
        };
        u.last_activity = Instant::now();
        VaultResult::ok(sorted_entries(&u.entries))
    };
    state.idle.signal(&app);
    res
}

#[tauri::command]
pub fn vault_add(
    app: AppHandle,
    state: State<'_, VaultManager>,
    entry: VaultEntryInput,
) -> VaultResult {
    let fields = match clean_entry_input(entry) {
        Ok(f) => f,
        Err(e) => return VaultResult::err(e),
    };
    let path = resolve_vault_path(&app);
    let now = now_ms();
    let new_entry = VaultEntry {
        id: new_uuid_v4(),
        title: fields.title,
        password: fields.password,
        notes: fields.notes,
        created_ms: now,
        updated_ms: now,
    };

    let entries = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref mut u) = guard.unlocked else {
            return VaultResult::err("The vault is locked.");
        };
        u.entries.push(new_entry);
        if persist_unlocked(&path, u).is_err() {
            u.entries.pop();
            return VaultResult::err("The vault operation failed.");
        }
        u.last_activity = Instant::now();
        sorted_entries(&u.entries)
    };
    state.idle.signal(&app);
    VaultResult::ok(entries)
}

#[tauri::command]
pub fn vault_update(
    app: AppHandle,
    state: State<'_, VaultManager>,
    id: String,
    entry: VaultEntryInput,
) -> VaultResult {
    let fields = match clean_entry_input(entry) {
        Ok(f) => f,
        Err(e) => return VaultResult::err(e),
    };
    let path = resolve_vault_path(&app);

    let entries = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref mut u) = guard.unlocked else {
            return VaultResult::err("The vault is locked.");
        };
        let Some(idx) = u.entries.iter().position(|x| x.id == id) else {
            return VaultResult::err("That entry no longer exists.");
        };
        let backup = u.entries[idx].clone();
        u.entries[idx].title = fields.title;
        u.entries[idx].password = fields.password;
        u.entries[idx].notes = fields.notes;
        u.entries[idx].updated_ms = now_ms();

        if persist_unlocked(&path, u).is_err() {
            u.entries[idx] = backup;
            return VaultResult::err("The vault operation failed.");
        }
        u.last_activity = Instant::now();
        sorted_entries(&u.entries)
    };
    state.idle.signal(&app);
    VaultResult::ok(entries)
}

#[tauri::command]
pub fn vault_remove(app: AppHandle, state: State<'_, VaultManager>, id: String) -> VaultResult {
    let path = resolve_vault_path(&app);

    let entries = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref mut u) = guard.unlocked else {
            return VaultResult::err("The vault is locked.");
        };
        let prev = u.entries.clone();
        u.entries.retain(|x| x.id != id);
        if persist_unlocked(&path, u).is_err() {
            u.entries = prev;
            return VaultResult::err("The vault operation failed.");
        }
        u.last_activity = Instant::now();
        sorted_entries(&u.entries)
    };
    state.idle.signal(&app);
    VaultResult::ok(entries)
}

#[tauri::command]
pub async fn vault_change_master(
    app: AppHandle,
    state: State<'_, VaultManager>,
    current: String,
    next: String,
) -> Result<VaultResult, String> {
    if let Err(e) = check_master_length(&next) {
        return Ok(VaultResult::err(e));
    }

    let existing_entries = {
        let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref unlocked) = guard.unlocked else {
            return Ok(VaultResult::err("The vault is locked."));
        };
        unlocked.entries.clone()
    };

    let manager = state.handle();
    let path = resolve_vault_path(&app);
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<UnlockedState, String> {
        let file = read_vault_file(&path)?;
        // Re-verify the current password against the file before replacing the key.
        open_vault_file(&file, &current)?;

        let mut salt = vec![0u8; 16];
        rand::thread_rng().fill_bytes(&mut salt);
        let kdf = KdfParams::default_scrypt();
        let key = derive_key(&next, &salt, &kdf)?;
        let replaced = UnlockedState {
            key,
            salt,
            kdf,
            entries: existing_entries,
            last_activity: Instant::now(),
        };
        persist_unlocked(&path, &replaced)?;
        Ok(replaced)
    })
    .await;

    match result {
        Ok(Ok(replaced)) => {
            let entries = sorted_entries(&replaced.entries);
            {
                let mut guard = manager.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.unlocked = Some(replaced);
            }
            manager.idle.signal(&app);
            Ok(VaultResult::ok(entries))
        }
        Ok(Err(e)) => Ok(VaultResult::err(e)),
        Err(_) => Ok(VaultResult::err("The vault operation failed.")),
    }
}

#[tauri::command]
pub fn vault_copy_secret(state: State<'_, VaultManager>, text: String) {
    let gen_id = {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        clear_copied_secret_locked(&mut guard);
        if let Ok(mut cb) = arboard::Clipboard::new() {
            let _ = cb.set_text(text.clone());
        }
        guard.clipboard_secret = Some(text);
        guard.clipboard_gen
    };

    let manager_clone = state.inner.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(CLIPBOARD_CLEAR_MS));
        let mut guard = manager_clone.lock().unwrap_or_else(|e| e.into_inner());
        if guard.clipboard_gen == gen_id {
            clear_copied_secret_locked(&mut guard);
        }
    });
}

#[tauri::command]
pub fn vault_touch(app: AppHandle, state: State<'_, VaultManager>) {
    {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref mut unlocked) = guard.unlocked else {
            return;
        };
        unlocked.last_activity = Instant::now();
    }
    state.idle.signal(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vault_seal_open_roundtrip_and_wrong_password_rejected() {
        let dir = std::env::temp_dir().join(format!("mynotepad_vault_test_{}", new_uuid_v4()));
        fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join(VAULT_FILE_NAME);

        // Use fast N=1<<14 for quick unit test while verifying the exact KDF & AES-256-GCM AAD path.
        let kdf = KdfParams {
            name: "scrypt".to_owned(),
            n: 1 << 14,
            r: 8,
            p: 1,
        };
        let mut salt = vec![0u8; 16];
        rand::thread_rng().fill_bytes(&mut salt);
        let key = derive_key("CorrectHorse1!", &salt, &kdf).unwrap();

        let entry = VaultEntry {
            id: new_uuid_v4(),
            title: "GitHub Token".to_owned(),
            password: "s3cr3t-value".to_owned(),
            notes: "personal".to_owned(),
            created_ms: 1_700_000_000_000,
            updated_ms: 1_700_000_000_000,
        };

        let unlocked = UnlockedState {
            key,
            salt,
            kdf,
            entries: vec![entry.clone()],
            last_activity: Instant::now(),
        };
        persist_unlocked(&file_path, &unlocked).unwrap();

        let loaded_file = read_vault_file(&file_path).unwrap();
        let reopened = open_vault_file(&loaded_file, "CorrectHorse1!").unwrap();
        assert_eq!(reopened.entries.len(), 1);
        assert_eq!(reopened.entries[0].title, entry.title);
        assert_eq!(reopened.entries[0].password, entry.password);

        let bad = open_vault_file(&loaded_file, "WrongPassword!");
        assert!(bad.is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
