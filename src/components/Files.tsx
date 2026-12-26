import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { startDrag } from "@crabnebula/tauri-plugin-drag";
import { AnimatePresence, motion } from "motion/react";
import { ROW } from "../lib/anim";
import { api, errorText, sizeText, timeAgo, type FileEntry } from "../lib/api";
import { CloseIcon, FolderIcon, ProjectIcon } from "./Icons";
import { SendToProject } from "./SendToProject";

const DRAG_THRESHOLD = 5;

interface Props {
  entries: FileEntry[];
  /** A file is being dragged over the notch: show where it will go. */
  dropping: boolean;
  /** Picture shown under the cursor while files are dragged out. */
  icon: string;
  onError: (message: string) => void;
  /** A short message that something was done. */
  onNotice: (message: string) => void;
}

/** "PDF" for the badge; folders and names without an extension get none. */
function extension(entry: FileEntry): string {
  if (entry.isDir) return "";
  const dot = entry.name.lastIndexOf(".");
  return dot > 0 ? entry.name.slice(dot + 1, dot + 5).toUpperCase() : "";
}

/** Folder of a path, for the second line. */
function folder(path: string): string {
  const cut = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return cut > 0 ? path.slice(0, cut) : path;
}

export function Files({ entries, dropping, icon, onError, onNotice }: Props) {
  // The file being sent to a Papka project (as a link).
  const [sending, setSending] = useState<FileEntry | null>(null);
  const press = useRef<{ entry: FileEntry; pointer: number; x: number; y: number } | null>(null);

  // Files may have been moved or deleted since the tab was last looked at.
  useEffect(() => void api.filesRefresh(), []);

  /** Hands the files over to Windows: they leave the notch. */
  const dragOut = async (paths: string[]) => {
    await api.setDragging(true);
    try {
      await startDrag({ item: paths, icon }, () => void api.setDragging(false));
    } catch (e) {
      onError(errorText(e));
    } finally {
      void api.setDragging(false);
    }
  };

  const onPointerDown = (e: ReactPointerEvent, entry: FileEntry) => {
    if (press.current || e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    press.current = { entry, pointer: e.pointerId, x: e.clientX, y: e.clientY };
  };

  const cancelPress = (e: ReactPointerEvent) => {
    if (press.current?.pointer === e.pointerId) press.current = null;
  };

  const onPointerMove = (e: ReactPointerEvent) => {
    const p = press.current;
    if (!p || p.pointer !== e.pointerId) return;
    if (!(e.buttons & 1)) return cancelPress(e);
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < DRAG_THRESHOLD) return;
    press.current = null;
    const file = entries.find((entry) => entry.id === p.entry.id && entry.path === p.entry.path);
    if (!file || file.missing) {
      onError("Файл сейчас недоступен. Проверьте подключение и обновите список.");
      return;
    }
    void dragOut([p.entry.path]);
  };

  const onPointerUp = (e: ReactPointerEvent, entry: FileEntry) => {
    const p = press.current;
    if (!p || p.pointer !== e.pointerId) return;
    press.current = null;
    // A plain click opens the file.
    if (e.button === 0 && p.entry.id === entry.id && p.entry.path === entry.path) {
      void api.filesOpen(entry.id).catch((e) => onError(errorText(e)));
    }
  };

  const placeholder = (
    <AnimatePresence initial={false}>
      {dropping && (
        <motion.div key="drop" className="file-drop" {...ROW}>
          Отпустите — файл ляжет сюда
        </motion.div>
      )}
    </AnimatePresence>
  );

  if (entries.length === 0) {
    if (dropping) return <div className="files-wrap">{placeholder}</div>;
    return (
      <div className="empty">
        <p>Сюда можно положить файлы</p>
        <span>
          Перетащите файл или папку на чёлку и подержите секунду — она раскроется. Отсюда их можно вытащить в любое окно.
          Сами файлы остаются на своих местах.
        </span>
      </div>
    );
  }

  const present = entries.filter((e) => !e.missing);

  return (
    <div className="files-wrap" onPointerMove={onPointerMove} onPointerLeave={cancelPress} onPointerCancel={cancelPress} onPointerUp={cancelPress}>
      {(present.length > 1 || present.length < entries.length) && (
        <div className="files-bar">
          <span className="dim">Доступно {present.length} из {entries.length}</span>
          {present.length < entries.length && (
            <button className="btn" onClick={() => void api.filesRefresh()}>Обновить</button>
          )}
          <span className="push" />
          {present.length > 1 && <button
            className="btn grab"
            title="Вытащить все файлы разом в окно или папку"
            onPointerDown={(e) => {
              if (e.button === 0) void dragOut(present.map((f) => f.path));
            }}
          >
            Тащить все
          </button>}
        </div>
      )}
      <motion.div layoutScroll className="files">
        {placeholder}
        <AnimatePresence initial={false}>
        {entries.map((entry) => (
          <motion.div
            key={entry.id}
            {...ROW}
            className={`file${entry.missing ? " missing" : ""}`}
            role="button"
            tabIndex={-1}
            title={`${entry.path}\nКлик — открыть, потянуть — вытащить в другое окно`}
            onPointerDown={(e) => onPointerDown(e, entry)}
            onPointerUp={(e) => onPointerUp(e, entry)}
          >
            <span className={`file-badge${entry.isDir ? " dir" : ""}`}>{entry.isDir ? <FolderIcon width={14} height={14} /> : extension(entry)}</span>
            <span className="file-main">
              <span className="file-name">{entry.name}</span>
              <span className="file-path">{entry.missing ? "Сейчас недоступен" : folder(entry.path)}</span>
            </span>
            <span className="clip-meta">{entry.isDir || entry.missing ? timeAgo(entry.addedAt) : sizeText(entry.size)}</span>
            <span className="clip-actions">
              {!entry.missing && (
                <button
                  className="icon-btn small"
                  title="Показать в папке"
                  onClick={() => void api.filesReveal(entry.id).catch((e) => onError(errorText(e)))}
                >
                  <FolderIcon width={13} height={13} />
                </button>
              )}
              {!entry.missing && (
                <button className="icon-btn small" title="В проект Papka… (ссылка на файл, сам файл не копируется)" onClick={() => setSending(entry)}>
                  <ProjectIcon width={13} height={13} />
                </button>
              )}
              <button className="icon-btn small" title="Убрать с полки (файл останется на месте)" onClick={() => void api.filesRemove(entry.id)}>
                <CloseIcon width={13} height={13} />
              </button>
            </span>
          </motion.div>
        ))}
        </AnimatePresence>
      </motion.div>
      {sending && (
        <SendToProject
          what={sending.isDir ? "ссылку на папку" : "ссылку на файл"}
          send={(project, caption) => api.papkaSendFile(sending.id, project, caption)}
          onDone={(message) => {
            setSending(null);
            onNotice(message);
          }}
          onClose={() => setSending(null)}
        />
      )}
    </div>
  );
}
