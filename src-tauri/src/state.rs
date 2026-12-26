//! Shared application state and the helpers every module uses to change it.

use notch_core::hover::{HoverMachine, Mode, Timing, Transition};
use notch_core::files::FileShelf;
use notch_core::settings::{write_atomic, Settings, FILES_FILE, HISTORY_FILE, PINS_FILE};
use notch_core::shelf::Shelf;
use notch_core::text_history::{TextEntry, TextHistory};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

use crate::win;

/// Logical size of the transparent overlay window (the stage).
pub const STAGE_W: f64 = 540.0;
pub const STAGE_H: f64 = 280.0;
/// Logical size of the collapsed capsule (also its hitbox).
pub const COMPACT_W: f64 = 180.0;
pub const COMPACT_H: f64 = 32.0;
/// Logical hitbox of the thin strip (the visible strip is a bit narrower).
pub const STRIP_W: f64 = 180.0;
pub const STRIP_H: f64 = 6.0;
/// Default logical size of the open island until the UI reports its own.
pub const EXPANDED_W: f64 = 520.0;
pub const EXPANDED_H: f64 = 260.0;

pub type Shared = Arc<App>;

pub struct App {
    pub data_dir: PathBuf,
    pub settings: Mutex<Settings>,
    /// The last effective registration result, not a saved preference.
    pub hotkey_issue: Mutex<Option<String>>,
    pub texts: Mutex<TextHistory>,
    history_write: Mutex<()>,
    pub shelf: Mutex<Shelf>,
    /// Files dropped on the notch (paths only).
    pub files: Mutex<FileShelf>,
    file_write: Mutex<()>,
    // None = idle, Some(false) = scanning, Some(true) = one more scan queued.
    file_scan: Mutex<Option<bool>>,
    /// The frozen screen the capture window is showing, until it closes.
    pub capture: Mutex<Option<win::Screen>>,
    /// The program and window PrintScreen was pressed over, for «В проект…».
    pub capture_source: Mutex<notch_core::papka::Source>,
    pub hover: Mutex<HoverMachine>,
    pub expanded_size: Mutex<(f64, f64)>,
    /// Raw HWND of the overlay (0 until the window exists / off Windows).
    pub hwnd: AtomicIsize,
    /// Clipboard updates before this moment (ms) were made by us; skip them.
    pub ignore_clipboard_until: AtomicU64,
    /// Window that had the foreground before the translator took focus.
    pub prev_foreground: AtomicIsize,
    pub input_mode: AtomicBool,
    pub hidden_for_fullscreen: AtomicBool,
    /// Last moment (ms) a copy chord (Ctrl+C/X/Insert) was seen held.
    pub last_copy_keys: AtomicU64,
    /// Last moment (ms) the right mouse button was seen held (context menu).
    pub last_right_click: AtomicU64,
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Locks a mutex, recovering the data if a panicking thread poisoned it.
pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Serialize, Clone)]
pub struct IslandEvent {
    pub mode: Mode,
    /// Tab to show when opening (`shelf`, `files`, `clipboard`, `translate`).
    pub tab: Option<&'static str>,
    /// Put the caret into the tab's text field (hotkeys): the translator's
    /// source, the clipboard search.
    pub focus: bool,
}

impl App {
    pub fn new(data_dir: PathBuf, settings: Settings, texts: TextHistory, shelf: Shelf, files: FileShelf) -> Self {
        Self {
            data_dir,
            files: Mutex::new(files),
            file_write: Mutex::new(()),
            file_scan: Mutex::new(None),
            capture: Mutex::new(None),
            capture_source: Mutex::new(Default::default()),
            settings: Mutex::new(settings),
            hotkey_issue: Mutex::new(None),
            texts: Mutex::new(texts),
            history_write: Mutex::new(()),
            shelf: Mutex::new(shelf),
            hover: Mutex::new(HoverMachine::new(Timing::default())),
            expanded_size: Mutex::new((EXPANDED_W, EXPANDED_H)),
            hwnd: AtomicIsize::new(0),
            ignore_clipboard_until: AtomicU64::new(0),
            prev_foreground: AtomicIsize::new(0),
            input_mode: AtomicBool::new(false),
            hidden_for_fullscreen: AtomicBool::new(false),
            last_copy_keys: AtomicU64::new(0),
            last_right_click: AtomicU64::new(0),
        }
    }

    pub fn hwnd(&self) -> isize {
        self.hwnd.load(Ordering::Relaxed)
    }

    pub fn history_path(&self) -> PathBuf {
        self.data_dir.join(HISTORY_FILE)
    }

    /// Saves pinned entries (always) and the whole text history (only if the
    /// user asked for it; otherwise no history file is left behind).
    pub fn persist_texts(&self) {
        let _ = self.try_persist_texts();
    }

    pub fn try_persist_texts(&self) -> Result<(), &'static str> {
        // Serialize before taking the snapshot. An older clipboard event
        // must not put the history file back after the user opted out.
        let _writing = lock(&self.history_write);
        let persist_all = lock(&self.settings).persist_text_history;
        let (pinned, all): (Vec<TextEntry>, Vec<TextEntry>) = {
            let texts = lock(&self.texts);
            (texts.pinned().cloned().collect(), if persist_all { texts.entries().to_vec() } else { Vec::new() })
        };
        let remove = |path: &PathBuf| match std::fs::remove_file(path) {
            Ok(()) => true,
            Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        };
        let pins = self.data_dir.join(PINS_FILE);
        let pins_saved = if pinned.is_empty() {
            remove(&pins)
        } else {
            serde_json::to_vec_pretty(&pinned).is_ok_and(|json| write_atomic(&pins, &json).is_ok())
        };
        // A problem saving pins must not prevent deleting an opted-out history.
        let path = self.history_path();
        if persist_all {
            if !serde_json::to_vec(&all).is_ok_and(|json| write_atomic(&path, &json).is_ok()) {
                return Err("Не удалось записать историю.");
            }
        } else if !remove(&path) {
            return Err("Не удалось удалить файл истории.");
        }
        if !pins_saved {
            return Err("Не удалось обновить закреплённые записи на диске.");
        }
        Ok(())
    }

    pub fn files_path(&self) -> PathBuf {
        self.data_dir.join(FILES_FILE)
    }

    /// Picture shown under the cursor while files are dragged out.
    pub fn file_icon_path(&self) -> PathBuf {
        self.data_dir.join("cache").join("file-icon.png")
    }

    /// Marks the next clipboard change as our own so it is not recorded again.
    pub fn mute_clipboard(&self, ms: u64) {
        self.ignore_clipboard_until.store(now_ms() + ms, Ordering::Relaxed);
    }
}

pub fn emit_texts(app: &AppHandle) {
    let shared = app.state::<Shared>();
    let entries = lock(&shared.texts).entries().to_vec();
    let _ = app.emit("texts", entries);
}

pub fn emit_shelf(app: &AppHandle) {
    let shared = app.state::<Shared>();
    let (items, error) = {
        let shelf = lock(&shared.shelf);
        (shelf.items().to_vec(), shelf.group_error().map(str::to_owned))
    };
    let _ = app.emit("shelf", items);
    if let Some(error) = error {
        let _ = app.emit("storage-warning", format!("Группы снимков не сохранены. После перезапуска состав групп может измениться. {error}"));
    }
}

/// Serialize publication and local writes, but never probe a user path under a lock.
pub fn emit_files(app: &AppHandle) {
    let shared = app.state::<Shared>();
    let _write = lock(&shared.file_write);
    let snapshot = lock(&shared.files).clone();
    let _ = app.emit("files", snapshot.entries());
    if let Err(error) = snapshot.save(&shared.files_path()) {
        let _ = app.emit("storage-warning", format!("Полка файлов не сохранена. После перезапуска список может измениться. {error}"));
    }
}

pub fn refresh_files(app: &AppHandle) {
    let shared = app.state::<Shared>().inner().clone();
    {
        let mut scan = lock(&shared.file_scan);
        if scan.is_some() {
            *scan = Some(true);
            return;
        }
        *scan = Some(false);
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || loop {
        let mut checked = lock(&shared.files).clone();
        checked.refresh();
        let changed = lock(&shared.files).merge_metadata(&checked);
        if changed {
            emit_files(&app);
        }
        let mut scan = lock(&shared.file_scan);
        if *scan != Some(true) {
            *scan = None;
            break;
        }
        *scan = Some(false);
    });
}

/// Tells the UI about a mode change decided by the hover machine.
pub fn announce(app: &AppHandle, transition: Transition) {
    let shared = app.state::<Shared>();
    if transition == Transition::Collapse && shared.input_mode.load(Ordering::Relaxed) {
        end_input(app, true);
    }
    let mode = lock(&shared.hover).mode();
    let _ = app.emit("island", IslandEvent { mode, tab: None, focus: false });
}

/// Opens the island from code (hotkey, tray, double copy). With `focus` the
/// translator field gets the keyboard right away.
pub fn open_island(app: &AppHandle, tab: Option<&'static str>, sticky_ms: u64, focus: bool) {
    let shared = app.state::<Shared>();
    if shared.hidden_for_fullscreen.swap(false, Ordering::Relaxed) {
        win::show_no_activate(shared.hwnd(), true);
    }
    // Announce even if it was already open: the UI may need to switch tabs.
    let _ = lock(&shared.hover).open(now_ms(), sticky_ms);
    if focus {
        begin_input(app);
    }
    let _ = app.emit("island", IslandEvent { mode: Mode::Open, tab, focus });
}

pub fn close_island(app: &AppHandle) {
    let shared = app.state::<Shared>();
    let t = lock(&shared.hover).close(now_ms());
    if let Some(t) = t {
        announce(app, t);
    } else if shared.input_mode.load(Ordering::Relaxed) {
        end_input(app, true);
    }
}

/// New clip or screenshot: wake the strip up so the counter flash is visible.
pub fn poke(app: &AppHandle) {
    let shared = app.state::<Shared>();
    lock(&shared.hover).poke(now_ms());
}

/// Lets the translator's text field take keyboard focus: the overlay becomes
/// activatable for a moment and is pushed to the foreground.
pub fn begin_input(app: &AppHandle) {
    let shared = app.state::<Shared>();
    let Some(window) = app.get_webview_window("main") else { return };
    if !shared.input_mode.swap(true, Ordering::Relaxed) {
        let fg = win::foreground_window();
        if fg != shared.hwnd() {
            shared.prev_foreground.store(fg, Ordering::Relaxed);
        }
    }
    lock(&shared.hover).set_input_lock(true);
    let _ = window.set_focusable(true);
    win::force_foreground(shared.hwnd());
    let _ = window.set_focus();
}

/// Returns to the no-activate mode. With `restore` the window that was active
/// before gets the focus back.
pub fn end_input(app: &AppHandle, restore: bool) {
    let shared = app.state::<Shared>();
    if !shared.input_mode.swap(false, Ordering::Relaxed) {
        return;
    }
    lock(&shared.hover).set_input_lock(false);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_focusable(false);
    }
    let prev = shared.prev_foreground.swap(0, Ordering::Relaxed);
    if restore && prev != 0 {
        win::force_foreground(prev);
    }
    let _ = app.emit("input-mode", false);
}

/// Resolve the destination before writing to the clipboard or the history.
pub fn paste_target(shared: &Shared) -> Result<isize, String> {
    let prev = shared.prev_foreground.load(Ordering::Relaxed);
    notch_core::clipboard::paste_destination(shared.hwnd(), prev, win::foreground_window())
        .ok_or_else(|| "Нет активного окна для вставки".into())
}

/// Close the island and paste only if the original destination and the
/// clipboard are still current. Never redirect a delayed paste to a new app.
pub fn paste_into_active(app: &AppHandle, target: isize, sequence: u32) -> Result<(), String> {
    let shared = app.state::<Shared>().inner().clone();
    if sequence == 0 || sequence != win::clipboard_sequence() || paste_target(&shared)? != target {
        return Err("Окно или содержимое буфера изменилось. Вставка отменена.".into());
    }
    let restoring = shared.input_mode.load(Ordering::Relaxed);
    // Leaving input mode hands the foreground back to the previous window.
    end_input(app, true);
    if lock(&shared.hover).close(now_ms()).is_some() {
        let mode = lock(&shared.hover).mode();
        let _ = app.emit("island", IslandEvent { mode, tab: None, focus: false });
    }
    std::thread::spawn(move || {
        // Let the clipboard settle and the target window take the focus back.
        std::thread::sleep(std::time::Duration::from_millis(90));
        if shared.input_mode.load(Ordering::Relaxed) || win::clipboard_sequence() != sequence {
            return;
        }
        if restoring && win::foreground_window() == shared.hwnd() {
            win::force_foreground(target);
            std::thread::sleep(std::time::Duration::from_millis(60));
        }
        if !shared.input_mode.load(Ordering::Relaxed)
            && notch_core::clipboard::paste_is_current(
                target,
                win::foreground_window(),
                sequence,
                win::clipboard_sequence(),
            )
        {
            win::send_paste();
        }
    });
    Ok(())
}
