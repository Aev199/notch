import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  api,
  errorText,
  on,
  type IslandEvent,
  type Mode,
  type Settings,
  type FileEntry,
  type ShelfItem,
  type Snapshot,
  type Tab,
  type TextEntry,
  type TranslateRequest,
  type UpdateStatus,
} from "./lib/api";
import { warmUp } from "./lib/offline";
import { useMinuteTick } from "./lib/time";
import { Shelf } from "./components/Shelf";
import { Clipboard } from "./components/Clipboard";
import { Files } from "./components/Files";
import { Translate, type Incoming } from "./components/Translate";
import { SettingsPanel } from "./components/SettingsPanel";
import { AddImageIcon, ClipIcon, CloseIcon, FileIcon, GearIcon, ImageIcon } from "./components/Icons";
import { updatePending } from "./components/Updates";
import { Roll } from "./components/Roll";

/** Logical sizes; compact and open must match the backend hitboxes. */
const SIZES: Record<Mode, { width: number; height: number; radius: number }> = {
  thin: { width: 140, height: 4, radius: 2 },
  compact: { width: 180, height: 32, radius: 12 },
  open: { width: 520, height: 252, radius: 16 },
};

/** Plain ease-out, no overshoot. */
const EASE = [0.2, 0.8, 0.2, 1] as const;
const RESIZE = { type: "tween" as const, ease: EASE, duration: 0.18 };
const TAB_LINE = { type: "tween" as const, ease: EASE, duration: 0.16 };

/** Left to right as on screen; the gear is last. */
const TAB_ORDER: Tab[] = ["shelf", "files", "clipboard", "translate", "settings"];

const TABS: { id: Exclude<Tab, "settings">; title: string }[] = [
  { id: "shelf", title: "Полка" },
  { id: "files", title: "Файлы" },
  { id: "clipboard", title: "Буфер" },
  { id: "translate", title: "Перевод" },
];

const PROVIDER_NAMES = { offline: "офлайн", google: "Google", deepl: "DeepL", llm: "локальная модель" } as const;

export default function App() {
  const [mode = "compact", setMode] = useState<Mode>();
  const [tab, setTab] = useState<Tab>("shelf");
  const [texts = [], setTexts] = useState<TextEntry[]>();
  const [shelf = [], setShelf] = useState<ShelfItem[]>();
  const [files = [], setFiles] = useState<FileEntry[]>();
  // Bumped when the history hotkey puts the caret into the clipboard search.
  const [clipFocus, setClipFocus] = useState(0);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [snapshot, setSnapshot] = useState<Pick<Snapshot, "fileIcon" | "dataDir"> | null>(null);
  const [hotkeyIssue, setHotkeyIssue] = useState<string | null>();
  const [autostart, setAutostart] = useState(false);
  const [incoming, setIncoming] = useState<Incoming | null>(null);
  const [flash, setFlash] = useState<"shelf" | "clipboard" | null>(null);
  // Something was caught while the island is a thin strip: it stretches
  // and tints for a moment instead of waking up.
  const [pulse, setPulse] = useState(0);
  const inputOwner = useRef<HTMLElement | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // A file is being dragged over the island (the Files tab shows its place).
  const [fileDrag, setFileDrag] = useState(false);
  const [toast, setToast] = useState<{ text: string; ok: boolean } | null>(null);
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  const flashTimer = useRef<number>();
  const toastTimer = useRef<number>();
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  // One counter for every request to the translator, whatever its source.
  const requestSeq = useRef(0);
  // The island has just opened: its content comes in one after another.
  const [opening, setOpening] = useState(false);
  useEffect(() => {
    if (mode !== "open") return;
    setOpening(true);
    const t = window.setTimeout(() => setOpening(false), 450);
    return () => window.clearTimeout(t);
  }, [mode]);
  // Which way the content slides when the tab changes.
  const lastTab = useRef<Tab>(tab);
  // Re-render once a minute so "5 мин" labels stay true while open.
  useMinuteTick(mode === "open");

  useEffect(() => {
    void api.setIslandSize(SIZES.open.width, SIZES.open.height);
    void api.updateInfo().then((i) => setUpdate((current) => current ?? i.status)).catch(() => {});
    void api.snapshot().then((s) => {
      // Keep just the paths. Live events, including an empty history,
      // take precedence over a late initial snapshot.
      setSnapshot({ fileIcon: s.fileIcon, dataDir: s.dataDir });
      setHotkeyIssue((current) => current === undefined ? s.hotkeyIssue : current);
      setSettings(s.settings);
      setTexts((current) => current ?? s.texts);
      setShelf((current) => current ?? s.shelf);
      setFiles((current) => current ?? s.files);
      setAutostart(s.autostart);
      setMode((current) => current ?? s.mode);
    });
    const subs = [
      on<IslandEvent>("island", (e) => {
        setMode(e.mode);
        if (e.tab) setTab(e.tab);
        if (e.focus && e.tab === "clipboard") setClipFocus((n) => n + 1);
        if (e.mode !== "open") {
          inputOwner.current = null;
          (document.activeElement as HTMLElement | null)?.blur();
        }
      }),
      on<TextEntry[]>("texts", setTexts),
      on<ShelfItem[]>("shelf", setShelf),
      on<FileEntry[]>("files", setFiles),
      on<string>("storage-warning", setStorageWarning),
      on<boolean>("file-drag", setFileDrag),
      on<TranslateRequest>("translate-request", (r) => setIncoming({ ...r, seq: ++requestSeq.current })),
      on<"shelf" | "clipboard">("captured", (kind) => {
        setFlash(kind);
        if (modeRef.current === "thin") setPulse((n) => n + 1);
        window.clearTimeout(flashTimer.current);
        flashTimer.current = window.setTimeout(() => setFlash(null), 1400);
      }),
      on<UpdateStatus>("update", setUpdate),
      on<string | null>("hotkey-status", setHotkeyIssue),
      // After sleep the backend rebuilds the window; nudge the page to repaint too.
      on<null>("repaint", () => {
        const root = document.documentElement;
        root.style.opacity = "0.99";
        requestAnimationFrame(() => requestAnimationFrame(() => (root.style.opacity = "")));
      }),
      on<boolean>("input-mode", (active) => {
        if (!active) {
          inputOwner.current = null;
          (document.activeElement as HTMLElement | null)?.blur();
        }
      }),
    ];
    return () => {
      window.clearTimeout(flashTimer.current);
      window.clearTimeout(toastTimer.current);
      subs.forEach((p) => void p.then((off) => off()));
    };
  }, []);

  useEffect(() => {
    if (settings?.provider !== "offline") return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void warmUp(controller.signal).catch(() => {}), 1500);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [settings?.provider]);

  const showToast = (text: string, ok: boolean) => {
    const notice = { text, ok };
    const dismiss = () => setToast((current) => current === notice ? null : current);
    setToast(notice);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(dismiss, 3500);
    return dismiss;
  };
  const showError = (message: string) => showToast(message, false);
  /** Something done, not wrong: «Отправлено в …». */
  const showNotice = (message: string) => showToast(message, true);

  // A background save can fail while the island is folded or showing another notice.
  useEffect(() => {
    if (mode === "open" && storageWarning && !toast) {
      showError(storageWarning);
      setStorageWarning(null);
    }
  }, [mode, storageWarning, toast]);

  const size = SIZES[mode];
  const [pulsing, setPulsing] = useState(false);
  useEffect(() => {
    if (!pulse || modeRef.current !== "thin") return;
    setPulsing(true);
    const t = window.setTimeout(() => setPulsing(false), 480);
    return () => window.clearTimeout(t);
  }, [pulse]);
  useEffect(() => {
    if (mode !== "thin") setPulsing(false);
  }, [mode]);
  const stripPulse = pulsing && mode === "thin";
  const providerName = settings ? PROVIDER_NAMES[settings.provider] : "";
  const hasUpdate = updatePending(update);
  const gearTitle = hotkeyIssue
    ? `Настройки — ${hotkeyIssue}`
    : hasUpdate
      ? "Настройки — есть обновление"
      : "Настройки";
  const gearBadge = hotkeyIssue ? " badge-dot hotkey-issue" : hasUpdate ? " badge-dot" : "";
  const counts: Record<string, number> = { shelf: shelf.length, files: files.length, clipboard: texts.length };
  const filesOn = settings?.filesShelf ?? false;
  const tabs = TABS.filter((t) => t.id !== "files" || filesOn);
  // The tab was switched off in the settings while it was open.
  const shownTab: Tab = tab === "files" && !filesOn ? "shelf" : tab;
  // WebView2 can keep native focus when React removes an input. Observe
  // child removal after commit, when a hotkey may already own a new field.
  const island = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!island.current) return;
    const observer = new MutationObserver(() => {
      if (inputOwner.current && !inputOwner.current.isConnected) {
        inputOwner.current = null;
        void api.endInput();
      }
    });
    observer.observe(island.current, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  const slide = Math.sign(TAB_ORDER.indexOf(shownTab) - TAB_ORDER.indexOf(lastTab.current));
  useEffect(() => {
    lastTab.current = shownTab;
  }, [shownTab]);

  return (
    <>
      <div className="stage">
        <motion.div
          ref={island}
          className={`island is-${mode}${stripPulse ? " strip-pulse" : ""}`}
          initial={false}
          animate={{
            width: size.width,
            height: size.height,
            borderBottomLeftRadius: size.radius,
            borderBottomRightRadius: size.radius,
          }}
          transition={RESIZE}
          onFocusCapture={(e) => {
            const el = e.target as HTMLElement;
            if (el.matches("input, textarea, select")) {
              inputOwner.current = el;
              void api.beginInput();
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              void api.close();
            }
          }}
        >
          <AnimatePresence initial={false}>
            {mode === "open" && (
              <motion.div
                key="full"
                className={`full${opening ? " opening" : ""}`}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1, transition: { duration: 0.12, delay: 0.04 } }}
                exit={{ opacity: 0, transition: { duration: 0.05 } }}
              >
                <header className="tabs">
                  {tabs.map(({ id, title }) => (
                    <button key={id} className={`tab${shownTab === id ? " active" : ""}`} onClick={() => setTab(id)}>
                      {title}
                      {counts[id] > 0 && (
                        <span className="tab-count">
                          <Roll value={counts[id]} />
                        </span>
                      )}
                      {shownTab === id && <motion.span layoutId="tab-line" className="tab-line" transition={TAB_LINE} />}
                    </button>
                  ))}
                  <span className="push" />
                  {shownTab === "files" && files.length > 0 && (
                    <button className="btn" title="Убрать всё с полки (сами файлы останутся на местах)" onClick={() => void api.filesClear()}>
                      Очистить
                    </button>
                  )}
                  {shownTab === "shelf" && (
                    <button
                      className="icon-btn"
                      title="Положить на полку картинку из буфера обмена (если она не попала сама)"
                      onClick={() => void api.shelfFromClipboard().catch((e) => showError(errorText(e)))}
                    >
                      <AddImageIcon />
                    </button>
                  )}
                  {shownTab === "shelf" && shelf.some((i) => !i.group) && (
                    <button className="btn" title="Удалить скриншоты вне групп" onClick={() => void api.shelfClear().catch((e) => showError(errorText(e)))}>
                      Очистить
                    </button>
                  )}
                  {tab === "clipboard" && texts.length > 0 && (
                    <button
                      className="btn"
                      disabled={texts.every((entry) => entry.pinned)}
                      title="Удалить все незакреплённые записи, в том числе скрытые поиском"
                      onClick={() => void api.clearEntries().catch((e) => showError(errorText(e)))}
                    >
                      Очистить
                    </button>
                  )}
                  <button
                    className={`icon-btn${tab === "settings" ? " active" : ""}${gearBadge}`}
                    title={hotkeyIssue ? `${gearTitle} — не все горячие клавиши доступны` : gearTitle}
                    onClick={() => setTab(tab === "settings" ? "shelf" : "settings")}
                  >
                    <GearIcon />
                  </button>
                  <button className="icon-btn" title="Свернуть (Esc)" onClick={() => void api.close()}>
                    <CloseIcon />
                  </button>
                </header>
                <main className="content">
                  <motion.div
                    key={shownTab}
                    className="tab-pane"
                    initial={slide ? { opacity: 0, x: slide * 10 } : false}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ type: "tween", ease: EASE, duration: 0.16 }}
                  >
                  {shownTab === "shelf" && <Shelf items={shelf} onError={showError} onNotice={showNotice} />}
                  {shownTab === "files" && snapshot && <Files entries={files} dropping={fileDrag} icon={snapshot.fileIcon} onError={showError} onNotice={showNotice} />}
                  {tab === "clipboard" && <Clipboard entries={texts} focusSeq={clipFocus} onError={showError} onNotice={showNotice} />}
                  {tab === "translate" && settings && (
                    <Translate incoming={incoming} provider={settings.provider} providerName={providerName} />
                  )}
                  {tab === "settings" && settings && snapshot && (
                    <SettingsPanel
                      settings={settings}
                      hotkeyIssue={hotkeyIssue ?? null}
                      autostart={autostart}
                      dataDir={snapshot.dataDir}
                      onSaved={setSettings}
                      onAutostart={setAutostart}
                    />
                  )}
                  </motion.div>
                </main>
                {toast && <div className={`toast${toast.ok ? " ok" : ""}`} role={toast.ok ? "status" : "alert"} title={toast.text}>{toast.text}</div>}
              </motion.div>
            )}
            {mode === "compact" && (
              <motion.div
                key="compact"
                className="compact"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1, transition: { duration: 0.1, delay: 0.05 } }}
                exit={{ opacity: 0, transition: { duration: 0.05 } }}
              >
                <span className={`count${flash === "shelf" ? " hot" : ""}`}>
                  <ImageIcon width={13} height={13} />
                  <Roll value={shelf.length} />
                </span>
                {filesOn && files.length > 0 && (
                  <span className="count">
                    <FileIcon width={13} height={13} />
                    <Roll value={files.length} />
                  </span>
                )}
                <span className={`count${flash === "clipboard" ? " hot" : ""}`}>
                  <ClipIcon width={13} height={13} />
                  <Roll value={texts.length} />
                </span>
              </motion.div>
            )}
          </AnimatePresence>
        </motion.div>
      </div>
    </>
  );
}
