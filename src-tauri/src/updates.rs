//! Updates, the same way Papka does them: GitHub Releases when the app can
//! reach the internet; otherwise the browser downloads `notch.exe` and the
//! app finds it in the Downloads folder. Installing swaps the EXE file;
//! the previous one stays as `notch.old.exe` for rollback.

use notch_core::update::{self, Update};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

use crate::state::{lock, now_ms, Shared};
use crate::{net, win};

/// Version without a stamp (local builds): never checks by itself.
const DEV_VERSION: &str = "0.1.0";
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const WATCH_MS: u64 = 20 * 60 * 1000;

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Status {
    Idle,
    Checking,
    UpToDate { checked_at: u64 },
    /// `from_file`: found in Downloads (no download needed).
    Available { update: Update, from_file: bool },
    Downloading { done: u64, total: Option<u64> },
    /// Installed; takes effect after a restart.
    Ready { version: String },
    /// GitHub not reachable (firewall lets only the browser out).
    Offline { error: String },
    /// The browser is downloading; Downloads is being watched.
    Watching { until: u64 },
    Failed { error: String },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    version: String,
    status: Status,
    has_previous: bool,
    browser_url: String,
}

// One operation owns status and the executable swap at a time. Never hold
// a blocking mutex across a network await, or wait on the UI thread.
static BUSY: AtomicBool = AtomicBool::new(false);
static WATCHER: OnceLock<std::thread::Thread> = OnceLock::new();
struct Operation;

impl Operation {
    fn begin() -> Result<Self, String> {
        BUSY.compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .map(|_| Self)
            .map_err(|_| "Уже выполняется операция обновления. Повторите позже.".into())
    }
}

impl Drop for Operation {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::Release);
    }
}

#[cfg(test)]
#[test]
fn update_operations_are_exclusive_and_release_on_error() {
    let attempt = || -> Result<(), String> {
        let _guard = Operation::begin()?;
        assert!(Operation::begin().is_err());
        Err("interrupted".into())
    };
    assert!(attempt().is_err());
    assert!(Operation::begin().is_ok());
}

static STATUS: OnceLock<Mutex<Status>> = OnceLock::new();

fn status() -> &'static Mutex<Status> {
    STATUS.get_or_init(|| Mutex::new(Status::Idle))
}

fn set(app: &AppHandle, s: Status) {
    *lock(status()) = s.clone();
    let _ = app.emit("update", s);
}

pub fn current_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

fn exe() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|e| e.to_string())
}

fn info(app: &AppHandle) -> Info {
    Info {
        version: current_version(app),
        status: lock(status()).clone(),
        has_previous: exe().map(|p| update::previous_path(&p).exists()).unwrap_or(false),
        browser_url: update::browser_url(),
    }
}

/// SHA-256 of a downloaded EXE. The file is some 55 MB and the scan repeats
/// (every 5 s while the browser downloads, then hourly), so the hash of an
/// unchanged file is remembered.
fn file_sha256(path: &Path) -> Option<String> {
    type Seen = (PathBuf, u64, Option<std::time::SystemTime>, String);
    static LAST: Mutex<Option<Seen>> = Mutex::new(None);
    let meta = std::fs::metadata(path).ok()?;
    let (len, modified) = (meta.len(), meta.modified().ok());
    if let Some((p, l, m, hash)) = &*lock(&LAST) {
        if p == path && *l == len && *m == modified && modified.is_some() {
            return Some(hash.clone());
        }
    }
    let hash = update::sha256_hex(&std::fs::read(path).ok()?);
    *lock(&LAST) = Some((path.to_path_buf(), len, modified, hash.clone()));
    Some(hash)
}

/// A newer Notch EXE in Downloads, if any. Only files named like our
/// download whose properties say "Notch" count: another program that merely
/// has a similar name must never be offered as an update.
fn scan_downloads(app: &AppHandle) -> Option<Update> {
    let folder = win::downloads_dir()?;
    let current = current_version(app);
    let own = exe().ok();
    let product = app.package_info().name.clone();
    let version_of = |p: &Path| if Some(p) == own.as_deref() { None } else { win::exe_version(p, &product) };
    let (path, version) = update::find_downloaded(&folder, &current, &version_of)?;
    Some(Update {
        version,
        notes: Vec::new(),
        sha256: file_sha256(&path)?,
        source: path.to_string_lossy().into_owned(),
        page: folder.to_string_lossy().into_owned(),
    })
}

async fn check_online(app: &AppHandle) -> Result<Option<Update>, String> {
    let list = net::get_bytes(&update::releases_url(), None).await?;
    let Some(candidate) = update::pick_release(&list).map_err(|e| e.to_string())? else { return Ok(None) };
    if update::compare_versions(&candidate.version, &current_version(app)) != std::cmp::Ordering::Greater {
        return Ok(None);
    }
    let manifest = net::get_bytes(&candidate.manifest_url.clone(), None).await?;
    // Fetched only when this build checks signatures (a key is compiled in).
    let signature = match (&candidate.signature_url, update::PUBLIC_KEY.is_empty()) {
        (Some(url), false) => Some(net::get_bytes(&url.clone(), None).await?),
        _ => None,
    };
    update::make_update(&current_version(app), candidate, &manifest, signature.as_deref(), update::PUBLIC_KEY)
        .map_err(|e| e.to_string())
}

// Prefer the newest version. Reuse a matching download only if its
// contents agree with the release manifest.
fn choose_update(local: Option<Update>, online: Option<Update>) -> Option<Status> {
    match (local, online) {
        (Some(file), Some(release)) => {
            let order = update::compare_versions(&file.version, &release.version);
            if order.is_gt() || (order.is_eq() && file.sha256.eq_ignore_ascii_case(&release.sha256)) {
                Some(Status::Available { update: file, from_file: true })
            } else {
                Some(Status::Available { update: release, from_file: false })
            }
        }
        (Some(update), None) => Some(Status::Available { update, from_file: true }),
        (None, Some(update)) => Some(Status::Available { update, from_file: false }),
        (None, None) => None,
    }
}

#[test]
fn local_download_does_not_mask_newer_or_mismatched_release() {
    let candidate = |v: &str, hash: &str| Some(Update {
        version: v.into(), sha256: hash.into(), notes: vec![], page: String::new(), source: String::new(),
    });
    let local = |v, hash| matches!(choose_update(candidate(v, hash), candidate("2", "ab")),
        Some(Status::Available { from_file: true, .. }));
    assert!(!local("1", "ab"));
    assert!(!local("2", "cd"));
    assert!(local("2", "AB"));
    assert!(local("3", "cd"));
}

async fn check(app: &AppHandle, manual: bool) -> Result<(), String> {
    let _operation = Operation::begin()?;
    let previous = lock(status()).clone();
    if matches!(previous, Status::Ready { .. } | Status::Downloading { .. })
        || (!manual && matches!(previous, Status::Watching { .. }))
    {
        return Ok(());
    }
    set(app, Status::Checking);
    let local = scan_downloads(app);
    let result = check_online(app).await;
    {
        let shared = app.state::<Shared>();
        let mut settings = lock(&shared.settings);
        settings.last_update_check = now_ms();
        let _ = settings.save(&shared.data_dir.join(notch_core::settings::SETTINGS_FILE));
    }
    let next = match result {
        Ok(online) => choose_update(local, online).unwrap_or_else(|| Status::UpToDate { checked_at: now_ms() }),
        Err(error) => {
            let cached = match previous {
                Status::Available { update, from_file: false } if !manual => Some(update),
                _ => None,
            };
            choose_update(local, cached).unwrap_or_else(|| if manual { Status::Offline { error } } else { Status::Idle })
        }
    };
    set(app, next);
    Ok(())
}

async fn install(app: &AppHandle) -> Result<(), String> {
    let _operation = Operation::begin()?;
    let Status::Available { update: found, from_file } = lock(status()).clone() else {
        return Err("нечего устанавливать".into());
    };
    set(app, Status::Downloading { done: 0, total: None });
    let failed = |error: String| {
        set(app, Status::Failed { error: error.clone() });
        error
    };
    // A hash read from Downloads proves only that the file did not
    // change. Signed builds also need a verified release for that hash.
    if from_file && !update::PUBLIC_KEY.is_empty() {
        let release = check_online(app).await.map_err(failed)?;
        if !release.is_some_and(|r| r.sha256.eq_ignore_ascii_case(&found.sha256)) {
            return Err(failed("Файл не соответствует подписанному выпуску.".into()));
        }
    }
    let bytes = if !from_file {
        let progress_app = app.clone();
        let mut last = 0u64;
        let progress = move |done: u64, total: Option<u64>| {
            // About ten updates per download is plenty.
            if done.saturating_sub(last) > 4 << 20 || Some(done) == total {
                last = done;
                set(&progress_app, Status::Downloading { done, total });
            }
        };
        match net::get_bytes(&found.source, Some(Box::new(progress))).await {
            Ok(b) => b,
            Err(error) => {
                set(app, Status::Offline { error });
                return Err("не удалось скачать".into());
            }
        }
    } else {
        std::fs::read(&found.source).map_err(|e| failed(format!("Не удалось прочитать скачанный файл: {e}")))?
    };
    let target = exe().map_err(failed)?;
    match update::install(&target, &bytes, &found.sha256) {
        Ok(()) => {
            set(app, Status::Ready { version: found.version });
            Ok(())
        }
        Err(e) => {
            let error = if e.kind() == std::io::ErrorKind::PermissionDenied {
                "нет прав на запись в папку программы — перенесите notch.exe в свою папку".to_string()
            } else {
                e.to_string()
            };
            Err(failed(error))
        }
    }
}

/// Opens the download in the browser and watches Downloads for it.
fn via_browser(app: &AppHandle) -> Result<(), String> {
    let operation = Operation::begin()?;
    if matches!(*lock(status()), Status::Ready { .. } | Status::Watching { .. }) {
        return Ok(());
    }
    if !win::shell_open(&update::browser_url()) {
        return Err("Не удалось открыть страницу скачивания в браузере.".into());
    }
    set(app, Status::Watching { until: now_ms() + WATCH_MS });
    drop(operation);
    if let Some(thread) = WATCHER.get() {
        thread.unpark();
    }
    Ok(())
}

/// Starts the (new) EXE and quits; the new one waits for this one to go.
pub fn restart(app: &AppHandle) -> Result<(), String> {
    let path = exe()?;
    std::process::Command::new(&path).arg(AFTER_UPDATE).spawn().map_err(|e| e.to_string())?;
    app.exit(0);
    Ok(())
}

fn rollback(app: &AppHandle) -> Result<(), String> {
    let _operation = Operation::begin()?;
    if matches!(*lock(status()), Status::Ready { .. } | Status::Watching { .. }) {
        return Err("Сначала завершите текущее обновление.".into());
    }
    update::rollback(&exe()?).map_err(|e| e.to_string())?;
    restart(app)
}

pub const AFTER_UPDATE: &str = "--after-update";

/// Background schedule: Downloads hourly (every 5 s while the browser
/// downloads), GitHub once a day.
pub fn spawn(app: AppHandle) {
    std::thread::Builder::new()
        .name("updates".into())
        .spawn(move || {
            let _ = WATCHER.set(std::thread::current());
            if !matches!(*lock(status()), Status::Watching { .. }) {
                std::thread::park_timeout(Duration::from_secs(90));
            }
            let mut last_scan = 0u64;
            loop {
                let now = now_ms();
                let (auto, last_check) = {
                    let shared = app.state::<Shared>();
                    let s = lock(&shared.settings);
                    (s.auto_update, s.last_update_check)
                };
                let daily = auto && current_version(&app) != DEV_VERSION && now.saturating_sub(last_check) > DAY_MS;
                let mut watching = false;
                if let Ok(_operation) = Operation::begin() {
                    let current = lock(status()).clone();
                    watching = matches!(current, Status::Watching { until } if until > now);
                    if matches!(current, Status::Watching { .. }) && !watching {
                        set(&app, Status::Idle);
                    }
                    let due = auto && now.saturating_sub(last_scan) > 60 * 60 * 1000;
                    if watching || (due && !daily && !matches!(current, Status::Ready { .. })) {
                        last_scan = now;
                        let cached = match &current {
                            Status::Available { update, from_file: false } => Some(update.clone()),
                            _ => None,
                        };
                        if let Some(next) = choose_update(scan_downloads(&app), cached) {
                            set(&app, next);
                        } else if matches!(current, Status::Available { from_file: true, .. }) {
                            set(&app, Status::Idle);
                        }
                    }
                }
                if daily && !watching && tauri::async_runtime::block_on(check(&app, false)).is_ok() {
                    last_scan = now;
                }
                std::thread::park_timeout(Duration::from_secs(if watching { 5 } else { 60 }));
            }
        })
        .expect("updates thread");
}

#[tauri::command]
pub fn update_info(app: AppHandle) -> Info {
    info(&app)
}

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<(), String> {
    check(&app, true).await
}

#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    install(&app).await
}

#[tauri::command]
pub fn update_browser(app: AppHandle) -> Result<(), String> {
    via_browser(&app)
}

#[tauri::command]
pub fn update_restart(app: AppHandle) -> Result<(), String> {
    let _operation = Operation::begin()?;
    if !matches!(*lock(status()), Status::Ready { .. }) {
        return Err("Обновление ещё не установлено.".into());
    }
    restart(&app)
}

#[tauri::command]
pub fn update_rollback(app: AppHandle) -> Result<(), String> {
    rollback(&app)
}
