use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crossbeam_channel::{unbounded as cb_unbounded, Sender as CbSender, TryRecvError};
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use tauri::{window::Color, AppHandle, Emitter, Manager, State, Theme, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

use crate::text_codec::{
    decode_bytes, detect_eol, detect_language, encode_text_cow, sniff_binary,
    write_file_atomic_fast, write_text_file,
};
use crate::types::{
    EditorTab, FileDetailsPayload, FileEncoding, FileStatInfo, LineEnding, LoadedFilePayload,
    SaveFileResult, SessionLoadPayload, SessionMetaPayload, SessionStatePayload, SessionTabMeta,
};

const SELF_WRITE_IGNORE_MS: u64 = 1200;
const WATCH_DEBOUNCE_MS: u64 = 250;
const INITIAL_SNIFF_BYTES: usize = 8192;

const KNOWN_GOOGLE_EDITOR_FONT_NAMES: &[&str] = &[
    "Anonymous Pro",
    "Azeret Mono",
    "B612 Mono",
    "Chivo Mono",
    "Cousine",
    "Cutive Mono",
    "DM Mono",
    "Fira Code",
    "Fira Mono",
    "Fragment Mono",
    "Google Sans",
    "Google Sans Code",
    "Google Sans Display",
    "Google Sans Mono",
    "Google Sans Text",
    "IBM Plex Mono",
    "Inconsolata",
    "JetBrains Mono",
    "Kode Mono",
    "M PLUS 1 Code",
    "Major Mono Display",
    "Martian Mono",
    "Nanum Gothic Coding",
    "Noto Sans Mono",
    "Nova Mono",
    "Overpass Mono",
    "Oxygen Mono",
    "PT Mono",
    "Recursive",
    "Red Hat Mono",
    "Roboto Mono",
    "Share Tech Mono",
    "Silkscreen",
    "Sono",
    "Source Code Pro",
    "Space Mono",
    "Spline Sans Mono",
    "Syne Mono",
    "Ubuntu Mono",
    "Victor Mono",
    "VT323",
    "Xanh Mono",
];

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedTabRecord {
    id: String,
    title: String,
    file_path: Option<String>,
    draft_file: Option<String>,
    language: String,
    eol: LineEnding,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    encoding: Option<FileEncoding>,
    dirty: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSessionRecord {
    active_tab_id: Option<String>,
    tabs: Vec<PersistedTabRecord>,
}

fn content_hash(text: &str) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

struct SessionTracker {
    owned_drafts: HashSet<String>,
    protected_drafts: HashSet<String>,
    /// Fingerprint instead of a full second copy of each draft's text.
    last_draft_hash: HashMap<String, u64>,
}

impl SessionTracker {
    fn new() -> Self {
        Self {
            owned_drafts: HashSet::new(),
            protected_drafts: HashSet::new(),
            last_draft_hash: HashMap::new(),
        }
    }
}

enum WatchControl {
    Update(Vec<String>),
    Shutdown,
}

pub struct AppFileState {
    pub pending_initial_paths: Mutex<Vec<PathBuf>>,
    pub renderer_ready: Mutex<bool>,
    pub self_write_until: Arc<Mutex<HashMap<String, Instant>>>,
    session_tracker: Arc<Mutex<SessionTracker>>,
    cached_google_fonts: Arc<Mutex<Option<Vec<String>>>>,
    watch_tx: Mutex<Option<CbSender<WatchControl>>>,
}

impl AppFileState {
    pub fn new(initial_paths: Vec<PathBuf>) -> Self {
        Self {
            pending_initial_paths: Mutex::new(initial_paths),
            renderer_ready: Mutex::new(false),
            self_write_until: Arc::new(Mutex::new(HashMap::new())),
            session_tracker: Arc::new(Mutex::new(SessionTracker::new())),
            cached_google_fonts: Arc::new(Mutex::new(None)),
            watch_tx: Mutex::new(None),
        }
    }

    pub fn shutdown_watcher(&self) {
        if let Ok(mut guard) = self.watch_tx.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(WatchControl::Shutdown);
            }
        }
    }

    fn session_tracker(&self) -> Arc<Mutex<SessionTracker>> {
        Arc::clone(&self.session_tracker)
    }

    fn google_fonts_cache(&self) -> Arc<Mutex<Option<Vec<String>>>> {
        Arc::clone(&self.cached_google_fonts)
    }
}

pub fn normalize_watch_key(path: &Path) -> String {
    let abs = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let cleaned = strip_windows_verbatim(&abs);
    if cfg!(windows) {
        cleaned.to_lowercase()
    } else {
        cleaned
    }
}

pub fn strip_windows_verbatim(path: &Path) -> String {
    let s = path.to_string_lossy();
    if cfg!(windows) {
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{}", rest);
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return rest.to_owned();
        }
    }
    s.into_owned()
}

fn system_time_to_ms(t: std::io::Result<SystemTime>) -> Option<f64> {
    t.ok()
        .and_then(|st| st.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
}

fn file_title(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("Untitled")
        .to_owned()
}

/// Read a text file: sniff the first chunk for binary content before pulling
/// the rest into memory, and pre-size the buffer from the file metadata.
fn read_initial_bytes(path: &Path) -> Result<(Vec<u8>, Option<fs::Metadata>), String> {
    let mut file =
        fs::File::open(path).map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
    let meta = file.metadata().ok();
    let capacity = meta
        .as_ref()
        .map(|m| (m.len() as usize).min(8 * 1024 * 1024))
        .unwrap_or(0);
    let mut bytes = Vec::with_capacity(capacity);
    let mut prefix = [0u8; INITIAL_SNIFF_BYTES];
    let read = file
        .read(&mut prefix)
        .map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
    let prefix = &prefix[..read];
    let has_bom = prefix.starts_with(&[0xEF, 0xBB, 0xBF])
        || prefix.starts_with(&[0xFF, 0xFE])
        || prefix.starts_with(&[0xFE, 0xFF]);
    if !has_bom {
        sniff_binary(prefix, path)?;
    }
    bytes.extend_from_slice(prefix);
    file.read_to_end(&mut bytes)
        .map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
    Ok((bytes, meta))
}

pub fn load_file_from_disk(path: &Path) -> Result<LoadedFilePayload, String> {
    let display_path =
        strip_windows_verbatim(&fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()));
    let canonical = PathBuf::from(&display_path);
    let (bytes, meta) = read_initial_bytes(&canonical)?;
    let decoded = decode_bytes(bytes, &canonical)?;

    Ok(LoadedFilePayload {
        file_path: display_path,
        title: file_title(&canonical),
        content: decoded.content,
        language: detect_language(&canonical).to_owned(),
        eol: decoded.eol,
        encoding: decoded.encoding,
        mtime_ms: meta.as_ref().and_then(|m| system_time_to_ms(m.modified())),
        size: meta.as_ref().map(|m| m.len()),
    })
}

pub fn resolve_app_data_dir(app: &AppHandle) -> PathBuf {
    if let Ok(dir) = app.path().app_data_dir() {
        return dir;
    }
    dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.venkatsalem.mynotepad")
}

pub fn legacy_electron_data_dirs() -> Vec<PathBuf> {
    let mut dirs_list = Vec::new();
    if let Some(base) = dirs::data_dir() {
        dirs_list.push(base.join("mynotepad"));
        let title_case = base.join("MyNotepad");
        if title_case != dirs_list[0] {
            dirs_list.push(title_case);
        }
    }
    dirs_list
}

fn copy_dir_recursive_if_missing(src: &Path, dst: &Path) {
    let Ok(entries) = fs::read_dir(src) else {
        return;
    };
    let _ = fs::create_dir_all(dst);
    for entry in entries.flatten() {
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive_if_missing(&src_path, &dst_path);
        } else if !dst_path.exists() {
            let _ = fs::copy(&src_path, &dst_path);
        }
    }
}

fn maybe_migrate_electron_session(app_data_dir: &Path) {
    let session_path = app_data_dir.join("session.json");
    if session_path.exists() {
        return;
    }
    for legacy in legacy_electron_data_dirs() {
        let legacy_session = legacy.join("session.json");
        if legacy_session.exists() {
            let _ = fs::create_dir_all(app_data_dir);
            let _ = fs::copy(&legacy_session, &session_path);
            let legacy_drafts = legacy.join("drafts");
            if legacy_drafts.is_dir() {
                copy_dir_recursive_if_missing(&legacy_drafts, &app_data_dir.join("drafts"));
            }
            break;
        }
    }
}

fn load_legacy_session_txt() -> Option<SessionStatePayload> {
    let local_app = dirs::data_local_dir()?;
    let legacy_file = local_app.join("mynotepad").join("session.txt");
    if !legacy_file.exists() {
        return None;
    }
    let text = fs::read_to_string(&legacy_file).ok()?;
    let mut active_idx: usize = 0;
    let mut tabs: Vec<EditorTab> = Vec::new();
    let mut untitled_count: usize = 1;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("ACTIVE ") {
            if let Ok(parsed) = rest.trim().parse::<usize>() {
                active_idx = parsed;
            }
        } else if let Some(file_path) = line.strip_prefix("FILE ") {
            let p = Path::new(file_path.trim());
            if p.is_file() {
                if let Ok(loaded) = load_file_from_disk(p) {
                    tabs.push(EditorTab {
                        id: format!("tab-{}-{}", stamp, tabs.len()),
                        title: loaded.title,
                        file_path: Some(loaded.file_path),
                        content: loaded.content,
                        language: loaded.language,
                        eol: loaded.eol,
                        encoding: Some(loaded.encoding),
                        dirty: false,
                    });
                }
            }
        } else if let Some(draft_path) = line.strip_prefix("DRAFT ") {
            let p = Path::new(draft_path.trim());
            if p.is_file() {
                if let Ok(content) = fs::read_to_string(p) {
                    let dirty = !content.is_empty();
                    let eol = detect_eol(&content);
                    tabs.push(EditorTab {
                        id: format!("tab-{}-{}", stamp, tabs.len()),
                        title: format!("Untitled-{}", untitled_count),
                        file_path: None,
                        content,
                        language: "plaintext".to_owned(),
                        eol,
                        encoding: None,
                        dirty,
                    });
                    untitled_count += 1;
                }
            }
        }
    }

    if tabs.is_empty() {
        return None;
    }
    let clamped = active_idx.min(tabs.len() - 1);
    Some(SessionStatePayload {
        active_tab_id: Some(tabs[clamped].id.clone()),
        tabs,
    })
}

/* -------------------------------------------------------------------------- */
/* File watcher                                                               */
/* -------------------------------------------------------------------------- */

fn watch_file_name(name: &std::ffi::OsStr) -> String {
    let s = name.to_string_lossy();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s.into_owned()
    }
}

fn apply_watch_update(
    paths: Vec<String>,
    watcher: &mut Option<RecommendedWatcher>,
    watched_dirs: &mut HashSet<PathBuf>,
    watched_files: &mut HashMap<String, String>,
    watched_by_dir: &mut HashMap<PathBuf, HashSet<String>>,
) {
    watched_files.clear();
    watched_by_dir.clear();
    let mut desired_dirs: HashSet<PathBuf> = HashSet::new();

    for p in paths {
        let pb = PathBuf::from(&p);
        let key = normalize_watch_key(&pb);
        watched_files.insert(key, p);
        if let Some(parent) = pb.parent() {
            if !parent.as_os_str().is_empty() && parent.exists() {
                desired_dirs.insert(parent.to_path_buf());
                if let Some(name) = pb.file_name() {
                    watched_by_dir
                        .entry(parent.to_path_buf())
                        .or_default()
                        .insert(watch_file_name(name));
                }
            }
        }
    }

    if let Some(w) = watcher.as_mut() {
        for old_dir in watched_dirs.difference(&desired_dirs) {
            let _ = w.unwatch(old_dir);
        }
        for new_dir in desired_dirs.difference(watched_dirs) {
            let _ = w.watch(new_dir, RecursiveMode::NonRecursive);
        }
    }
    *watched_dirs = desired_dirs;
}

fn ensure_watcher_thread(
    app: &AppHandle,
    state: &AppFileState,
) -> Result<CbSender<WatchControl>, String> {
    let mut guard = state
        .watch_tx
        .lock()
        .map_err(|_| "Watcher lock poisoned".to_owned())?;
    if let Some(tx) = guard.as_ref() {
        return Ok(tx.clone());
    }

    let (ctrl_tx, ctrl_rx) = cb_unbounded::<WatchControl>();
    let app_handle = app.clone();
    let self_write_until = Arc::clone(&state.self_write_until);

    thread::spawn(move || {
        let (fs_tx, fs_rx) = cb_unbounded::<notify::Result<Event>>();
        let mut watcher: Option<RecommendedWatcher> = notify::RecommendedWatcher::new(
            move |res| {
                let _ = fs_tx.send(res);
            },
            Config::default(),
        )
        .ok();

        let mut watched_dirs: HashSet<PathBuf> = HashSet::new();
        // normalized file key -> original filePath string requested by frontend
        let mut watched_files: HashMap<String, String> = HashMap::new();
        // raw watch directory -> file names that are actually open
        let mut watched_by_dir: HashMap<PathBuf, HashSet<String>> = HashMap::new();
        let mut pending_paths: HashSet<String> = HashSet::new();
        let mut last_event_at: Option<Instant> = None;

        loop {
            // Drain queued control messages without a polling timer.
            loop {
                match ctrl_rx.try_recv() {
                    Ok(WatchControl::Shutdown) => return,
                    Ok(WatchControl::Update(paths)) => apply_watch_update(
                        paths,
                        &mut watcher,
                        &mut watched_dirs,
                        &mut watched_files,
                        &mut watched_by_dir,
                    ),
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => return,
                }
            }

            let deadline = if pending_paths.is_empty() {
                None
            } else {
                last_event_at.map(|t| t + Duration::from_millis(WATCH_DEBOUNCE_MS))
            };
            let timeout = deadline
                .map(|d| d.saturating_duration_since(Instant::now()))
                .unwrap_or(Duration::from_secs(3600));

            // Idle = blocked on the channels (0 wakeups/sec); pending = wake at
            // the debounce deadline.
            crossbeam_channel::select! {
                recv(ctrl_rx) -> msg => {
                    match msg {
                        Ok(WatchControl::Shutdown) => return,
                        Ok(WatchControl::Update(paths)) => apply_watch_update(
                            paths,
                            &mut watcher,
                            &mut watched_dirs,
                            &mut watched_files,
                            &mut watched_by_dir,
                        ),
                        Err(_) => return,
                    }
                }
                recv(fs_rx) -> event => {
                    match event {
                        Ok(Ok(event)) => {
                            let now = Instant::now();
                            for ev_path in event.paths {
                                // Cheap filename pre-filter: ignore unrelated
                                // files in the same folder without touching the
                                // filesystem.
                                let matches_open_file = ev_path
                                    .parent()
                                    .and_then(|parent| watched_by_dir.get(parent))
                                    .zip(ev_path.file_name())
                                    .map(|(names, name)| {
                                        names.contains(&watch_file_name(name))
                                    })
                                    .unwrap_or(false);
                                if !matches_open_file {
                                    continue;
                                }
                                let key = normalize_watch_key(&ev_path);
                                if let Some(orig) = watched_files.get(&key) {
                                    let ignore = self_write_until
                                        .lock()
                                        .ok()
                                        .and_then(|map| map.get(&key).copied())
                                        .map(|until| now < until)
                                        .unwrap_or(false);
                                    if !ignore {
                                        pending_paths.insert(orig.clone());
                                        last_event_at = Some(now);
                                    }
                                }
                            }
                        }
                        Ok(Err(_)) => {}
                        Err(_) => return,
                    }
                }
                default(timeout) => {}
            }

            if let Some(t) = last_event_at {
                if !pending_paths.is_empty()
                    && t.elapsed() >= Duration::from_millis(WATCH_DEBOUNCE_MS)
                {
                    let batch: Vec<String> = pending_paths.drain().collect();
                    last_event_at = None;
                    let _ = app_handle.emit("disk-files-changed", batch);
                }
            }
        }
    });

    *guard = Some(ctrl_tx.clone());
    Ok(ctrl_tx)
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                   */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub fn get_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

#[tauri::command]
pub async fn get_initial_files(
    state: State<'_, AppFileState>,
) -> Result<Vec<LoadedFilePayload>, String> {
    if let Ok(mut ready) = state.renderer_ready.lock() {
        *ready = true;
    }
    let paths: Vec<PathBuf> = state
        .pending_initial_paths
        .lock()
        .map(|mut g| g.drain(..).collect())
        .unwrap_or_default();

    Ok(tauri::async_runtime::spawn_blocking(move || {
        paths
            .into_iter()
            .filter_map(|p| load_file_from_disk(&p).ok())
            .collect()
    })
    .await
    .unwrap_or_default())
}

#[tauri::command]
pub async fn read_file(file_path: String) -> Result<LoadedFilePayload, String> {
    tauri::async_runtime::spawn_blocking(move || load_file_from_disk(Path::new(&file_path)))
        .await
        .map_err(|e| format!("Failed to read file: {}", e))?
}

#[tauri::command]
pub async fn stat_files(file_paths: Vec<String>) -> Vec<FileStatInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        file_paths
            .into_iter()
            .map(|fp| {
                let p = Path::new(&fp);
                match fs::metadata(p) {
                    Ok(meta) if meta.is_file() => FileStatInfo {
                        file_path: fp,
                        exists: true,
                        mtime_ms: system_time_to_ms(meta.modified()).unwrap_or(0.0),
                        size: meta.len(),
                    },
                    _ => FileStatInfo {
                        file_path: fp,
                        exists: false,
                        mtime_ms: 0.0,
                        size: 0,
                    },
                }
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
pub fn set_watched_paths(
    app: AppHandle,
    state: State<'_, AppFileState>,
    file_paths: Vec<String>,
) -> Result<(), String> {
    let tx = ensure_watcher_thread(&app, &state)?;
    tx.send(WatchControl::Update(file_paths))
        .map_err(|_| "Failed to update file watcher".to_owned())
}

#[tauri::command]
pub async fn write_file(
    state: State<'_, AppFileState>,
    file_path: String,
    content: String,
    eol: LineEnding,
    encoding: Option<FileEncoding>,
) -> Result<SaveFileResult, String> {
    let enc = encoding.unwrap_or(FileEncoding::Utf8);
    let self_write_until = Arc::clone(&state.self_write_until);

    tauri::async_runtime::spawn_blocking(move || {
        let pb = PathBuf::from(&file_path);
        let key = normalize_watch_key(&pb);
        let now = Instant::now();
        if let Ok(mut guard) = self_write_until.lock() {
            guard.retain(|_, until| *until > now);
            guard.insert(key, now + Duration::from_millis(SELF_WRITE_IGNORE_MS));
        }

        let encoded = encode_text_cow(&content, eol, enc);
        write_text_file(&pb, &encoded)?;

        let canonical = fs::canonicalize(&pb).unwrap_or(pb);
        let display_path = strip_windows_verbatim(&canonical);
        let meta = fs::metadata(&canonical).ok();

        Ok::<SaveFileResult, String>(SaveFileResult {
            title: file_title(&canonical),
            language: detect_language(&canonical).to_owned(),
            file_path: display_path,
            encoding: enc,
            mtime_ms: meta.as_ref().and_then(|m| system_time_to_ms(m.modified())),
            size: meta.as_ref().map(|m| m.len()),
        })
    })
    .await
    .map_err(|e| format!("Failed to save file: {}", e))?
}

/* -------------------------------------------------------------------------- */
/* Session persistence                                                        */
/* -------------------------------------------------------------------------- */

fn empty_session() -> SessionLoadPayload {
    SessionLoadPayload {
        active_tab_id: None,
        tabs: Vec::new(),
    }
}

fn legacy_to_load_payload(session: SessionStatePayload) -> SessionLoadPayload {
    SessionLoadPayload {
        active_tab_id: session.active_tab_id,
        tabs: session
            .tabs
            .into_iter()
            .map(|t| SessionTabMeta {
                id: t.id,
                title: t.title,
                file_path: t.file_path,
                language: t.language,
                eol: t.eol,
                encoding: t.encoding,
                dirty: t.dirty,
                has_draft: false,
                content: Some(t.content),
                mtime_ms: None,
                size: None,
            })
            .collect(),
    }
}

fn load_session_impl(app: &AppHandle, tracker: &Arc<Mutex<SessionTracker>>) -> SessionLoadPayload {
    let app_data_dir = resolve_app_data_dir(app);
    maybe_migrate_electron_session(&app_data_dir);

    let session_path = app_data_dir.join("session.json");
    let drafts_dir = app_data_dir.join("drafts");

    if !session_path.exists() {
        return load_legacy_session_txt()
            .map(legacy_to_load_payload)
            .unwrap_or_else(empty_session);
    }

    let raw = match fs::read_to_string(&session_path) {
        Ok(s) => s,
        Err(_) => return empty_session(),
    };

    let parsed: PersistedSessionRecord = match serde_json::from_str(&raw) {
        Ok(p) => p,
        Err(_) => {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let bad_path = app_data_dir.join(format!("session.json.bad-{}", stamp));
            let _ = fs::rename(&session_path, bad_path);
            return empty_session();
        }
    };

    let mut tracker = tracker.lock().unwrap_or_else(|e| e.into_inner());
    let mut tabs: Vec<SessionTabMeta> = Vec::new();

    for entry in parsed.tabs {
        let draft_file = entry
            .draft_file
            .as_deref()
            .and_then(|d| Path::new(d).file_name())
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_owned());

        if let Some(ref df) = draft_file {
            tracker.owned_drafts.insert(df.clone());
        }

        let mut handled = false;
        if let Some(ref df) = draft_file {
            let draft_path = drafts_dir.join(df);
            if draft_path.is_file() {
                // Draft text stays on disk until the tab is first activated.
                let disk_meta = entry
                    .file_path
                    .as_ref()
                    .and_then(|fp| fs::metadata(fp).ok());
                let language = if entry.language.is_empty() {
                    "plaintext".to_owned()
                } else {
                    entry.language.clone()
                };
                tabs.push(SessionTabMeta {
                    id: entry.id.clone(),
                    title: entry.title.clone(),
                    file_path: entry.file_path.clone(),
                    language,
                    eol: entry.eol,
                    encoding: entry.encoding,
                    dirty: entry.dirty,
                    has_draft: true,
                    content: None,
                    mtime_ms: disk_meta
                        .as_ref()
                        .and_then(|m| system_time_to_ms(m.modified())),
                    size: disk_meta.as_ref().map(|m| m.len()),
                });
                handled = true;
            }
        }
        if handled {
            continue;
        }

        match entry.file_path {
            Some(fp) => {
                let pb = Path::new(&fp);
                if pb.is_file() {
                    let meta = fs::metadata(pb).ok();
                    tabs.push(SessionTabMeta {
                        id: entry.id,
                        title: entry.title,
                        file_path: Some(fp),
                        language: entry.language,
                        eol: entry.eol,
                        encoding: entry.encoding,
                        dirty: entry.dirty,
                        has_draft: false,
                        content: None,
                        mtime_ms: meta.as_ref().and_then(|m| system_time_to_ms(m.modified())),
                        size: meta.as_ref().map(|m| m.len()),
                    });
                }
            }
            None => {
                // Untitled tab whose draft vanished before the first debounced
                // write: keep the tab rather than silently dropping it.
                let language = if entry.language.is_empty() {
                    "plaintext".to_owned()
                } else {
                    entry.language
                };
                tabs.push(SessionTabMeta {
                    id: entry.id,
                    title: entry.title,
                    file_path: None,
                    language,
                    eol: entry.eol,
                    encoding: entry.encoding,
                    dirty: entry.dirty,
                    has_draft: false,
                    content: Some(String::new()),
                    mtime_ms: None,
                    size: None,
                });
            }
        }
    }

    let active_tab_id = parsed
        .active_tab_id
        .or_else(|| tabs.first().map(|t| t.id.clone()));

    SessionLoadPayload {
        active_tab_id,
        tabs,
    }
}

fn save_session_meta_impl(
    app: &AppHandle,
    tracker: &Arc<Mutex<SessionTracker>>,
    payload: SessionMetaPayload,
) {
    let app_data_dir = resolve_app_data_dir(app);
    let session_path = app_data_dir.join("session.json");
    let drafts_dir = app_data_dir.join("drafts");

    if fs::create_dir_all(&drafts_dir).is_err() {
        return;
    }

    let mut tracker = tracker.lock().unwrap_or_else(|e| e.into_inner());
    let mut keep_drafts: HashSet<String> = HashSet::new();
    let mut persisted_tabs: Vec<PersistedTabRecord> = Vec::with_capacity(payload.tabs.len());

    for tab in payload.tabs {
        let draft_file = if tab.file_path.is_none() || tab.dirty {
            let df = format!("{}.txt", tab.id);
            keep_drafts.insert(df.clone());
            tracker.owned_drafts.insert(df.clone());
            Some(df)
        } else {
            None
        };

        persisted_tabs.push(PersistedTabRecord {
            id: tab.id,
            title: tab.title,
            file_path: tab.file_path,
            draft_file,
            language: tab.language,
            eol: tab.eol,
            encoding: tab.encoding,
            dirty: tab.dirty,
        });
    }

    let record = PersistedSessionRecord {
        active_tab_id: payload.active_tab_id,
        tabs: persisted_tabs,
    };

    if let Ok(json) = serde_json::to_string_pretty(&record) {
        let _ = write_file_atomic_fast(&session_path, json.as_bytes());
    }

    let owned_list: Vec<String> = tracker.owned_drafts.iter().cloned().collect();
    for df in owned_list {
        if keep_drafts.contains(&df) || tracker.protected_drafts.contains(&df) {
            continue;
        }
        match fs::remove_file(drafts_dir.join(&df)) {
            Ok(_) => {
                tracker.owned_drafts.remove(&df);
                tracker.last_draft_hash.remove(&df);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                tracker.owned_drafts.remove(&df);
                tracker.last_draft_hash.remove(&df);
            }
            Err(_) => {}
        }
    }
}

/// Tab ids come from the renderer; reject anything that could escape the
/// drafts directory.
fn is_safe_tab_id(tab_id: &str) -> bool {
    !tab_id.is_empty()
        && tab_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn save_draft_impl(
    app: &AppHandle,
    tracker: &Arc<Mutex<SessionTracker>>,
    tab_id: &str,
    content: &str,
) -> Result<(), String> {
    if !is_safe_tab_id(tab_id) {
        return Err("Invalid tab id.".to_owned());
    }
    let drafts_dir = resolve_app_data_dir(app).join("drafts");
    fs::create_dir_all(&drafts_dir)
        .map_err(|e| format!("Failed to create drafts folder: {}", e))?;

    let draft_name = format!("{}.txt", tab_id);
    let hash = content_hash(content);
    let mut tracker = tracker.lock().unwrap_or_else(|e| e.into_inner());
    tracker.owned_drafts.insert(draft_name.clone());
    if tracker.last_draft_hash.get(&draft_name) == Some(&hash) {
        return Ok(());
    }
    write_file_atomic_fast(&drafts_dir.join(&draft_name), content.as_bytes())?;
    tracker.last_draft_hash.insert(draft_name, hash);
    Ok(())
}

#[tauri::command]
pub async fn load_session(
    app: AppHandle,
    state: State<'_, AppFileState>,
) -> Result<SessionLoadPayload, String> {
    let tracker = state.session_tracker();
    Ok(
        tauri::async_runtime::spawn_blocking(move || load_session_impl(&app, &tracker))
            .await
            .unwrap_or_else(|_| empty_session()),
    )
}

#[tauri::command]
pub async fn save_session_meta(
    app: AppHandle,
    state: State<'_, AppFileState>,
    payload: SessionMetaPayload,
) -> Result<(), String> {
    let tracker = state.session_tracker();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        save_session_meta_impl(&app, &tracker, payload)
    })
    .await;
    Ok(())
}

#[tauri::command]
pub async fn save_draft(
    app: AppHandle,
    state: State<'_, AppFileState>,
    tab_id: String,
    content: String,
) -> Result<(), String> {
    let tracker = state.session_tracker();
    tauri::async_runtime::spawn_blocking(move || save_draft_impl(&app, &tracker, &tab_id, &content))
        .await
        .map_err(|e| format!("Failed to save draft: {}", e))?
}

/// Load a draft's text on demand (restored dirty tabs are hydrated lazily).
#[tauri::command]
pub async fn read_draft(app: AppHandle, tab_id: String) -> Result<String, String> {
    if !is_safe_tab_id(&tab_id) {
        return Err("Invalid tab id.".to_owned());
    }
    let drafts_dir = resolve_app_data_dir(&app).join("drafts");
    tauri::async_runtime::spawn_blocking(move || {
        let path = drafts_dir.join(format!("{}.txt", tab_id));
        fs::read_to_string(&path).map_err(|e| format!("Failed to read draft: {}", e))
    })
    .await
    .map_err(|e| format!("Failed to read draft: {}", e))?
}

/* -------------------------------------------------------------------------- */
/* Misc commands                                                              */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub fn reveal_in_explorer(app: AppHandle, target_path: String) -> Result<(), String> {
    app.opener()
        .reveal_item_in_dir(Path::new(&target_path))
        .map_err(|e| format!("Failed to reveal {}: {}", target_path, e))
}

#[tauri::command]
pub async fn get_file_details(file_path: String) -> FileDetailsPayload {
    tauri::async_runtime::spawn_blocking(move || file_details_impl(&file_path))
        .await
        .unwrap_or_else(|_| FileDetailsPayload {
            exists: false,
            real_path: None,
            is_symlink: None,
            size: None,
            created_ms: None,
            modified_ms: None,
            accessed_ms: None,
            read_only: None,
            note: None,
        })
}

fn file_details_impl(file_path: &str) -> FileDetailsPayload {
    let pb = PathBuf::from(file_path);
    let sym_meta = match fs::symlink_metadata(&pb) {
        Ok(m) => m,
        Err(_) => {
            return FileDetailsPayload {
                exists: false,
                real_path: None,
                is_symlink: None,
                size: None,
                created_ms: None,
                modified_ms: None,
                accessed_ms: None,
                read_only: None,
                note: None,
            };
        }
    };

    let is_symlink = sym_meta.file_type().is_symlink();
    let canonical = fs::canonicalize(&pb)
        .ok()
        .map(|p| strip_windows_verbatim(&p));
    let real_path = canonical.filter(|c| is_symlink || c != file_path);

    let meta = fs::metadata(&pb).unwrap_or(sym_meta);
    let note = if cfg!(windows) && file_path.starts_with(r"\\") {
        Some("Network location".to_owned())
    } else {
        None
    };

    FileDetailsPayload {
        exists: true,
        real_path,
        is_symlink: Some(is_symlink),
        size: Some(meta.len()),
        created_ms: system_time_to_ms(meta.created()),
        modified_ms: system_time_to_ms(meta.modified()),
        accessed_ms: system_time_to_ms(meta.accessed()),
        read_only: Some(meta.permissions().readonly()),
        note,
    }
}

const THEME_PREF_FILE: &str = "theme.txt";
const DARK_WINDOW_BG: Color = Color(13, 17, 23, 255); // #0d1117
const LIGHT_WINDOW_BG: Color = Color(255, 255, 255, 255); // #ffffff

fn normalize_theme_source(source: &str) -> &'static str {
    match source {
        "light" => "light",
        "dark" => "dark",
        _ => "system",
    }
}

fn parse_saved_theme_source(raw: &str) -> &'static str {
    match raw.trim() {
        "light" => "light",
        "dark" => "dark",
        "system" => "system",
        _ => "dark",
    }
}

fn apply_window_theme(window: &WebviewWindow, source: &str) -> Result<(), String> {
    let theme = match source {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    };
    window
        .set_theme(theme)
        .map_err(|e| format!("Failed to set window theme: {}", e))?;
    let is_light = match source {
        "light" => true,
        "dark" => false,
        _ => matches!(window.theme(), Ok(Theme::Light)),
    };
    let _ = window.set_background_color(Some(if is_light {
        LIGHT_WINDOW_BG
    } else {
        DARK_WINDOW_BG
    }));
    Ok(())
}

pub fn apply_saved_window_theme(app: &AppHandle, window: &WebviewWindow) {
    let path = resolve_app_data_dir(app).join(THEME_PREF_FILE);
    let saved = fs::read_to_string(path)
        .ok()
        .map(|s| parse_saved_theme_source(&s))
        .unwrap_or("dark");
    let _ = apply_window_theme(window, saved);
}

#[tauri::command]
pub fn set_theme_source(
    app: AppHandle,
    window: WebviewWindow,
    source: String,
) -> Result<(), String> {
    let normalized = normalize_theme_source(&source);
    apply_window_theme(&window, normalized)?;
    let app_data_dir = resolve_app_data_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let path = app_data_dir.join(THEME_PREF_FILE);
        if fs::read_to_string(&path).ok().as_deref().map(str::trim) == Some(normalized) {
            return;
        }
        if fs::create_dir_all(&app_data_dir).is_ok() {
            let _ = write_file_atomic_fast(&path, normalized.as_bytes());
        }
    });
    Ok(())
}

#[tauri::command]
pub fn set_title(window: WebviewWindow, title: String) -> Result<(), String> {
    window
        .set_title(&title)
        .map_err(|e| format!("Failed to set window title: {}", e))
}

#[tauri::command]
pub fn set_zoom(window: WebviewWindow, factor: f64) -> Result<(), String> {
    let clamped = factor.clamp(0.5, 2.5);
    window
        .set_zoom(clamped)
        .map_err(|e| format!("Failed to set zoom factor: {}", e))
}

/* -------------------------------------------------------------------------- */
/* Google font discovery                                                      */
/* -------------------------------------------------------------------------- */

fn normalize_font_family(raw_name: &str) -> String {
    let trimmed = match raw_name.rfind('(') {
        Some(idx) if raw_name.trim_end().ends_with(')') => raw_name[..idx].trim(),
        _ => raw_name.trim(),
    };
    let style_suffixes = [
        "regular",
        "bold",
        "italic",
        "oblique",
        "variable",
        "light",
        "extralight",
        "ultralight",
        "thin",
        "medium",
        "semibold",
        "demibold",
        "extrabold",
        "ultrabold",
        "black",
        "heavy",
        "book",
        "roman",
        "condensed",
        "expanded",
        "vf",
    ];
    let mut name = trimmed.to_owned();
    loop {
        let lower = name.to_lowercase();
        let mut stripped = false;
        for suffix in style_suffixes {
            for sep in [" ", "_", "-"] {
                let pat = format!("{}{}", sep, suffix);
                if lower.ends_with(&pat) {
                    let new_len = name.len() - pat.len();
                    name = name[..new_len].trim().to_owned();
                    stripped = true;
                    break;
                }
            }
            if stripped {
                break;
            }
        }
        if !stripped {
            break;
        }
    }
    name
}

#[cfg(windows)]
fn is_font_file_present(value_data: &str) -> bool {
    let trimmed = value_data.trim().trim_matches('"');
    if trimmed.is_empty() {
        return false;
    }
    let p = Path::new(trimmed);
    if p.is_absolute() {
        return p.exists();
    }
    let windir = std::env::var("WINDIR").unwrap_or_else(|_| r"C:\Windows".to_owned());
    PathBuf::from(windir).join("Fonts").join(trimmed).exists()
}

#[allow(dead_code)]
fn scan_font_dir(
    dir: &Path,
    depth: usize,
    known_lower: &HashSet<String>,
    known_compact: &HashMap<String, &str>,
    found: &mut HashMap<String, String>,
) {
    if depth > 2 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            scan_font_dir(&p, depth + 1, known_lower, known_compact, found);
        } else if let Some(ext) = p.extension().and_then(|s| s.to_str()) {
            let ext_l = ext.to_lowercase();
            if matches!(ext_l.as_str(), "ttf" | "otf" | "ttc" | "woff2") {
                if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                    let normalized = normalize_font_family(stem);
                    let lower = normalized.to_lowercase();
                    let compact: String = lower
                        .chars()
                        .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
                        .collect();
                    if let Some(&canonical) = known_compact.get(&compact) {
                        found
                            .entry(canonical.to_lowercase())
                            .or_insert_with(|| canonical.to_owned());
                    } else if lower.starts_with("google ") || known_lower.contains(&lower) {
                        found.entry(lower).or_insert(normalized);
                    }
                }
            }
        }
    }
}

#[cfg(windows)]
fn scan_google_fonts_windows(known_lower: &HashSet<String>) -> HashMap<String, String> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ};
    use winreg::types::FromRegValue;
    use winreg::RegKey;

    let mut found: HashMap<String, String> = HashMap::new();
    let hives = [
        RegKey::predef(HKEY_LOCAL_MACHINE),
        RegKey::predef(HKEY_CURRENT_USER),
    ];

    for hive in hives {
        let Ok(key) = hive.open_subkey_with_flags(
            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
            KEY_READ,
        ) else {
            continue;
        };
        for item in key.enum_values() {
            let Ok((raw_name, value)) = item else {
                continue;
            };
            let value_data = match String::from_reg_value(&value) {
                Ok(s) => s,
                Err(_) => continue,
            };
            for part in raw_name.split('&') {
                let family = normalize_font_family(part);
                if family.is_empty() {
                    continue;
                }
                let lower = family.to_lowercase();
                // Match the family name *first*; only stat the font file for
                // the handful of candidates instead of every installed font.
                if !(lower.starts_with("google ") || known_lower.contains(&lower)) {
                    continue;
                }
                if !is_font_file_present(&value_data) {
                    continue;
                }
                found.entry(lower).or_insert(family);
            }
        }
    }
    found
}

fn scan_installed_google_fonts() -> Vec<String> {
    let known_lower: HashSet<String> = KNOWN_GOOGLE_EDITOR_FONT_NAMES
        .iter()
        .map(|s| s.to_lowercase())
        .collect();
    #[cfg(not(windows))]
    let known_compact: HashMap<String, &str> = KNOWN_GOOGLE_EDITOR_FONT_NAMES
        .iter()
        .map(|&s| {
            let c: String = s
                .to_lowercase()
                .chars()
                .filter(|ch| !ch.is_whitespace() && *ch != '_' && *ch != '-')
                .collect();
            (c, s)
        })
        .collect();

    #[cfg(windows)]
    let found: HashMap<String, String> = scan_google_fonts_windows(&known_lower);
    #[cfg(not(windows))]
    let mut found: HashMap<String, String> = HashMap::new();

    #[cfg(target_os = "macos")]
    {
        let mut dirs_to_scan = vec![
            PathBuf::from("/Library/Fonts"),
            PathBuf::from("/System/Library/Fonts"),
        ];
        if let Some(home) = dirs::home_dir() {
            dirs_to_scan.insert(0, home.join("Library").join("Fonts"));
        }
        for d in dirs_to_scan {
            scan_font_dir(&d, 0, &known_lower, &known_compact, &mut found);
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut dirs_to_scan = vec![
            PathBuf::from("/usr/local/share/fonts"),
            PathBuf::from("/usr/share/fonts"),
        ];
        if let Some(home) = dirs::home_dir() {
            dirs_to_scan.insert(0, home.join(".fonts"));
            dirs_to_scan.insert(0, home.join(".local").join("share").join("fonts"));
        }
        for d in dirs_to_scan {
            scan_font_dir(&d, 0, &known_lower, &known_compact, &mut found);
        }
    }

    let mut result: Vec<String> = found.into_values().collect();
    result.sort_by_key(|a| a.to_lowercase());
    result
}

#[tauri::command]
pub async fn get_installed_google_fonts(
    state: State<'_, AppFileState>,
) -> Result<Vec<String>, String> {
    let cache = state.google_fonts_cache();
    if let Some(list) = cache.lock().ok().and_then(|guard| guard.clone()) {
        return Ok(list);
    }
    let result = tauri::async_runtime::spawn_blocking(scan_installed_google_fonts)
        .await
        .unwrap_or_default();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some(result.clone());
    }
    Ok(result)
}

#[cfg(windows)]
fn read_text_scale_factor_windows() -> f64 {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
    use winreg::RegKey;

    if let Ok(key) = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(r"Software\Microsoft\Accessibility", KEY_READ)
    {
        if let Ok(percent) = key.get_value::<u32, _>("TextScaleFactor") {
            if percent > 100 && percent <= 225 {
                return (percent as f64) / 100.0;
            }
        }
    }
    1.0
}

#[tauri::command]
pub async fn get_text_scale_factor() -> f64 {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(windows)]
        {
            read_text_scale_factor_windows()
        }
        #[cfg(not(windows))]
        {
            1.0
        }
    })
    .await
    .unwrap_or(1.0)
}

#[cfg(test)]
mod tests {
    use super::{normalize_theme_source, parse_saved_theme_source};

    #[test]
    fn normalizes_theme_source_values() {
        assert_eq!(normalize_theme_source("light"), "light");
        assert_eq!(normalize_theme_source("dark"), "dark");
        assert_eq!(normalize_theme_source("system"), "system");
        assert_eq!(normalize_theme_source("unknown"), "system");
    }

    #[test]
    fn parses_saved_theme_source_with_dark_default() {
        assert_eq!(parse_saved_theme_source("light\n"), "light");
        assert_eq!(parse_saved_theme_source(" dark "), "dark");
        assert_eq!(parse_saved_theme_source("system"), "system");
        assert_eq!(parse_saved_theme_source(""), "dark");
        assert_eq!(parse_saved_theme_source("invalid"), "dark");
    }
}
