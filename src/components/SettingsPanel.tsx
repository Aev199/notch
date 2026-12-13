import { useEffect, useState } from "react";
import { api, errorText, type Provider, type Settings } from "../lib/api";
import { Updates } from "./Updates";

interface Props {
  settings: Settings;
  hotkeyIssue: string | null;
  autostart: boolean;
  dataDir: string;
  onSaved: (s: Settings) => void;
  onAutostart: (enabled: boolean) => void;
}

const PROVIDERS: { id: Provider; name: string }[] = [
  { id: "offline", name: "Офлайн (встроенный, без сети)" },
  { id: "google", name: "Google (нужен интернет)" },
  { id: "deepl", name: "DeepL API" },
  { id: "llm", name: "Локальная модель" },
];

const LIMITS = {
  shelfLimit: { label: "Скриншотов на полке", min: 1, max: 100 },
  textLimit: { label: "Текстов в истории", min: 5, max: 100 },
  idleSeconds: { label: "Через, секунд", min: 1, max: 600 },
} as const;
type Limit = keyof typeof LIMITS;

function validLimit(key: Limit, value: number) {
  const { min, max } = LIMITS[key];
  return Number.isInteger(value) && value >= min && value <= max;
}

export function SettingsPanel({ settings, hotkeyIssue, autostart, dataDir, onSaved, onAutostart }: Props) {
  const [draft, setDraft] = useState(settings);
  const [saving, setSaving] = useState(false);
  const [retryHistory, setRetryHistory] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => setDraft(settings), [settings]);

  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setStatus(null);
  };

  // Empty numeric input is not zero: clamping zero to one would prune
  // nearly the entire shelf. Keep blanks editable, never submit them.
  const values = !draft.idleThin && !validLimit("idleSeconds", draft.idleSeconds)
    ? { ...draft, idleSeconds: settings.idleSeconds }
    : draft;
  const invalid = (Object.keys(LIMITS) as Limit[]).find((key) => !validLimit(key, values[key]));
  const issue = invalid && LIMITS[invalid];
  let feedback = status;
  if (issue) {
    feedback = { ok: false, text: `${issue.label}: целое число от ${issue.min} до ${issue.max}` };
  } else if (hotkeyIssue && !saving && (!status || status.ok)) {
    feedback = { ok: false, text: `${status?.ok ? "Сохранено. " : ""}Неактивно: ${hotkeyIssue}` };
  }
  const changed = retryHistory || JSON.stringify(values) !== JSON.stringify(settings);

  const save = async () => {
    if (!changed || invalid || saving) return;
    setSaving(true);
    setStatus(null);
    try {
      const { settings: saved, warning } = await api.saveSettings(values);
      onSaved(saved);
      setRetryHistory(!!warning);
      setStatus(warning ? { ok: false, text: `Настройки сохранены. ${warning}` } : { ok: true, text: "Сохранено" });
    } catch (e) {
      setStatus({ ok: false, text: errorText(e) });
    } finally {
      setSaving(false);
    }
  };

  const toggleAutostart = async (enabled: boolean) => {
    try {
      onAutostart(await api.setAutostart(enabled));
    } catch (e) {
      setStatus({ ok: false, text: errorText(e) });
    }
  };

  const numberRow = (key: Limit) => {
    const { label, min, max } = LIMITS[key];
    return (
      <label className="row">
        <span>{label}</span>
        <input
          type="number"
          min={min}
          max={max}
          value={Number.isNaN(draft[key]) ? "" : draft[key]}
          aria-invalid={!validLimit(key, draft[key])}
          aria-describedby={invalid === key ? "settings-feedback" : undefined}
          onChange={(e) => set(key, e.currentTarget.valueAsNumber)}
        />
      </label>
    );
  };

  const fields = (
    <fieldset className="settings" disabled={saving}>
      <Updates onError={(m) => setStatus({ ok: false, text: m })} />

      <section>
        <h3>Переводчик</h3>
        <label className="row">
          <span>Сервис</span>
          <select value={draft.provider} onChange={(e) => set("provider", e.target.value as Provider)}>
            {PROVIDERS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {draft.provider === "deepl" && (
          <label className="row">
            <span>Ключ DeepL</span>
            <input type="password" value={draft.deeplKey} placeholder="xxxx:fx" onChange={(e) => set("deeplKey", e.target.value)} />
          </label>
        )}
        {draft.provider === "llm" && (
          <>
            <label className="row">
              <span>Адрес</span>
              <input value={draft.llmUrl} onChange={(e) => set("llmUrl", e.target.value)} />
            </label>
            <label className="row">
              <span>Модель</span>
              <input value={draft.llmModel} onChange={(e) => set("llmModel", e.target.value)} />
            </label>
            <label className="row">
              <span>Ключ (если нужен)</span>
              <input type="password" value={draft.llmKey} onChange={(e) => set("llmKey", e.target.value)} />
            </label>
          </>
        )}
        <label className="row">
          <span>Горячая клавиша</span>
          <input value={draft.hotkey} placeholder="Ctrl+Alt+T" onChange={(e) => set("hotkey", e.target.value)} />
        </label>
        <p className="hint">Переводит текст из буфера и ставит курсор в поле перевода.</p>
        <label className="check">
          <input type="checkbox" checked={draft.doubleCopyTranslate} onChange={(e) => set("doubleCopyTranslate", e.target.checked)} />
          <span>Переводить по двойному Ctrl+C</span>
        </label>
      </section>

      <section>
        <h3>Буфер и полка</h3>
        <label className="check">
          <input type="checkbox" checked={draft.capturePrintscreen} onChange={(e) => set("capturePrintscreen", e.target.checked)} />
          <span>Открывать снимок экрана Notch по PrintScreen</span>
        </label>
        <p className="hint">Выключите, если пользуетесь другой программой для скриншотов.</p>
        <label className="check">
          <input type="checkbox" checked={draft.captureImages} onChange={(e) => set("captureImages", e.target.checked)} />
          <span>Складывать скриншоты из буфера на полку</span>
        </label>
        <label className="check">
          <input type="checkbox" checked={draft.filesShelf} onChange={(e) => set("filesShelf", e.target.checked)} />
          <span>Вкладка «Файлы»: файлы, перетащенные на чёлку, ждут там</span>
        </label>
        <label className="row">
          <span>Клавиша истории</span>
          <input value={draft.historyHotkey} placeholder="Ctrl+Alt+B" onChange={(e) => set("historyHotkey", e.target.value)} />
        </label>
        <p className="hint">Открывает «Буфер» с курсором в поиске: стрелки выбирают, Enter вставляет. Пусто — выключено.</p>
        {numberRow("shelfLimit")}
        {numberRow("textLimit")}
        <label className="check">
          <input type="checkbox" checked={draft.persistTextHistory} onChange={(e) => set("persistTextHistory", e.target.checked)} />
          <span>Хранить историю текста между запусками (в файле рядом с программой)</span>
        </label>
      </section>

      <section>
        <h3>Поведение</h3>
        <label className="check">
          <input type="checkbox" checked={draft.animations} onChange={(e) => set("animations", e.target.checked)} />
          <span>Анимации интерфейса</span>
        </label>
        <p className="hint">Плавные переходы в чёлке, редакторе и снимке экрана. Работают и при системной настройке «уменьшение движения».</p>
        <label className="check">
          <input type="checkbox" checked={draft.idleThin} onChange={(e) => set("idleThin", e.target.checked)} />
          <span>Сворачивать в тонкую полосу при бездействии</span>
        </label>
        {draft.idleThin && numberRow("idleSeconds")}
        <label className="check">
          <input type="checkbox" checked={draft.followCursor} onChange={(e) => set("followCursor", e.target.checked)} />
          <span>Показывать на том мониторе, где курсор (иначе — на основном)</span>
        </label>
        <label className="check">
          <input type="checkbox" checked={draft.hideInFullscreen} onChange={(e) => set("hideInFullscreen", e.target.checked)} />
          <span>Прятать совсем в эксклюзивном полноэкранном режиме игр и презентаций</span>
        </label>
        <label className="check">
          <input type="checkbox" checked={autostart} onChange={(e) => void toggleAutostart(e.target.checked)} />
          <span>Запускать вместе с Windows</span>
        </label>
        <label className="check">
          <input type="checkbox" checked={draft.autoUpdate} onChange={(e) => set("autoUpdate", e.target.checked)} />
          <span>Проверять обновления раз в день (и «Загрузки» раз в час)</span>
        </label>
      </section>
    </fieldset>
  );

  return (
    <div className="settings-panel" aria-busy={saving}>
      {fields}
      <div className="settings-foot">
        <button className="btn primary" disabled={!changed || !!invalid || saving} onClick={() => void save()}>
          {saving ? "Сохраняю…" : "Сохранить"}
        </button>
        {feedback && (
          <span id="settings-feedback" className={feedback.ok ? "ok" : "error"} role={feedback.ok ? "status" : "alert"} title={feedback.text}>
            {feedback.text}
          </span>
        )}
        <span className="push" />
        <button className="btn" title={dataDir} onClick={() => void api.openDataFolder()}>
          Папка
        </button>
        <button className="btn danger" onClick={() => void api.quit()}>
          Выход
        </button>
      </div>
    </div>
  );
}
