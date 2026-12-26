//! Thin Win32 layer. Every function has a no-op twin for other platforms so
//! the crate still type-checks outside Windows.

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
    use windows_sys::Win32::System::DataExchange::{IsClipboardFormatAvailable, RegisterClipboardFormatW};
    use windows_sys::Win32::System::Registry::{
        RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ,
    };
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::{AttachThreadInput, CreateMutexW, GetCurrentThreadId};
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VIRTUAL_KEY,
        VK_C, VK_CONTROL, VK_INSERT, VK_LBUTTON, VK_LMENU, VK_LSHIFT, VK_LWIN, VK_MENU, VK_RBUTTON, VK_RMENU,
        VK_RSHIFT, VK_RWIN, VK_SHIFT, VK_V, VK_X,
    };
    use windows_sys::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, GetCursorPos, GetForegroundWindow, GetWindowLongPtrW, GetWindowRect,
        GetClassNameW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, SetForegroundWindow, SetWindowLongPtrW,
        SetWindowPos, ShowWindow, GWL_EXSTYLE, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE, HWND_TOPMOST, WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_TOOLWINDOW,
        WS_EX_TRANSPARENT,
    };
    use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTOPRIMARY};

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn hwnd(raw: isize) -> HWND {
        raw as HWND
    }

    /// Keeps the extended styles we own in place: always a tool window (no
    /// Alt+Tab), click-through (`WS_EX_TRANSPARENT | WS_EX_LAYERED`) on
    /// demand. Tauri rewrites the whole extended style whenever it changes
    /// something itself (focusable, focus...), so this runs on every overlay
    /// tick and repairs any such rewrite within one tick. All writes come from
    /// one thread, so there is no race between two writers any more.
    pub fn apply_styles(raw: isize, click_through: bool) {
        unsafe {
            let h = hwnd(raw);
            if h.is_null() {
                return;
            }
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
            let pass = (WS_EX_TRANSPARENT | WS_EX_LAYERED) as isize;
            let mut want = (ex | WS_EX_TOOLWINDOW as isize) & !(WS_EX_APPWINDOW as isize);
            want = if click_through { want | pass } else { want & !pass };
            if want != ex {
                SetWindowLongPtrW(h, GWL_EXSTYLE, want);
                SetWindowPos(
                    h,
                    std::ptr::null_mut(),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
        }
    }

    /// The foreground window covers the whole monitor our window is on
    /// (browser F11, borderless games and players, fullscreen video...).
    /// The desktop and the taskbar do not count.
    pub fn foreground_fills_monitor(ours: isize) -> bool {
        unsafe {
            let fg = GetForegroundWindow();
            if fg.is_null() || fg as isize == ours {
                return false;
            }
            let mut class = [0u16; 64];
            let len = GetClassNameW(fg, class.as_mut_ptr(), class.len() as i32).max(0) as usize;
            let class = String::from_utf16_lossy(&class[..len]);
            if matches!(class.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd") {
                return false;
            }
            let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            if GetWindowRect(fg, &mut r) == 0 {
                return false;
            }
            let monitor = MonitorFromWindow(hwnd(ours), MONITOR_DEFAULTTOPRIMARY);
            let mut info: MONITORINFO = std::mem::zeroed();
            info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            if GetMonitorInfoW(monitor, &mut info) == 0 {
                return false;
            }
            let m = info.rcMonitor;
            r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom
        }
    }

    pub fn cursor_pos() -> Option<(f64, f64)> {
        let mut p = POINT { x: 0, y: 0 };
        (unsafe { GetCursorPos(&mut p) } != 0).then_some((p.x as f64, p.y as f64))
    }

    pub fn left_button_down() -> bool {
        (unsafe { GetAsyncKeyState(VK_LBUTTON as i32) } as u16 & 0x8000) != 0
    }

    /// Window rectangle in physical pixels plus its scale factor.
    pub fn window_rect(raw: isize) -> Option<(f64, f64, f64, f64, f64)> {
        let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        unsafe {
            if GetWindowRect(hwnd(raw), &mut r) == 0 {
                return None;
            }
            let dpi = GetDpiForWindow(hwnd(raw));
            let scale = if dpi == 0 { 1.0 } else { dpi as f64 / 96.0 };
            Some((r.left as f64, r.top as f64, (r.right - r.left) as f64, (r.bottom - r.top) as f64, scale))
        }
    }

    fn notification_state() -> i32 {
        let mut state = 0;
        if unsafe { SHQueryUserNotificationState(&mut state) } < 0 {
            return 0;
        }
        state
    }

    /// An exclusive-fullscreen Direct3D game or presentation mode: the island
    /// is hidden completely.
    pub fn exclusive_fullscreen_active() -> bool {
        matches!(notification_state(), QUNS_RUNNING_D3D_FULL_SCREEN | QUNS_PRESENTATION_MODE)
    }

    /// Windows considers a fullscreen app "busy" (video, F11 browser...): the
    /// island shrinks to a strip.
    pub fn busy_fullscreen_active(ours: isize) -> bool {
        if notification_state() != QUNS_BUSY {
            return false;
        }
        // QUNS_BUSY is desktop-wide. Video on the other screen should
        // not force this monitor's capsule into a strip.
        unsafe {
            let fg = GetForegroundWindow();
            !fg.is_null() && MonitorFromWindow(fg, MONITOR_DEFAULTTOPRIMARY)
                == MonitorFromWindow(hwnd(ours), MONITOR_DEFAULTTOPRIMARY)
        }
    }

    /// Puts the window back at the top of the topmost band: fullscreen
    /// players and other overlays push themselves above it.
    pub fn keep_topmost(raw: isize) {
        unsafe {
            SetWindowPos(hwnd(raw), HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
    }

    pub fn is_visible(raw: isize) -> bool {
        unsafe { IsWindowVisible(hwnd(raw)) != 0 }
    }

    /// Shows or hides the window without activating it.
    pub fn show_no_activate(raw: isize, show: bool) {
        unsafe {
            ShowWindow(hwnd(raw), if show { SW_SHOWNOACTIVATE } else { SW_HIDE });
        }
    }

    pub fn hide_capture(raw: isize, previous: isize) -> bool {
        unsafe {
            let capture = hwnd(raw);
            let target = hwnd(previous);
            if IsWindow(capture) == 0 {
                return false;
            }
            // Hand off while we still own foreground activation. Respect
            // Alt+Tab and minimized windows. Never force another app on top.
            if target != capture && IsWindow(target) != 0 && IsWindowVisible(target) != 0
                && IsIconic(target) == 0 && GetForegroundWindow() == capture
            {
                SetForegroundWindow(target);
            }
            // ShowWindow returns the old visibility, not a success flag.
            ShowWindow(capture, SW_HIDE);
            IsWindowVisible(capture) == 0
        }
    }

    pub fn foreground_window() -> isize {
        unsafe { GetForegroundWindow() as isize }
    }

    /// Brings a window to the foreground even when Windows' foreground lock
    /// would normally refuse (we are a no-activate overlay, so we never "own"
    /// the last input). Uses the documented AttachThreadInput technique.
    pub fn force_foreground(raw: isize) {
        unsafe {
            let target = hwnd(raw);
            if IsWindow(target) == 0 {
                return;
            }
            if SetForegroundWindow(target) != 0 {
                return;
            }
            let fg = GetForegroundWindow();
            let fg_thread = GetWindowThreadProcessId(fg, std::ptr::null_mut());
            let me = GetCurrentThreadId();
            if fg_thread != 0 && fg_thread != me {
                AttachThreadInput(me, fg_thread, 1);
                BringWindowToTop(target);
                SetForegroundWindow(target);
                AttachThreadInput(me, fg_thread, 0);
            }
        }
    }

    fn key(vk: VIRTUAL_KEY, up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT { wVk: vk, wScan: 0, dwFlags: if up { KEYEVENTF_KEYUP } else { 0 }, time: 0, dwExtraInfo: 0 },
            },
        }
    }

    fn key_down(vk: VIRTUAL_KEY) -> bool {
        (unsafe { GetAsyncKeyState(vk as i32) } as u16 & 0x8000) != 0
    }

    /// Presses Ctrl+V in whatever window has the keyboard focus. Modifiers the
    /// user may still hold (Alt, Shift, Win) are released first so the target
    /// sees a clean Ctrl+V.
    pub fn send_paste() -> bool {
        let mut inputs = Vec::new();
        for vk in [VK_MENU, VK_LMENU, VK_RMENU, VK_SHIFT, VK_LSHIFT, VK_RSHIFT, VK_LWIN, VK_RWIN] {
            if key_down(vk) {
                inputs.push(key(vk, true));
            }
        }
        inputs.extend([key(VK_CONTROL, false), key(VK_V, false), key(VK_V, true), key(VK_CONTROL, true)]);
        let sent = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32) };
        sent as usize == inputs.len()
    }

    /// Every format on the clipboard as (id, registered name or ""). `None`
    /// when the clipboard stays busy (another program holds it open).
    pub fn clipboard_formats() -> Option<Vec<(u32, String)>> {
        use windows_sys::Win32::System::DataExchange::{
            CloseClipboard, EnumClipboardFormats, GetClipboardFormatNameW, OpenClipboard,
        };
        unsafe {
            let mut opened = false;
            for _ in 0..8 {
                if OpenClipboard(std::ptr::null_mut()) != 0 {
                    opened = true;
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            if !opened {
                return None;
            }
            let mut out = Vec::new();
            let mut format = 0u32;
            loop {
                format = EnumClipboardFormats(format);
                if format == 0 {
                    break;
                }
                let mut name = [0u16; 128];
                // Registered formats (0xC000+) have names; standard ones do not.
                let len = if format >= 0xC000 {
                    GetClipboardFormatNameW(format, name.as_mut_ptr(), name.len() as i32).max(0) as usize
                } else {
                    0
                };
                out.push((format, String::from_utf16_lossy(&name[..len])));
            }
            CloseClipboard();
            Some(out)
        }
    }

    /// A copy chord is held right now: Ctrl+C, Ctrl+X or Ctrl+Insert.
    pub fn copy_keys_down() -> bool {
        key_down(VK_CONTROL) && (key_down(VK_C) || key_down(VK_X) || key_down(VK_INSERT))
    }

    pub fn right_button_down() -> bool {
        key_down(VK_RBUTTON)
    }

    /// The program and title of a window: `("acad.exe", "Корпус 2 — Сваи.dwg")`.
    /// Either is empty when Windows does not tell.
    pub fn window_source(raw: isize) -> (String, String) {
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowTextLengthW, GetWindowTextW};
        if raw == 0 {
            return (String::new(), String::new());
        }
        unsafe {
            let length = GetWindowTextLengthW(hwnd(raw)).clamp(0, 1024);
            let mut text = vec![0u16; length as usize + 1];
            let copied = GetWindowTextW(hwnd(raw), text.as_mut_ptr(), text.len() as i32).max(0) as usize;
            let title = String::from_utf16_lossy(&text[..copied.min(text.len())]);
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd(raw), &mut pid);
            (process_exe(pid).unwrap_or_default(), title)
        }
    }

    /// File name (lower case) of a process's program.
    fn process_exe(pid: u32) -> Option<String> {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        if pid == 0 {
            return None;
        }
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return None;
            }
            let mut buf = [0u16; 512];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut len) != 0;
            CloseHandle(process);
            if !ok {
                return None;
            }
            let path = String::from_utf16_lossy(&buf[..len as usize]);
            path.rsplit(['\\', '/']).next().map(|n| n.to_lowercase())
        }
    }

    pub fn clipboard_owner_pid() -> Option<u32> {
        use windows_sys::Win32::System::DataExchange::GetClipboardOwner;
        unsafe {
            let owner = GetClipboardOwner();
            if owner.is_null() {
                return None;
            }
            let mut pid = 0;
            GetWindowThreadProcessId(owner, &mut pid);
            (pid != 0).then_some(pid)
        }
    }

    /// File name (lower case) of the program that put the current data on
    /// the clipboard, e.g. `excel.exe`.
    pub fn clipboard_owner_exe() -> Option<String> {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        unsafe {
            let pid = clipboard_owner_pid()?;
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return None;
            }
            let mut buf = [0u16; 512];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut len) != 0;
            CloseHandle(process);
            if !ok {
                return None;
            }
            let path = String::from_utf16_lossy(&buf[..len as usize]);
            path.rsplit(['\\', '/']).next().map(|n| n.to_lowercase())
        }
    }

    /// Zero means the clipboard revision cannot be established.
    pub fn clipboard_sequence() -> u32 {
        unsafe { windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber() }
    }

    /// Password managers mark secrets with these formats; such clipboard
    /// content must not be recorded.
    pub fn clipboard_marked_private() -> bool {
        unsafe {
            for name in ["ExcludeClipboardContentFromMonitorProcessing", "Clipboard Viewer Ignore"] {
                let fmt = RegisterClipboardFormatW(wide(name).as_ptr());
                if fmt != 0 && IsClipboardFormatAvailable(fmt) != 0 {
                    return true;
                }
            }
            // Windows' own opt-out of the clipboard history (Win+V) and of
            // cloud sync: a DWORD under these names, 0 = "keep it out". A
            // value that cannot be read counts as 0: programs put these
            // formats there to hide something, not to allow it.
            for name in ["CanIncludeInClipboardHistory", "CanUploadToCloudClipboard"] {
                let fmt = RegisterClipboardFormatW(wide(name).as_ptr());
                if fmt != 0 && IsClipboardFormatAvailable(fmt) != 0 && clipboard_dword(fmt).unwrap_or(0) == 0 {
                    return true;
                }
            }
            false
        }
    }

    /// The first four bytes of a clipboard format's data. `None` when the
    /// clipboard is busy or the data is missing.
    unsafe fn clipboard_dword(format: u32) -> Option<u32> {
        use windows_sys::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
        use windows_sys::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
        let mut opened = false;
        for _ in 0..4 {
            if OpenClipboard(std::ptr::null_mut()) != 0 {
                opened = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        if !opened {
            return None;
        }
        let mut value = None;
        let handle = GetClipboardData(format);
        if !handle.is_null() && GlobalSize(handle) >= 4 {
            let data = GlobalLock(handle);
            if !data.is_null() {
                value = Some(std::ptr::read_unaligned(data as *const u32));
                GlobalUnlock(handle);
            }
        }
        CloseClipboard();
        value
    }

    /// The version in an EXE's file properties ("0.1.47") — only if the same
    /// properties name the program `product` (ProductName). Any other EXE,
    /// whatever its file name, has no version as far as we are concerned.
    pub fn exe_version(path: &std::path::Path, product: &str) -> Option<String> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO,
        };
        let name: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe {
            let size = GetFileVersionInfoSizeW(name.as_ptr(), std::ptr::null_mut());
            if size == 0 {
                return None;
            }
            let mut data = vec![0u8; size as usize];
            if GetFileVersionInfoW(name.as_ptr(), 0, size, data.as_mut_ptr().cast()) == 0 {
                return None;
            }
            // Languages the strings are stored under, then the usual ones
            // (Tauri writes "language neutral, Unicode").
            let mut blocks: Vec<(u16, u16)> = Vec::new();
            let mut found: *mut c_void = std::ptr::null_mut();
            let mut size = 0u32;
            let translation = wide(r"\VarFileInfo\Translation");
            if VerQueryValueW(data.as_ptr().cast(), translation.as_ptr(), &mut found, &mut size) != 0 && !found.is_null() {
                let words = found as *const u16;
                for i in 0..(size as usize / 4) {
                    blocks.push((std::ptr::read_unaligned(words.add(i * 2)), std::ptr::read_unaligned(words.add(i * 2 + 1))));
                }
            }
            blocks.extend([(0, 0x04b0), (0x0409, 0x04b0)]);
            let ours = blocks.iter().any(|(language, codepage)| {
                let key = wide(&format!(r"\StringFileInfo\{language:04x}{codepage:04x}\ProductName"));
                let mut text: *mut c_void = std::ptr::null_mut();
                let mut chars = 0u32;
                if VerQueryValueW(data.as_ptr().cast(), key.as_ptr(), &mut text, &mut chars) == 0 || text.is_null() {
                    return false;
                }
                let name: Vec<u16> =
                    (0..chars as usize).map(|i| std::ptr::read_unaligned((text as *const u16).add(i))).collect();
                String::from_utf16_lossy(&name).trim_end_matches('\0').trim().eq_ignore_ascii_case(product)
            });
            if !ours {
                return None;
            }
            let root = [u16::from(b'\\'), 0];
            let mut info: *mut c_void = std::ptr::null_mut();
            let mut len = 0u32;
            if VerQueryValueW(data.as_ptr().cast(), root.as_ptr(), &mut info, &mut len) == 0 || info.is_null() {
                return None;
            }
            let info = &*(info as *const VS_FIXEDFILEINFO);
            let (ms, ls) = (info.dwFileVersionMS, info.dwFileVersionLS);
            Some(format!("{}.{}.{}", ms >> 16, ms & 0xFFFF, ls >> 16))
        }
    }

    /// The user's Downloads folder, wherever it was moved.
    pub fn downloads_dir() -> Option<std::path::PathBuf> {
        use windows_sys::Win32::System::Com::CoTaskMemFree;
        use windows_sys::Win32::UI::Shell::{FOLDERID_Downloads, SHGetKnownFolderPath};
        unsafe {
            let mut raw: *mut u16 = std::ptr::null_mut();
            if SHGetKnownFolderPath(&FOLDERID_Downloads, 0, std::ptr::null_mut(), &mut raw) < 0 || raw.is_null() {
                return None;
            }
            let len = (0..).take_while(|&i| *raw.add(i) != 0).count();
            let text = String::from_utf16_lossy(std::slice::from_raw_parts(raw, len));
            CoTaskMemFree(raw as *const c_void);
            Some(std::path::PathBuf::from(text))
        }
    }

    /// Rectangle (physical pixels) and scale factor of the monitor under the
    /// cursor: `(x, y, width, height, scale)`.
    pub fn cursor_monitor() -> Option<(i32, i32, i32, i32, f64)> {
        use windows_sys::Win32::Graphics::Gdi::MonitorFromPoint;
        use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
        unsafe {
            let mut p = POINT { x: 0, y: 0 };
            if GetCursorPos(&mut p) == 0 {
                return None;
            }
            let monitor = MonitorFromPoint(p, MONITOR_DEFAULTTOPRIMARY);
            let mut info: MONITORINFO = std::mem::zeroed();
            info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            if GetMonitorInfoW(monitor, &mut info) == 0 {
                return None;
            }
            let (mut dpi_x, mut dpi_y) = (96u32, 96u32);
            if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) < 0 || dpi_x == 0 {
                dpi_x = 96;
            }
            let m = info.rcMonitor;
            Some((m.left, m.top, m.right - m.left, m.bottom - m.top, dpi_x as f64 / 96.0))
        }
    }

    /// A picture of the whole monitor under the cursor, as it is right now.
    pub fn capture_cursor_monitor() -> Option<super::Screen> {
        use windows_sys::Win32::Graphics::Gdi::{
            BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC,
            SelectObject, BITMAPINFO, BITMAPINFOHEADER, CAPTUREBLT, DIB_RGB_COLORS, SRCCOPY,
        };
        let (x, y, width, height, scale) = cursor_monitor()?;
        if width <= 0 || height <= 0 {
            return None;
        }
        unsafe {
            let screen = GetDC(std::ptr::null_mut());
            if screen.is_null() {
                return None;
            }
            let memory = CreateCompatibleDC(screen);
            let bitmap = CreateCompatibleBitmap(screen, width, height);
            let mut pixels = vec![0u8; width as usize * height as usize * 4];
            let mut copied = false;
            if !memory.is_null() && !bitmap.is_null() {
                let previous = SelectObject(memory, bitmap);
                // CAPTUREBLT: layered windows (menus, tooltips, our own notch) too.
                let blitted = BitBlt(memory, 0, 0, width, height, screen, x, y, SRCCOPY | CAPTUREBLT) != 0;
                // GetDIBits wants the bitmap out of any device context.
                SelectObject(memory, previous);
                let mut info: BITMAPINFO = std::mem::zeroed();
                info.bmiHeader = BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    // Negative: rows from the top, as an image has them.
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    ..std::mem::zeroed()
                };
                let rows =
                    GetDIBits(screen, bitmap, 0, height as u32, pixels.as_mut_ptr().cast(), &mut info, DIB_RGB_COLORS);
                copied = blitted && rows == height;
            }
            if !bitmap.is_null() {
                DeleteObject(bitmap);
            }
            if !memory.is_null() {
                DeleteDC(memory);
            }
            ReleaseDC(std::ptr::null_mut(), screen);
            if !copied {
                return None;
            }
            // BGRX → RGBA.
            for px in pixels.as_chunks_mut::<4>().0 {
                px.swap(0, 2);
                px[3] = 255;
            }
            Some(super::Screen { x, y, width: width as u32, height: height as u32, scale, rgba: pixels })
        }
    }

    /// Hides (`true`) or shows a window through DWM "cloaking": the window
    /// stays shown and keeps being rendered, it is only not put on screen.
    /// Showing it again is instant — no show animation, and no stale frame
    /// from before (it was drawn meanwhile).
    pub fn cloak(raw: isize, cloaked: bool) {
        use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CLOAK};
        let value: i32 = cloaked.into();
        unsafe {
            DwmSetWindowAttribute(hwnd(raw), DWMWA_CLOAK as _, (&value as *const i32).cast(), 4);
        }
    }

    /// Waits for DWM to consume the outstanding surface updates before reveal.
    pub fn flush_compositor() {
        unsafe {
            windows_sys::Win32::Graphics::Dwm::DwmFlush();
        }
    }

    /// Turns off the fade/zoom Windows plays when the window shows or hides.
    pub fn no_transitions(raw: isize) {
        use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED};
        let value: i32 = 1;
        unsafe {
            DwmSetWindowAttribute(hwnd(raw), DWMWA_TRANSITIONS_FORCEDISABLED as _, (&value as *const i32).cast(), 4);
        }
    }

    /// Opens Explorer with the file selected.
    pub fn reveal(path: &str) -> bool {
        use std::os::windows::process::CommandExt;
        // Explorer wants the quotes around the path only, not the whole argument.
        let path = path.replace('/', "\\").replace('"', "");
        std::process::Command::new("explorer").raw_arg(format!("/select,\"{path}\"")).spawn().is_ok()
    }

    /// Opens a URL in the default browser (or a file/folder in its app).
    pub fn shell_open(target: &str) -> bool {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        let verb = wide("open");
        let what = wide(target);
        let result = unsafe {
            ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), what.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL)
        };
        result as isize > 32
    }

    /// Returns `false` when another copy of the app already runs in this session.
    /// The mutex handle is intentionally leaked: it lives as long as the process.
    pub fn claim_single_instance(name: &str) -> bool {
        use windows_sys::Win32::Foundation::CloseHandle;
        unsafe {
            let handle = CreateMutexW(std::ptr::null(), 0, wide(name).as_ptr());
            if handle.is_null() {
                return false;
            }
            if GetLastError() == ERROR_ALREADY_EXISTS {
                // Our handle would keep the mutex alive after the other copy
                // exits (a restart after an update waits for exactly that).
                CloseHandle(handle);
                return false;
            }
            true
        }
    }

    pub fn autostart_get(name: &str) -> Option<String> {
        let key = wide(RUN_KEY);
        let value = wide(name);
        let mut buf = vec![0u16; 1024];
        let mut size = (buf.len() * 2) as u32;
        let rc = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buf.as_mut_ptr() as *mut c_void,
                &mut size,
            )
        };
        if rc != 0 {
            return None;
        }
        let len = (size as usize / 2).saturating_sub(1);
        Some(String::from_utf16_lossy(&buf[..len.min(buf.len())]))
    }

    pub fn autostart_set(name: &str, command: Option<&str>) -> Result<(), String> {
        let key = wide(RUN_KEY);
        let value = wide(name);
        let rc = unsafe {
            match command {
                Some(cmd) => {
                    let data = wide(cmd);
                    RegSetKeyValueW(
                        HKEY_CURRENT_USER,
                        key.as_ptr(),
                        value.as_ptr(),
                        REG_SZ,
                        data.as_ptr() as *const c_void,
                        (data.len() * 2) as u32,
                    )
                }
                None => {
                    let rc = RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), value.as_ptr());
                    if rc == 2 { 0 } else { rc } // ERROR_FILE_NOT_FOUND: already absent
                }
            }
        };
        if rc == 0 { Ok(()) } else { Err(format!("реестр: ошибка {rc}")) }
    }
}

#[cfg(not(windows))]
#[allow(dead_code)]
mod imp {
    pub fn apply_styles(_: isize, _: bool) {}
    pub fn foreground_fills_monitor(_: isize) -> bool {
        false
    }
    pub fn cursor_pos() -> Option<(f64, f64)> {
        None
    }
    pub fn left_button_down() -> bool {
        false
    }
    pub fn window_rect(_: isize) -> Option<(f64, f64, f64, f64, f64)> {
        None
    }
    pub fn exclusive_fullscreen_active() -> bool {
        false
    }
    pub fn busy_fullscreen_active(_: isize) -> bool {
        false
    }
    pub fn keep_topmost(_: isize) {}
    pub fn is_visible(_: isize) -> bool {
        true
    }
    pub fn show_no_activate(_: isize, _: bool) {}
    pub fn hide_capture(_: isize, _: isize) -> bool { false }
    pub fn foreground_window() -> isize {
        0
    }
    pub fn window_source(_: isize) -> (String, String) {
        (String::new(), String::new())
    }
    pub fn force_foreground(_: isize) {}
    pub fn send_paste() -> bool {
        false
    }
    pub fn clipboard_sequence() -> u32 {
        0
    }
    pub fn clipboard_marked_private() -> bool {
        false
    }
    pub fn copy_keys_down() -> bool {
        false
    }
    pub fn clipboard_formats() -> Option<Vec<(u32, String)>> {
        Some(Vec::new())
    }
    pub fn right_button_down() -> bool {
        false
    }
    pub fn clipboard_owner_pid() -> Option<u32> { None }
    pub fn clipboard_owner_exe() -> Option<String> {
        None
    }
    pub fn exe_version(_: &std::path::Path, _: &str) -> Option<String> {
        None
    }
    pub fn downloads_dir() -> Option<std::path::PathBuf> {
        std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join("Downloads"))
    }
    pub fn shell_open(target: &str) -> bool {
        std::process::Command::new("xdg-open").arg(target).spawn().is_ok()
    }
    pub fn cursor_monitor() -> Option<(i32, i32, i32, i32, f64)> {
        None
    }
    pub fn cloak(_: isize, _: bool) {}
    pub fn flush_compositor() {}
    pub fn no_transitions(_: isize) {}
    pub fn capture_cursor_monitor() -> Option<super::Screen> {
        None
    }
    pub fn reveal(path: &str) -> bool {
        std::path::Path::new(path).parent().is_some_and(|dir| shell_open(&dir.to_string_lossy()))
    }
    pub fn claim_single_instance(_: &str) -> bool {
        true
    }
    pub fn autostart_get(_: &str) -> Option<String> {
        None
    }
    pub fn autostart_set(_: &str, _: Option<&str>) -> Result<(), String> {
        Err("автозапуск есть только в Windows".into())
    }
}

/// A frozen picture of one monitor (physical pixels, RGBA).
#[allow(dead_code)]
pub struct Screen {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    pub rgba: Vec<u8>,
}

pub use imp::*;
