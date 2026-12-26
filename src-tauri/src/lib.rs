//! Notch: a portable Dynamic Island-style overlay for Windows 10/11 with a
//! screenshot shelf, clipboard history and a quick RU/EN translator.

mod capture;
mod clip;
mod models;
mod net;
mod ocr;
mod overlay;
mod papka;
mod state;
mod updates;
mod wake;
mod win;

use notch_core::files::{FileEntry, FileShelf};
use notch_core::settings::{self, Settings, FILES_FILE, SETTINGS_FILE};
use notch_core::shelf::{ShelfItem, Shelf};
use notch_core::text_history::{TextEntry, TextHistory};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, DragDropEvent, Emitter, Manager, State, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use state::{lock, App, Shared};

const AUTOSTART_NAME: &str = "Notch";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    settings: Settings,
    hotkey_issue: Option<String>,
    texts: Vec<TextEntry>,
    shelf: Vec<ShelfItem>,
    files: Vec<FileEntry>,
    /// Picture for the cursor while files are dragged out.
    file_icon: String,
    data_dir: String,
    autostart: bool,
    mode: notch_core::hover::Mode,
}

fn exe_path() -> PathBuf {
    std::env::current_exe().unwrap_or_else(|_| PathBuf::from("notch.exe"))
}

fn autostart_command() -> String {
    format!("\"{}\"", exe_path().display())
}

fn autostart_enabled() -> bool {
    win::autostart_get(AUTOSTART_NAME).is_some_and(|v| v.eq_ignore_ascii_case(&autostart_command()))
}

#[tauri::command]
fn snapshot(state: State<'_, Shared>) -> Snapshot {
    Snapshot {
        settings: lock(&state.settings).clone(),
        hotkey_issue: lock(&state.hotkey_issue).clone(),
        texts: lock(&state.texts).entries().to_vec(),
        shelf: lock(&state.shelf).items().to_vec(),
        files: lock(&state.files).entries().to_vec(),
        file_icon: state.file_icon_path().display().to_string(),
        data_dir: state.data_dir.display().to_string(),
        autostart: autostart_enabled(),
        mode: lock(&state.hover).mode(),
    }
}

/// The UI reports the logical size of the open island so the hitbox matches it.
#[tauri::command]
fn set_island_size(width: f64, height: f64, state: State<'_, Shared>) {
    let clamp = |v: f64, max: f64| if v.is_finite() { v.clamp(40.0, max) } else { max };
    *lock(&state.expanded_size) = (clamp(width, state::STAGE_W), clamp(height, state::STAGE_H));
}

#[tauri::command]
fn close_island(app: AppHandle) {
    state::close_island(&app);
}

#[tauri::command]
fn open_island(app: AppHandle, tab: Option<String>) {
    let tab = match tab.as_deref() {
        Some("shelf") => Some("shelf"),
        Some("files") => Some("files"),
        Some("clipboard") => Some("clipboard"),
        Some("translate") => Some("translate"),
        Some("settings") => Some("settings"),
        _ => None,
    };
    state::open_island(&app, tab, 4_000, false);
}

/// One part of an embedded offline model, gzip-compressed, as raw bytes.
#[tauri::command]
async fn offline_model(pair: String, part: String) -> Result<tauri::ipc::Response, String> {
    models::get(&pair, &part)
        .map(|bytes| tauri::ipc::Response::new(bytes.to_vec()))
        .ok_or_else(|| format!("нет модели {pair}/{part}"))
}

/// Puts text on the clipboard and moves it to the top of the history.
fn put_text(text: &str, app: &AppHandle, state: &Shared) -> Result<u32, String> {
    clip::write_text(state, text)?;
    // Persistence may take time; remember the version before touching disk.
    let sequence = win::clipboard_sequence();
    lock(&state.texts).push(text, state::now_ms());
    state.persist_texts();
    state::emit_texts(app);
    Ok(sequence)
}

fn entry_text(id: u64, state: &Shared) -> Result<String, String> {
    lock(&state.texts).get(id).map(|e| e.text.clone()).ok_or_else(|| "запись не найдена".into())
}

/// Puts a history entry back on the clipboard; `close` folds the island.
#[tauri::command]
fn copy_entry(id: u64, close: bool, app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    put_text(&entry_text(id, &state)?, &app, &state)?;
    if close {
        state::close_island(&app);
    }
    Ok(())
}

/// Pastes a history entry straight into the field the user was typing in.
#[tauri::command]
fn paste_entry(id: u64, app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    paste_text(entry_text(id, &state)?, app, state)
}

/// Pastes arbitrary text (a translation) into the active field.
#[tauri::command]
fn paste_text(text: String, app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    let target = state::paste_target(&state)?;
    let sequence = put_text(&text, &app, &state)?;
    state::paste_into_active(&app, target, sequence)
}

/// Copies arbitrary text (a translation) and records it in the history.
#[tauri::command]
fn copy_text(text: String, app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    put_text(&text, &app, &state).map(|_| ())
}

fn sync_history_change(app: &AppHandle, state: &Shared) -> Result<(), String> {
    // The change is already visible in memory, even when storage is blocked.
    let result = state.try_persist_texts();
    state::emit_texts(app);
    result.map_err(|e| format!("{e} После перезапуска список может отличаться."))
}

#[tauri::command]
fn pin_entry(id: u64, pinned: bool, app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    lock(&state.texts).set_pinned(id, pinned);
    sync_history_change(&app, &state)
}

#[tauri::command]
fn remove_entry(id: u64, app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    lock(&state.texts).remove(id);
    sync_history_change(&app, &state)
}

#[tauri::command]
fn clear_entries(app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    lock(&state.texts).clear();
    sync_history_change(&app, &state)
}

#[tauri::command]
async fn shelf_copy(id: String, state: State<'_, Shared>) -> Result<(), String> {
    let (w, h, rgba) = lock(&state.shelf).load_rgba(&id)?;
    clip::write_image(&state, w, h, rgba)
}

/// Full-size PNG of a screenshot for the preview (raw bytes).
#[tauri::command]
async fn shelf_image(id: String, state: State<'_, Shared>) -> Result<tauri::ipc::Response, String> {
    let path = lock(&state.shelf).get(&id).map(|i| i.path.clone()).ok_or("скриншот не найден")?;
    std::fs::read(&path).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
}

/// The picture on the clipboard for pasting into the editor: 8 bytes of
/// width and height (u32 LE), then RGBA pixels.
#[tauri::command]
async fn clipboard_image() -> Result<tauri::ipc::Response, String> {
    let (width, height, rgba) = clip::read_image()?;
    let mut out = Vec::with_capacity(8 + rgba.len());
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&rgba);
    Ok(tauri::ipc::Response::new(out))
}

/// Recognises text on an image sent as raw PNG (the editor sends the
/// current crop of the screenshot, so only that area is read).
#[tauri::command]
async fn ocr_png(request: tauri::ipc::Request<'_>) -> Result<ocr::OcrText, String> {
    let tauri::ipc::InvokeBody::Raw(png) = request.body() else {
        return Err("нужна картинка PNG".into());
    };
    let (w, h, rgba) = notch_core::shelf::decode_png(png)?;
    run_ocr(w, h, rgba).await
}

/// WinRT calls block; run them on their own thread with their own apartment.
async fn run_ocr(w: u32, h: u32, rgba: Vec<u8>) -> Result<ocr::OcrText, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(ocr::recognize(w, h, rgba));
    });
    tauri::async_runtime::spawn_blocking(move || rx.recv().map_err(|_| "распознавание прервано".to_string())?)
        .await
        .map_err(|e| e.to_string())?
}

/// Opens (or re-targets) the annotation editor: a normal, focusable window
/// sized to most of the primary screen. Must be async: building a window in
/// a sync command (run on the main thread) deadlocks on Windows (tauri#4121).
#[tauri::command]
async fn open_editor(id: String, app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    if lock(&state.shelf).get(&id).is_none() {
        return Err("скриншот не найден".into());
    }
    state::close_island(&app);
    if let Some(editor) = app.get_webview_window("editor") {
        // It comes forward once the new picture is drawn (`editor_show`).
        let _ = editor.emit("editor-open", &id);
        return Ok(());
    }
    let (w, h) = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| {
            let s = m.scale_factor();
            (m.size().width as f64 / s * 0.8, m.size().height as f64 / s * 0.8)
        })
        .unwrap_or((1200.0, 800.0));
    let url = WebviewUrl::App(format!("index.html?editor={id}").into());
    let editor = WebviewWindowBuilder::new(&app, "editor", url)
        .title("Notch — редактор")
        .inner_size(w.max(720.0), h.max(480.0))
        .min_inner_size(640.0, 420.0)
        .center()
        .background_color(tauri::window::Color(0x11, 0x11, 0x13, 0xff))
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
    // Shown cloaked: the page loads and draws unseen, then `editor_show`
    // reveals it. Without that, an empty white page flashes first.
    let hwnd = capture::hwnd_of(&editor);
    win::cloak(hwnd, true);
    EDITOR_CLOAKED.store(hwnd, Ordering::SeqCst);
    let _ = editor.show();
    // Should the page never report (it failed to load), show it anyway —
    // only if this very window is still waiting: a timer of an editor
    // closed meanwhile, or of one already shown, does nothing.
    let late = editor.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(2_500));
        if uncloak_editor(&late) {
            bring_to_front(&late);
        }
    });
    Ok(())
}

/// The editor window (by HWND) that is still cloaked, waiting for its page.
static EDITOR_CLOAKED: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);

/// Takes the cloak off `editor` if it is the one waiting. Returns whether it was.
fn uncloak_editor(editor: &tauri::WebviewWindow) -> bool {
    let hwnd = capture::hwnd_of(editor);
    if hwnd == 0 || EDITOR_CLOAKED.compare_exchange(hwnd, 0, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return false;
    }
    win::cloak(hwnd, false);
    true
}

/// The editor has drawn its picture: on screen and in front.
#[tauri::command]
async fn editor_show(app: AppHandle) {
    if let Some(editor) = app.get_webview_window("editor") {
        uncloak_editor(&editor);
        bring_to_front(&editor);
    }
}

/// Opens a window in front of everything, then lets it be an ordinary
/// window that others can cover. Windows does not let a background program
/// (the notch never takes the focus) simply raise its window, so it goes
/// topmost for a moment; dropping "topmost" afterwards keeps it on top of
/// the ordinary windows.
fn bring_to_front(window: &tauri::WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.set_always_on_top(true);
    let _ = window.set_focus();
    win::force_foreground(capture::hwnd_of(window));
    let window = window.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(300));
        let _ = window.set_always_on_top(false);
    });
}

/// The editor's result arrives as raw PNG bytes. Header `x-notch-action`:
/// `save` puts it on the shelf (next to the original, in its group) and on
/// the clipboard; `copy` only puts it on the clipboard. When saving succeeds
/// but the clipboard is unavailable, either window can retry shelf_copy with
/// the returned ID without writing another PNG or replacing the shelf item.
#[tauri::command]
async fn editor_result(request: tauri::ipc::Request<'_>, app: AppHandle, state: State<'_, Shared>) -> Result<Option<String>, String> {
    let tauri::ipc::InvokeBody::Raw(png) = request.body() else {
        return Err("редактор прислал не картинку".into());
    };
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let (encoded, rgba) = notch_core::shelf::encode_png_rgba(png)?;
    let (w, h) = (encoded.width, encoded.height);
    let mut saved_id = None;
    if header("x-notch-action") == "save" {
        let source = header("x-notch-source");
        let mut shelf = lock(&state.shelf);
        let group = shelf.get(&source).and_then(|i| i.group.clone());
        let item = shelf.insert(encoded, state::now_ms())?;
        if let Some(group) = group {
            let _ = shelf.group(std::slice::from_ref(&item.id), &group, state::now_ms());
        }
        drop(shelf);
        state::emit_shelf(&app);
        // From the capture window: the notch takes the picture visibly (the
        // strip wakes, the counter flashes), as for a copied screenshot.
        saved_id = Some(item.id);
        if source.is_empty() {
            state::poke(&app);
            let _ = app.emit("captured", "shelf");
        }
    }
    match (clip::write_image(&state, w, h, rgba), saved_id) {
        (Ok(()), _) => Ok(None),
        (Err(_), Some(id)) => Ok(Some(id)),
        (Err(e), None) => Err(e),
    }
}

#[tauri::command]
fn shelf_remove(id: String, app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    let mut shelf = lock(&state.shelf);
    let removed = shelf.get(&id).is_none() || shelf.remove(&id);
    drop(shelf);
    state::emit_shelf(&app);
    if removed { Ok(()) } else { Err("Не удалось удалить снимок. Проверьте доступ к файлам и повторите.".into()) }
}

/// "Take the picture from the clipboard" on the shelf.
#[tauri::command]
async fn shelf_from_clipboard(app: AppHandle) -> Result<(), String> {
    clip::image_to_shelf(&app)
}

/// Clears the loose screenshots; groups stay unless `everything`.
#[tauri::command]
fn shelf_clear(everything: bool, app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    let failed = lock(&state.shelf).clear(everything);
    state::emit_shelf(&app);
    if failed == 0 { Ok(()) } else { Err(format!("Не все снимки удалены. Осталось удалить: {failed}.")) }
}

/// Drops screenshots or groups (`ids`) onto a screenshot or group (`target`).
#[tauri::command]
fn shelf_group(ids: Vec<String>, target: String, app: AppHandle, state: State<'_, Shared>) -> Result<String, String> {
    let gid = lock(&state.shelf).group(&ids, &target, state::now_ms())?;
    state::emit_shelf(&app);
    Ok(gid)
}

#[tauri::command]
fn shelf_ungroup(id: String, app: AppHandle, state: State<'_, Shared>) {
    lock(&state.shelf).ungroup(&id);
    state::emit_shelf(&app);
}

#[tauri::command]
fn shelf_remove_group(group: String, app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    let mut shelf = lock(&state.shelf);
    let requested = shelf.group_items(&group).len();
    let failed = requested - shelf.remove_group(&group);
    drop(shelf);
    state::emit_shelf(&app);
    if failed == 0 { Ok(()) } else { Err(format!("Часть группы не удалена. Осталось удалить: {failed}.")) }
}

#[tauri::command]
fn open_data_folder(state: State<'_, Shared>) -> Result<(), String> {
    open_in_explorer(&state.data_dir)
}

fn open_in_explorer(path: &std::path::Path) -> Result<(), String> {
    #[cfg(windows)]
    let program = "explorer";
    #[cfg(not(windows))]
    let program = "xdg-open";
    std::process::Command::new(program).arg(path).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// A screenshot drag-out started (true) or finished (false).
#[tauri::command]
fn set_dragging(dragging: bool, state: State<'_, Shared>) {
    lock(&state.hover).set_dragging(dragging);
}

#[tauri::command]
fn begin_input(app: AppHandle) {
    state::begin_input(&app);
}

#[tauri::command]
fn end_input(app: AppHandle) {
    state::end_input(&app, true);
}

#[tauri::command]
async fn translate(text: String, provider: notch_core::translate::Provider, state: State<'_, Shared>) -> Result<net::Translation, String> {
    let settings = lock(&state.settings).clone();
    if settings.provider != provider {
        return Err("Сервис перевода изменился. Повторите перевод.".into());
    }
    net::translate(&settings, &text).await
}

/// Translates whatever text is on the clipboard now.
#[tauri::command]
fn clipboard_text() -> Option<String> {
    clip::read_text()
}

/// What a global hotkey does.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum HotkeyAction {
    /// Translate the clipboard text.
    Translate,
    /// Open the clipboard history with the keyboard in its search field.
    History,
    /// Notch's own screenshot tool.
    Capture,
}

const CAPTURE_KEY: &str = "PrintScreen";

/// The hotkeys the settings ask for (switched-off ones left out).
fn hotkeys(settings: &Settings) -> Vec<(HotkeyAction, String)> {
    let mut list = vec![
        (HotkeyAction::Translate, settings.hotkey.clone()),
        (HotkeyAction::History, settings.history_hotkey.clone()),
    ];
    if settings.capture_printscreen {
        list.push((HotkeyAction::Capture, CAPTURE_KEY.to_string()));
    }
    list.retain(|(_, keys)| !keys.is_empty());
    list
}

/// Keep the result available for the first snapshot even if the page has
/// not subscribed yet. This never changes the user's configured shortcuts.
fn report_hotkeys(app: &AppHandle, state: &Shared, errors: &[String]) {
    let issue = (!errors.is_empty()).then(|| errors.join("; "));
    *lock(&state.hotkey_issue) = issue.clone();
    let _ = app.emit("hotkey-status", issue);
}

/// Register additions first. Keep unchanged shortcuts reserved even when
/// another application owns a requested binding or a settings write fails.
fn sync_shortcuts(
    settings: &Settings,
    previous: Option<&Settings>,
    restoring: bool,
    mut registered: impl FnMut(Shortcut) -> bool,
    mut register: impl FnMut(Shortcut) -> Result<(), String>,
    mut unregister: impl FnMut(Shortcut) -> Result<(), String>,
) -> Vec<String> {
    let mut errors = Vec::new();
    let mut wanted = Vec::new();
    for (_, keys) in hotkeys(settings) {
        let shortcut = match keys.parse::<Shortcut>() {
            Ok(s) => s,
            Err(e) => {
                errors.push(format!("не понимаю сочетание «{keys}»: {e}"));
                continue;
            }
        };
        if wanted.contains(&shortcut) {
            errors.push(format!("сочетание «{keys}» назначено дважды"));
            continue;
        }
        wanted.push(shortcut);
        if !registered(shortcut) {
            if let Err(e) = register(shortcut) {
                errors.push(format!("сочетание «{keys}» недоступно, возможно, уже занято: {e}"));
            }
        }
    }
    // The caller will reconcile any additions against the old settings
    // on failure. Do not give up the old bindings while a new one is busy.
    // During rollback, release provisional keys even if one old key is still occupied.
    if !restoring && !errors.is_empty() {
        return errors;
    }
    if let Some(old) = previous {
        for (_, keys) in hotkeys(old) {
            let Ok(shortcut) = keys.parse::<Shortcut>() else { continue };
            if !wanted.contains(&shortcut) && registered(shortcut) {
                if let Err(e) = unregister(shortcut) {
                    errors.push(format!("не удалось освободить «{keys}»: {e}"));
                }
            }
        }
    }
    errors
}

fn register_hotkeys(app: &AppHandle, settings: &Settings, previous: Option<&Settings>, restoring: bool) -> Vec<String> {
    let gs = app.global_shortcut();
    sync_shortcuts(
        settings, previous, restoring,
        |s| gs.is_registered(s),
        |s| gs.register(s).map_err(|e| e.to_string()),
        |s| gs.unregister(s).map_err(|e| e.to_string()),
    )
}

fn on_hotkey(app: &AppHandle, pressed: &Shortcut) {
    let settings = lock(&app.state::<Shared>().settings).clone();
    let action = hotkeys(&settings).into_iter().find(|(_, keys)| keys.parse::<Shortcut>().is_ok_and(|s| &s == pressed));
    match action.map(|(action, _)| action) {
        Some(HotkeyAction::Translate) => clip::request_translation(app, clip::read_text().unwrap_or_default(), true),
        Some(HotkeyAction::History) => state::open_island(app, Some("clipboard"), 8_000, true),
        Some(HotkeyAction::Capture) => capture::start(app),
        None => {}
    }
}

/// Files or folders were dropped on the island.
fn take_files(app: &AppHandle, paths: &[std::path::PathBuf]) {
    let shared = app.state::<Shared>();
    let paths: Vec<String> = paths.iter().map(|p| p.to_string_lossy().into_owned()).collect();
    if lock(&shared.files).add_cached(&paths, state::now_ms()) > 0 {
        state::emit_files(app);
        state::open_island(app, Some("files"), 4_000, false);
        state::refresh_files(app);
    }
}

fn file_path(id: u64, state: &Shared) -> Result<String, String> {
    lock(&state.files).get(id).map(|e| e.path.clone()).ok_or_else(|| "файл не найден на полке".into())
}

#[tauri::command]
fn files_remove(id: u64, app: AppHandle, state: State<'_, Shared>) {
    lock(&state.files).remove(id);
    state::emit_files(&app);
}

#[tauri::command]
fn files_clear(app: AppHandle, state: State<'_, Shared>) {
    lock(&state.files).clear();
    state::emit_files(&app);
}

/// Looks at the disk again (the tab was opened): sizes, missing files.
#[tauri::command]
fn files_refresh(app: AppHandle) {
    state::refresh_files(&app);
}

/// Opens the file in its program.
#[tauri::command]
async fn files_open(id: u64, app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    let path = file_path(id, &state)?;
    if !std::path::Path::new(&path).exists() {
        state::refresh_files(&app);
        return Err("Файл сейчас недоступен. Проверьте путь и подключение.".into());
    }
    if !win::shell_open(&path) {
        return Err("не удалось открыть файл".into());
    }
    state::close_island(&app);
    Ok(())
}

/// Shows the file in Explorer.
#[tauri::command]
async fn files_reveal(id: u64, app: AppHandle, state: State<'_, Shared>) -> Result<(), String> {
    let path = file_path(id, &state)?;
    if !win::reveal(&path) {
        return Err("не удалось открыть папку".into());
    }
    state::close_island(&app);
    Ok(())
}

/// Registration is provisional until the settings file is committed. The
/// hotkey dispatcher still uses the old settings on either kind of failure.
fn save_with_hotkeys(
    current: &Mutex<Settings>,
    mut new: Settings,
    path: &std::path::Path,
    mut register: impl FnMut(&Settings) -> Vec<String>,
) -> Result<Settings, String> {
    let old = lock(current).clone();
    let changed = hotkeys(&new) != hotkeys(&old);
    // Never hold the settings lock across a platform registration call.
    let errors = if changed { register(&new) } else { Vec::new() };
    let result = if errors.is_empty() {
        // updates::check owns this timestamp and writes the same JSON file.
        // Merge under its lock, not when the user first opened the form.
        let mut live = lock(current);
        new.last_update_check = live.last_update_check;
        new.save(path).map(|()| *live = new.clone())
    } else {
        Err(errors.join("; "))
    };
    if let Err(reason) = result {
        if changed {
            let restore = register(&old);
            if !restore.is_empty() {
                return Err(format!("{reason}. Не все прежние сочетания восстановлены: {}", restore.join("; ")));
            }
        }
        return Err(reason);
    }
    Ok(new)
}

#[cfg(test)]
#[test]
fn unchanged_bindings_survive_a_shortcut_swap() {
    let old = Settings::default();
    let swapped = Settings { hotkey: old.history_hotkey.clone(), history_hotkey: old.hotkey.clone(), ..old.clone() };
    let errors = sync_shortcuts(&swapped, Some(&old), false, |_| true, |_| panic!("unexpected registration"), |_| panic!("lost shortcut"));
    assert!(errors.is_empty());
}

#[cfg(test)]
#[test]
fn rejected_hotkey_does_not_release_existing_bindings() {
    let old = Settings::default();
    let requested = Settings { hotkey: "Ctrl+Alt+U".into(), ..old.clone() };
    let errors = sync_shortcuts(
        &requested, Some(&old), false,
        |s| s != "Ctrl+Alt+U".parse::<Shortcut>().unwrap(),
        |_| Err("occupied".into()), |_| panic!("existing binding released"),
    );
    assert_eq!(errors.len(), 1);
    assert!(errors[0].contains("occupied"));
}

#[cfg(test)]
#[test]
fn rollback_releases_provisional_keys_even_if_an_old_one_is_unavailable() {
    let old = Settings::default();
    let draft = Settings { hotkey: "Ctrl+Alt+U".into(), ..old.clone() };
    let provisional = draft.hotkey.parse::<Shortcut>().unwrap();
    let mut released = Vec::new();
    let errors = sync_shortcuts(
        &old, Some(&draft), true,
        |s| s != old.hotkey.parse::<Shortcut>().unwrap(),
        |_| Err("occupied".into()),
        |s| { released.push(s); Ok(()) },
    );
    assert_eq!(errors.len(), 1);
    assert_eq!(released, [provisional]);
}

#[cfg(test)]
#[test]
fn failed_settings_write_restores_the_previous_shortcuts() {
    let old = Settings { capture_printscreen: false, ..Settings::default() };
    let new = Settings { capture_printscreen: true, ..old.clone() };
    // An executable is never a directory. No live settings file is touched.
    let path = std::env::current_exe().unwrap().join(SETTINGS_FILE);
    let mut attempts = Vec::new();
    let result = save_with_hotkeys(&Mutex::new(old), new, &path, |s| {
        attempts.push(s.capture_printscreen);
        Vec::new()
    });
    assert!(result.is_err());
    assert_eq!(attempts, [true, false]);
}

#[cfg(test)]
#[test]
fn editing_settings_keeps_an_update_check_that_finished_during_registration() {
    let dir = std::env::temp_dir().join(format!("notch-check-{}-{}", std::process::id(), state::now_ms()));
    std::fs::create_dir(&dir).unwrap();
    let path = dir.join(SETTINGS_FILE);
    let current = Mutex::new(Settings::default());
    let draft = Settings { capture_printscreen: false, ..Settings::default() };
    let saved = save_with_hotkeys(&current, draft, &path, |_| {
        lock(&current).last_update_check = 1234;
        Vec::new()
    }).unwrap();
    assert!(!saved.capture_printscreen);
    assert_eq!(saved.last_update_check, 1234);
    assert_eq!(*lock(&current), saved);
    assert_eq!(Settings::load(&path), saved);
    std::fs::remove_file(path).unwrap();
    std::fs::remove_dir(dir).unwrap();
}

#[derive(Serialize, Debug)]
struct SavedSettings {
    settings: Settings,
    warning: Option<&'static str>,
}

#[tauri::command]
fn save_settings(new: Settings, app: AppHandle, state: State<'_, Shared>) -> Result<SavedSettings, String> {
    let new = new.checked_for_save()?;
    // Only publish the final outcome, including a rollback. Saving unrelated
    // settings never re-registers shortcuts and must not erase a warning.
    let mut effective = None;
    let mut previous = lock(&state.settings).clone();
    let saved = save_with_hotkeys(&state.settings, new, &state.data_dir.join(SETTINGS_FILE), |s| {
        let errors = register_hotkeys(&app, s, Some(&previous), effective.is_some());
        previous = s.clone();
        effective = Some(errors.clone());
        errors
    });
    if let Some(errors) = effective {
        report_hotkeys(&app, &state, &errors);
    }
    let new = saved?;
    lock(&state.texts).set_limit(new.text_limit);
    lock(&state.shelf).set_limit(new.shelf_limit);
    let warning = state.try_persist_texts().err();
    state::emit_texts(&app);
    state::emit_shelf(&app);
    // The monitor option takes effect at once, not on the next slow tick.
    overlay::place_window(&app);
    // The editor and capture windows follow along (animations).
    let _ = app.emit("settings", &new);
    Ok(SavedSettings { settings: new, warning })
}

#[tauri::command]
fn get_settings(state: State<'_, Shared>) -> Settings {
    lock(&state.settings).clone()
}

#[tauri::command]
fn set_autostart(enabled: bool) -> Result<bool, String> {
    let command = autostart_command();
    win::autostart_set(AUTOSTART_NAME, enabled.then_some(command.as_str()))?;
    Ok(autostart_enabled())
}

#[tauri::command]
fn quit(app: AppHandle) {
    app.exit(0);
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Открыть челку", true, None::<&str>)?;
    let translate = MenuItem::with_id(app, "translate", "Перевести буфер", true, None::<&str>)?;
    let folder = MenuItem::with_id(app, "folder", "Папка программы", true, None::<&str>)?;
    let repaint = MenuItem::with_id(app, "repaint", "Перерисовать окно", true, None::<&str>)?;
    let update = MenuItem::with_id(app, "update", "Обновления…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&open, &translate, &folder, &repaint, &update, &sep, &quit])?;
    let mut builder = TrayIconBuilder::with_id("notch")
        .tooltip("Notch")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => state::open_island(app, None, 4_000, false),
            "translate" => clip::request_translation(app, clip::read_text().unwrap_or_default(), true),
            "folder" => {
                let dir = app.state::<Shared>().data_dir.clone();
                let _ = open_in_explorer(&dir);
            }
            "repaint" => {
                let app = app.clone();
                std::thread::spawn(move || wake::repair(&app));
            }
            "update" => state::open_island(app, Some("settings"), 6_000, false),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                state::open_island(tray.app_handle(), None, 4_000, false);
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

fn load_state() -> App {
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let fallback = settings::fallback_dir(local.as_deref(), &std::env::temp_dir());
    let data_dir = settings::data_dir(&exe_path(), &fallback);
    let settings = Settings::load(&data_dir.join(SETTINGS_FILE));
    let read = |file: &str| -> Vec<TextEntry> {
        std::fs::read(data_dir.join(file)).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default()
    };
    let mut entries = read(settings::PINS_FILE);
    for entry in &mut entries {
        entry.pinned = true;
    }
    if settings.persist_text_history {
        entries.extend(read(settings::HISTORY_FILE));
    }
    let texts = TextHistory::restore(entries, settings.text_limit);
    let shelf_dir = settings::shelf_dir(&data_dir);
    let shelf = Shelf::open(&shelf_dir, settings.shelf_limit)
        .or_else(|_| Shelf::open(fallback.join("cache").join("shelf"), settings.shelf_limit))
        .expect("screenshot cache folder");
    let files = FileShelf::load(&data_dir.join(FILES_FILE));
    let app = App::new(data_dir, settings, texts, shelf, files);
    if let Err(e) = notch_core::files::write_drag_icon(&app.file_icon_path()) {
        eprintln!("file icon: {e}");
    }
    app
}

pub fn run() {
    const INSTANCE: &str = "Local\\NotchIsland.SingleInstance";
    let mut claimed = win::claim_single_instance(INSTANCE);
    // Restarted after an update: the old copy is still quitting.
    if !claimed && std::env::args().any(|a| a == updates::AFTER_UPDATE) {
        for _ in 0..60 {
            std::thread::sleep(std::time::Duration::from_millis(250));
            claimed = win::claim_single_instance(INSTANCE);
            if claimed {
                break;
            }
        }
    }
    if !claimed {
        return;
    }
    let shared: Shared = Arc::new(load_state());

    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        on_hotkey(app, shortcut);
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_drag::init())
        .manage(shared.clone())
        .invoke_handler(tauri::generate_handler![
            snapshot,
            set_island_size,
            close_island,
            open_island,
            offline_model,
            copy_entry,
            copy_text,
            remove_entry,
            clear_entries,
            shelf_copy,
            shelf_image,
            open_editor,
            editor_show,
            ocr_png,
            clipboard_image,
            capture::capture_image,
            capture::capture_show,
            capture::capture_close,
            capture::capture_text,
            papka::papka_projects,
            papka::papka_send_capture,
            papka::papka_send_shelf,
            papka::papka_send_text,
            papka::papka_send_file,
            files_remove,
            files_clear,
            files_refresh,
            files_open,
            files_reveal,
            updates::update_info,
            updates::update_check,
            updates::update_install,
            updates::update_browser,
            updates::update_restart,
            updates::update_rollback,
            editor_result,
            shelf_remove,
            pin_entry,
            shelf_clear,
            shelf_from_clipboard,
            shelf_group,
            shelf_ungroup,
            shelf_remove_group,
            paste_entry,
            paste_text,
            open_data_folder,
            set_dragging,
            begin_input,
            end_input,
            translate,
            clipboard_text,
            save_settings,
            get_settings,
            set_autostart,
            quit,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let window = app.get_webview_window("main").expect("main window");
            #[cfg(windows)]
            if let Ok(hwnd) = window.hwnd() {
                shared.hwnd.store(hwnd.0 as isize, Ordering::Relaxed);
            }
            overlay::place_window(&handle);
            win::apply_styles(shared.hwnd(), true);

            let settings = lock(&shared.settings).clone();
            let errors = register_hotkeys(&handle, &settings, None, false);
            report_hotkeys(&handle, &shared, &errors);
            for e in errors {
                eprintln!("hotkey: {e}");
            }
            if let Err(e) = build_tray(&handle) {
                eprintln!("tray: {e}");
            }

            let blur_handle = handle.clone();
            window.on_window_event(move |event| match event {
                // Clicked somewhere else while typing: give up keyboard focus
                // (do not steal it back from where the user clicked).
                WindowEvent::Focused(false) => state::end_input(&blur_handle, false),
                WindowEvent::ScaleFactorChanged { .. } => overlay::place_window(&blur_handle),
                // Files from Explorer. Our own drags out of the shelf pass
                // over the island too: those are not for the file shelf.
                WindowEvent::DragDrop(drag) => {
                    let shared = blur_handle.state::<Shared>();
                    let enabled = lock(&shared.settings).files_shelf;
                    let ours = lock(&shared.hover).is_dragging();
                    match drag {
                        _ if !enabled || ours => {}
                        // "file-drag": the Files tab shows where the file will go.
                        DragDropEvent::Enter { .. } => {
                            let _ = blur_handle.emit("file-drag", true);
                            state::open_island(&blur_handle, Some("files"), 6_000, false);
                        }
                        DragDropEvent::Drop { paths, .. } => {
                            let _ = blur_handle.emit("file-drag", false);
                            take_files(&blur_handle, paths);
                        }
                        DragDropEvent::Leave => {
                            let _ = blur_handle.emit("file-drag", false);
                        }
                        _ => {}
                    }
                }
                _ => {}
            });

            clip::spawn_listener(handle.clone());
            wake::spawn(handle.clone());
            updates::spawn(handle.clone());
            overlay::spawn(handle);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Notch");
}
