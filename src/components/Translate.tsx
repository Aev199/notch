import { useLayoutEffect, useRef, useState } from "react";
import { api, direction, errorText, type Provider, type Translation } from "../lib/api";
import { translate } from "../lib/translate";
import { isSuperseded } from "../lib/offline";
import { CheckIcon, CopyIcon, InsertIcon, PasteIcon } from "./Icons";

export interface Incoming {
  text: string;
  seq: number;
  focus: boolean;
}

interface Props {
  /** Text pushed by the backend (double Ctrl+C, hotkey); `seq` tells requests apart. */
  incoming: Incoming | null;
  provider: Provider;
  providerName: string;
}

const AUTO_DELAY_MS = 500;

// Survives switching tabs (the component unmounts) within one session.
const memory = { source: "", result: null as Translation | null, handledSeq: 0 };

export function Translate({ incoming, provider, providerName }: Props) {
  const [source, setSource] = useState(memory.source);
  const [reply, setResult] = useState<Translation | null>(memory.result);
  const result = reply?.provider === provider ? reply : null;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [clipboardError, setClipboardError] = useState<string | null>(null);
  const request = useRef(0);
  const clipboardRead = useRef(0);
  const timer = useRef<number>();
  const field = useRef<HTMLTextAreaElement>(null);

  // Keep the previous preview while waiting, but never copy it, paste it
  // or restore it for a different source after changing tabs.
  const current = busy ? null : result;
  memory.source = source;
  memory.result = current;

  const run = (text: string, delay = 0) => {
    window.clearTimeout(timer.current);
    // Invalidate the previous reply immediately, including the debounce
    // interval and the case where the field has been cleared.
    const id = ++request.current;
    clipboardRead.current++;
    const trimmed = text.trim();
    setBusy(!!trimmed);
    setCopied(false);
    setClipboardError(null);
    setError(null);
    if (!trimmed) {
      setResult(null);
      return;
    }
    const start = async () => {
      try {
        const t = await translate(trimmed, provider);
        if (id === request.current) setResult(t);
      } catch (e) {
        if (id === request.current) {
          setResult(null);
          if (!isSuperseded(e)) setError(errorText(e));
        }
      } finally {
        if (id === request.current) setBusy(false);
      }
    };
    if (delay) timer.current = window.setTimeout(start, delay);
    else void start();
  };

  // A request from the backend: fill the field, translate, maybe take the caret.
  useLayoutEffect(() => {
    if (!incoming || incoming.seq === memory.handledSeq) return;
    memory.handledSeq = incoming.seq;
    clipboardRead.current++;
    // A private, empty or unavailable clipboard is only a focus request.
    // Restore the draft without sending it to the translation provider.
    const supplied = !!incoming.text.trim();
    const text = supplied ? incoming.text : source;
    if (text !== source) setSource(text);
    if (incoming.focus) {
      const el = field.current;
      if (el) {
        el.value = text;
        el.focus();
        // Everything selected: typing replaces the text, arrows keep it.
        el.select();
      }
    }
    if (supplied && (text !== source || !current)) run(text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming?.seq]);

  useLayoutEffect(() => () => {
    window.clearTimeout(timer.current);
    clipboardRead.current++;
    request.current++;
  }, []);

  const onType = (value: string) => {
    setSource(value);
    run(value, AUTO_DELAY_MS);
  };

  const paste = async () => {
    // Ignore a late read after typing, switching tabs or a newer paste.
    // In particular it must not start an unsolicited online translation.
    const id = ++clipboardRead.current;
    const text = await api.clipboardText().catch(() => null);
    if (id !== clipboardRead.current) return;
    if (!text) {
      setClipboardError("В буфере нет доступного текста");
      return;
    }
    setSource(text);
    run(text);
  };

  const transfer = async (action: "copy" | "paste") => {
    if (!current) return;
    const id = request.current;
    setCopied(false);
    try {
      if (action === "copy") await api.copyText(current.text);
      else await api.pasteText(current.text);
      if (id !== request.current) return;
      setClipboardError(null);
      if (action === "copy") {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      }
    } catch {
      if (id !== request.current) return;
      const verb = action === "copy" ? "скопировать" : "вставить";
      setClipboardError(`Не удалось ${verb} перевод. Повторите попытку.`);
    }
  };

  const [from, to] = current ? [current.from, current.to] : direction(source);

  return (
    <div className="translate">
      <div className="pane">
        <div className="pane-head">
          <span className="lang">
            {from.toUpperCase()} <span className="arrow">→</span> {to.toUpperCase()}
          </span>
          <span className="dim">{providerName}</span>
          <button className="icon-btn small push" title="Вставить из буфера" onClick={() => void paste()}>
            <PasteIcon width={14} height={14} />
          </button>
        </div>
        <textarea
          ref={field}
          value={source}
          placeholder="Текст. Или Ctrl+C дважды в любой программе"
          spellCheck={false}
          onChange={(e) => onType(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              run(source);
            }
          }}
        />
      </div>
      <div className={`pane result${busy ? " busy" : ""}`}>
        <div className="pane-head">
          <span className="lang">{to.toUpperCase()}</span>
          {busy && <span className="spinner" aria-label="перевожу" />}
          <button
            className="icon-btn small push"
            title="Вставить перевод туда, где стоит курсор"
            disabled={!current}
            onClick={() => void transfer("paste")}
          >
            <InsertIcon width={14} height={14} />
          </button>
          <button
            className="icon-btn small"
            title="Скопировать перевод"
            disabled={!current}
            onClick={() => void transfer("copy")}
          >
            {copied ? <CheckIcon className="pop" width={14} height={14} /> : <CopyIcon width={14} height={14} />}
          </button>
        </div>
        <div
          className={`result-text${error ? " error" : ""}${current ? " clickable" : ""}`}
          title={current ? "Клик — скопировать" : undefined}
          onClick={() => void transfer("copy")}
        >
          {/* A new result (or error) fades in; while busy the old one pales. */}
          <span key={error ?? result?.text ?? ""} className="swap">
            {error ?? result?.text ?? <span className="dim">Перевод</span>}
          </span>
        </div>
        {clipboardError && <small role="alert" className="error">{clipboardError}</small>}
      </div>
    </div>
  );
}
