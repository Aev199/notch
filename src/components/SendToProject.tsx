// «В проект…»: picks one of Papka's projects and sends the item there
// with an optional caption. Papka shows it in the project card under
// «Входящие»; it need not be running. Format: Papka's docs/INBOX.md.
import { useEffect, useRef, useState } from "react";
import { api, errorText, type PapkaProject } from "../lib/api";
import { CloseIcon, ProjectIcon } from "./Icons";
import { matchingProjects, initialProject, projectDestination } from "../lib/projectPicker";

interface Props {
  /** What is sent, for the heading: «снимок», «текст», «ссылку на файл». */
  what: string;
  /** Writes the entry; resolves with the project's name. */
  send: (project: string, caption: string) => Promise<string>;
  onDone: (message: string) => void;
  onClose: () => void;
}

export function SendToProject({ what, send, onDone, onClose }: Props) {
  const [projects, setProjects] = useState<PapkaProject[] | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const [caption, setCaption] = useState("");
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const captionField = useRef<HTMLInputElement>(null);
  const sending = useRef(false);

  useEffect(() => {
    api
      .papkaProjects()
      .then((list) => {
        setProjects(list.projects);
        setActive(list.active ?? null);
        setChosen(initialProject(list.projects, list.last, list.active));
        captionField.current?.focus();
      })
      .catch((e) => setError(errorText(e)));
  }, []);

  const shown = matchingProjects(projects ?? [], filter);
  const target = projects?.find((p) => p.id === chosen);

  const submit = async (id = chosen) => {
    if (!id || sending.current || !projects?.some(p => p.id === id)) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const name = await send(id, caption.trim());
      onDone(`Отправлено в «${name}»`);
    } catch (e) {
      setError(errorText(e));
      sending.current = false;
      setBusy(false);
    }
  };

  // The caption field took the keyboard (in the island that is input mode):
  // closing the panel, by Esc, ✕ or a send, gives it back.
  useEffect(() => () => void api.endInput(), []);

  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      // Only this panel closes, not the island or the capture.
      e.stopPropagation();
      e.preventDefault();
      if (!sending.current) onClose();
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing && !(e.target instanceof HTMLButtonElement)) {
      e.stopPropagation();
      e.preventDefault();
      void submit();
    }
  };

  return (
    <div className="papka-send" onPointerDown={(e) => e.stopPropagation()} onKeyDown={keys}>
      <div className="papka-head">
        <span className="papka-heading"><ProjectIcon /> В проект: {what}</span>
        <button className="icon-btn small" title="Закрыть (Esc)" aria-label="Закрыть" disabled={busy} onClick={onClose}>
          <CloseIcon width={13} height={13} />
        </button>
      </div>
      {projects === null && !error && <p className="dim">Читаю список проектов…</p>}
      {projects && projects.length === 0 && <p className="dim">В Papka пока нет проектов: создайте проект в её боковой панели.</p>}
      {projects && projects.length > 1 && (
        <input className="papka-filter" value={filter} placeholder="Название или путь проекта" aria-label="Найти проект" disabled={busy} spellCheck={false} onChange={(e) => setFilter(e.target.value)} />
      )}
      {projects && projects.length > 0 && (
        <div className="papka-list">
          {shown.map((p) => (
            <button
              key={p.id}
              className={`papka-project${p.id === chosen ? " active" : ""}`}
              title={`${p.id === active ? 'Активный проект Papka · ' : ''}Входящие: ${p.inbox}`}
              aria-pressed={p.id === chosen}
              disabled={busy}
              onClick={() => setChosen(p.id)}
              onDoubleClick={() => {
                setChosen(p.id);
                void submit(p.id);
              }}
            >
              {p.id === active ? '● ' : ''}{p.name}
            </button>
          ))}
          {shown.length === 0 && <span className="dim">ничего не найдено</span>}
        </div>
      )}
      <input
        ref={captionField}
        className="papka-caption"
        value={caption}
        placeholder="Подпись: зачем сохранено (можно пусто)"
        aria-label="Подпись записи" disabled={busy}
        spellCheck={false}
        maxLength={500}
        onChange={(e) => setCaption(e.target.value)}
      />
      <div className="papka-foot">
        <span className={error ? "error" : "dim"} title={target?.inbox} role={error ? "alert" : "status"}>
          {error ?? (target ? projectDestination(target) : "")}
        </span>
        <button className="btn primary" disabled={!chosen || busy} onClick={() => void submit()}>
          {busy ? "Отправляю…" : "Отправить"}
        </button>
      </div>
    </div>
  );
}
