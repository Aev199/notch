// The capture window: a frozen picture of one monitor, covering that monitor.
// The user drags out an area, draws on it with the editor's tools, and sends
// it to the shelf and the clipboard — or reads the text in it. Marks and the
// area live in image pixels and are drawn by the editor's renderer, so the
// result is exactly what was on screen.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { api, errorText, on, type PapkaProject } from "../lib/api";
import { framesPresented } from "../lib/frames";
import { animationsOn } from "../lib/motion";
import { COLORS, DEFAULT_FONT, DEFAULT_WIDTH, render, textPx, unitOf, type Box, type Pt, type Shape } from "../editor/draw";
import { ToolIcon } from "../editor/icons";
import { extendMark, isTiny, MARK_TOOLS, nextFont, nextWidth, startMark, textMark, type MarkTool } from "../editor/marks";
import { ToolOptions } from "../editor/ToolOptions";
import { CheckIcon, CloseIcon, ProjectIcon } from "../components/Icons";
import { SendToProject } from "../components/SendToProject";
import { clampBox, moveBox, resizeBox, HANDLES, type Handle } from "./geometry";
import "./capture.css";

/** "select" moves and resizes the area; the rest are the editor's marks. */
type Tool = "select" | MarkTool;

const TOOLS: { id: Tool; key: string; title: string }[] = [
  { id: "select", key: "V", title: "Двигать область" },
  ...MARK_TOOLS,
];

type Drag = { pointerId: number } & (
  | { kind: "new"; start: Pt }
  | { kind: "move"; start: Pt; orig: Box }
  | { kind: "resize"; handle: Handle; orig: Box }
  | { kind: "draw" }
);

const GAP = 8;
/** Where the notch's capsule sits: the top centre, its middle this low (CSS px). */
const CAPSULE_Y = 16;
const CAPSULE_W = 140;

export function Capture() {
  const [img, setImg] = useState<ImageBitmap | null>(null);
  const [sel, setSel] = useState<Box | null>(null);
  const [shapes, setShapes] = useState<Shape[]>([]);
  const [redo, setRedo] = useState<Shape[]>([]);
  const [tool, setTool] = useState<Tool>("select");
  const [color, setColor] = useState(COLORS[0]);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [font, setFont] = useState(DEFAULT_FONT);
  const [text, setText] = useState<{ at: Pt; value: string } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  // A committed write must never be repeated, even when hiding the window fails.
  const [retry, setRetry] = useState<{ copyId: string } | "close" | "sent" | null>(null);
  // «В проект…» is open under the bar.
  const [papka, setPapka] = useState(false);
  const [view, setView] = useState({ w: window.innerWidth, h: window.innerHeight });
  const [bar, setBar] = useState({ w: 0, h: 0 });
  // «Готово»: the picture is flying into the notch, the rest steps aside.
  const [flying, setFlying] = useState(false);

  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  // The dimming with a hole for the area, moved directly during a drag.
  const hole = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const textField = useRef<HTMLTextAreaElement>(null);
  const drag = useRef<Drag | null>(null);
  const draft = useRef<Shape | null>(null);
  const live = useRef<Box | null>(null);
  const frame = useRef(0);
  // A new picture was drawn and waits to be shown.
  const pendingShow = useRef(false);
  const loadSeq = useRef(0);
  // Reused webview: reject repeated closes, and never let an old OCR/PNG
  // completion close a newer capture or put its result on the clipboard.
  const closing = useRef(true);
  // A resize may commit a render with the old image before setImg lands.
  // Free its ~33 MB at 4K only when React actually replaces it (or unmounts).
  useLayoutEffect(() => () => img?.close(), [img]);

  const unit = img ? unitOf(img.width, img.height) : 1;
  /** Image pixels per CSS pixel. */
  const k = img ? img.width / view.w : 1;

  // ---- loading -----------------------------------------------------------
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    closing.current = true;
    try {
      const raw = new Uint8Array(await api.captureImage());
      const header = new DataView(raw.buffer, raw.byteOffset, 8);
      const w = header.getUint32(0, true);
      const h = header.getUint32(4, true);
      const pixels = new ImageData(new Uint8ClampedArray(raw.buffer, raw.byteOffset + 8, w * h * 4), w, h);
      const bitmap = await createImageBitmap(pixels);
      if (seq !== loadSeq.current) {
        bitmap.close();
        return;
      }
      drag.current = null;
      draft.current = null;
      live.current = null;
      pendingShow.current = true;
      closing.current = false;
      setSel(null);
      setShapes([]);
      setRedo([]);
      setTool("select");
      setText(null);
      setStatus(null);
      setRetry(null);
      setBusy(false);
      setDragging(false);
      setFlying(false);
      setPapka(false);
      root.current?.querySelectorAll(".cap-fly").forEach((el) => el.remove());
      setView({ w: window.innerWidth, h: window.innerHeight });
      setImg(bitmap);
    } catch {
      // Nothing to show: let the next PrintScreen start afresh.
      if (seq === loadSeq.current) void api.captureClose();
    }
  }, []);

  useEffect(() => {
    void load();
    const unlisten = on<null>("capture-open", () => void load());
    const onResize = () => setView({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => {
      ++loadSeq.current;
      cancelAnimationFrame(frame.current);
      void unlisten.then((off) => off());
      window.removeEventListener("resize", onResize);
    };
  }, [load]);

  // ---- drawing -----------------------------------------------------------
  const draw = useCallback(() => {
    if (!img || !canvas.current) return;
    const d = draft.current;
    // The canvas holds the screen and the marks; the dimming and the frame
    // are a layer above it, so they can fade.
    // Flying: the marks left with the picture; what stays looks like the
    // live screen.
    render(canvas.current, img, flying ? [] : d ? [...shapes, d] : shapes, null, unit);
    const el = hole.current;
    if (el) {
      const a = live.current;
      const scale = img.width / window.innerWidth;
      el.style.left = `${a ? a.x / scale : 0}px`;
      el.style.top = `${a ? a.y / scale : 0}px`;
      el.style.width = `${a ? a.w / scale : 0}px`;
      el.style.height = `${a ? a.h / scale : 0}px`;
      el.classList.toggle("framed", !!a);
    }
  }, [img, shapes, unit, flying]);

  // The newest `draw`: a frame queued during a drag must not paint with the
  // marks of an older render (the finished mark would vanish until the next
  // redraw).
  const drawLatest = useRef(draw);
  drawLatest.current = draw;

  /** During a drag: at most one redraw per frame. */
  const schedule = () => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => drawLatest.current());
  };

  useLayoutEffect(() => {
    cancelAnimationFrame(frame.current);
    live.current = sel;
    draw();
  }, [draw, sel]);

  // A new picture is on the canvas: once it has really been presented, the
  // (cloaked) window may appear — never with the previous capture in it.
  useEffect(() => {
    if (!img || !pendingShow.current) return;
    pendingShow.current = false;
    const controller = new AbortController();
    const seq = loadSeq.current;
    void framesPresented(2_000, 3, { requireFrames: true, signal: controller.signal })
      .then(() => seq === loadSeq.current && !closing.current ? api.captureShow() : undefined)
      .catch(() => {
        if (!controller.signal.aborted && seq === loadSeq.current) void api.captureClose();
      });
    return () => controller.abort();
  }, [img]);

  // ---- marks -------------------------------------------------------------
  const add = (s: Shape) => {
    setShapes((list) => [...list, s]);
    setRedo([]);
  };
  const undo = () => {
    const last = shapes[shapes.length - 1];
    if (!last) return;
    setShapes(shapes.slice(0, -1));
    setRedo((r) => [last, ...r]);
  };
  const redoOne = () => {
    const next = redo[0];
    if (!next) return;
    setShapes([...shapes, next]);
    setRedo(redo.slice(1));
  };

  const commitText = () => {
    const mark = text && textMark(text.value, text.at, color, font);
    if (mark) add(mark);
    setText(null);
  };

  // ---- pointer -----------------------------------------------------------
  const toImage = (e: { clientX: number; clientY: number }): Pt => [e.clientX * k, e.clientY * k];
  const inside = (b: Box, p: Pt) => p[0] >= b.x && p[0] <= b.x + b.w && p[1] >= b.y && p[1] <= b.y + b.h;

  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0 || !img || busy || retry || drag.current) return;
    if (text) {
      commitText();
      return;
    }
    const p = toImage(e);
    const area = live.current;
    if (!area || tool === "select") {
      drag.current = area && inside(area, p)
        ? { kind: "move", pointerId: e.pointerId, start: p, orig: area }
        : { kind: "new", pointerId: e.pointerId, start: p };
    } else if (tool === "text") {
      // The new text field takes the focus, not the page.
      e.preventDefault();
      setText({ at: p, value: "" });
      return;
    } else if (tool === "step") {
      add(startMark("step", p, color, width, shapes)!);
      return;
    } else {
      drag.current = { kind: "draw", pointerId: e.pointerId };
      draft.current = startMark(tool, p, color, width, shapes);
    }
    root.current?.setPointerCapture(e.pointerId);
    setDragging(true);
  };

  const startResize = (e: ReactPointerEvent, handle: Handle) => {
    if (e.button !== 0 || !live.current || busy || drag.current) return;
    e.stopPropagation();
    if (text) commitText();
    drag.current = { kind: "resize", pointerId: e.pointerId, handle, orig: live.current };
    root.current?.setPointerCapture(e.pointerId);
    setDragging(true);
  };

  const onPointerMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId || !img) return;
    const p = toImage(e);
    if (d.kind === "draw") {
      if (draft.current) extendMark(draft.current, p, e.shiftKey);
    } else if (d.kind === "new") {
      live.current = clampBox({ x: d.start[0], y: d.start[1], w: p[0] - d.start[0], h: p[1] - d.start[1] }, img.width, img.height);
    } else if (d.kind === "move") {
      live.current = moveBox(d.orig, p[0] - d.start[0], p[1] - d.start[1], img.width, img.height);
    } else {
      live.current = resizeBox(d.orig, d.handle, p, img.width, img.height);
    }
    schedule();
  };

  const onPointerEnd = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    drag.current = null;
    cancelAnimationFrame(frame.current);
    setDragging(false);
    if (e.type !== "pointerup") {
      // Lost capture / OS interruption is not an accepted area or mark.
      draft.current = null;
      live.current = sel;
      draw();
      return;
    }
    if (d.kind === "draw") {
      const s = draft.current;
      draft.current = null;
      if (s && !isTiny(s)) add(s);
      else draw();
      return;
    }
    // A click without a drag is not an area.
    const area = live.current;
    const next = area && area.w >= 4 && area.h >= 4 ? area : d.kind === "new" ? null : sel;
    live.current = next;
    setSel(next);
    draw();
    // A fresh area: ready to draw on it right away.
    if (d.kind === "new" && next && !sel) setTool("arrow");
  };

  // ---- output ------------------------------------------------------------
  /** The area (the whole screen without one) with `marks` on it. */
  const picture = (marks: Shape[]): HTMLCanvasElement => {
    if (!img) throw new Error("снимок не загружен");
    const a = sel ?? { x: 0, y: 0, w: img.width, h: img.height };
    const crop: Shape = { t: "crop", a: [a.x, a.y], b: [a.x + a.w, a.y + a.h] };
    const out = document.createElement("canvas");
    render(out, img, [...marks, crop], null, unit);
    return out;
  };

  const pngOf = async (out: HTMLCanvasElement): Promise<Uint8Array> => {
    const blob = await new Promise<Blob | null>((ok) => out.toBlob(ok, "image/png"));
    if (!blob) throw new Error("не удалось собрать PNG");
    return new Uint8Array(await blob.arrayBuffer());
  };

  const exportPng = (marks: Shape[]) => pngOf(picture(marks));

  /**
   * The finished picture shrinks from its place into the notch at the top
   * centre, while the dimming and the tools step aside.
   */
  const flyToNotch = async (out: HTMLCanvasElement) => {
    if (!img || !animationsOn() || !root.current) return;
    const a = sel ?? { x: 0, y: 0, w: img.width, h: img.height };
    const box = { x: a.x / k, y: a.y / k, w: a.w / k, h: a.h / k };
    out.className = "cap-fly";
    Object.assign(out.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` });
    root.current.append(out);
    setFlying(true);
    const scale = Math.min(1, CAPSULE_W / box.w, (CAPSULE_W * 0.6) / box.h);
    const dx = view.w / 2 - (box.x + box.w / 2);
    const dy = CAPSULE_Y - (box.y + box.h / 2);
    const animation = out.animate(
      [
        { transform: "translate(0, 0) scale(1)", opacity: 1, borderRadius: "0px" },
        { opacity: 1, offset: 0.7 },
        { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, opacity: 0, borderRadius: `${12 / scale}px` },
      ],
      { duration: 300, easing: "cubic-bezier(0.4, 0, 0.2, 1)", fill: "forwards" },
    );
    // A suspended WebView timeline can leave finished pending indefinitely.
    // The screenshot is already committed. Never hold the desktop for it.
    let timer: number | undefined;
    try {
      await Promise.race([
        animation.finished,
        new Promise<void>((resolve) => { timer = window.setTimeout(resolve, 750); }),
      ]);
    } finally {
      window.clearTimeout(timer);
      animation.cancel();
    }
  };

  const run = async (job: (current: () => boolean) => Promise<void>) => {
    if (busy || !img || closing.current || drag.current) return;
    const seq = loadSeq.current;
    setBusy(true);
    setStatus(null);
    try {
      await job(() => seq === loadSeq.current);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      closing.current = false;
      setStatus(errorText(e));
      setBusy(false);
    }
  };

  const closeCopied = async (current: () => boolean) => {
    if (!current()) return;
    try {
      await api.captureClose();
    } catch (error) {
      if (current()) {
        setFlying(false);
        setRetry("close");
      }
      throw error;
    }
  };

  /** Never animate success or hide the only editable copy before the write. */
  const done = () =>
    run(async (current) => {
      if (retry) {
        closing.current = true;
        if (retry === "sent") {
          await api.captureClose();
          return;
        }
        if (retry !== "close") await api.shelfCopy(retry.copyId);
        await closeCopied(current);
        return;
      }
      const typed = text && textMark(text.value, text.at, color, font);
      const out = picture(typed ? [...shapes, typed] : shapes);
      const png = await pngOf(out);
      if (!current()) return;
      closing.current = true;
      const pendingCopy = await invoke<string | null>("editor_result", png, {
        headers: { "x-notch-action": "save", "x-notch-source": "" },
      });
      if (!current()) return;
      setText(null);
      if (pendingCopy) {
        closing.current = false;
        setRetry({ copyId: pendingCopy });
        setBusy(false);
        return;
      }
      // The shelf and clipboard are committed. A cancelled animation must
      // not turn a successful save into an invitation to save again.
      try {
        await flyToNotch(out).catch(() => {});
        await closeCopied(current);
      } finally {
        out.remove();
      }
    });

  /** «В проект…»: the picture as «Готово» would make it, into a Papka
   *  project's inbox. The backend closes the window once it is written. */
  const sendToProject = async (project: PapkaProject, caption: string) => {
    // Busy like «Готово»: no second way out while this one is on its way.
    if (drag.current) throw new Error("Завершите выделение области");
    if (closing.current || busy) throw new Error("Снимок уже закрывается");
    const seq = loadSeq.current;
    setBusy(true);
    try {
      const typed = text && textMark(text.value, text.at, color, font);
      const png = await exportPng(typed ? [...shapes, typed] : shapes);
      if (seq !== loadSeq.current) throw new Error("Отправка отменена");
      closing.current = true;
      const receipt = await api.papkaSendCapture(png, project, caption);
      if (seq !== loadSeq.current) throw new Error("Снимок сменился");
      if (receipt.closeError !== null) {
        setPapka(false);
        setStatus(receipt.closeError);
        setRetry("sent");
        closing.current = false;
        setBusy(false);
      }
      return receipt.name;
    } catch (e) {
      if (seq !== loadSeq.current) throw e;
      closing.current = false;
      setBusy(false);
      throw e;
    }
  };

  /** Reads the text in the area; `translate` sends it to the translator. */
  const readText = (translate: boolean) =>
    run(async (current) => {
      const png = await exportPng([]);
      if (!current()) return;
      const { text: found } = await api.ocrPng(png);
      if (!current()) return;
      closing.current = true;
      await api.captureText(found, translate);
    });

  const cancel = () => {
    if (closing.current) return;
    closing.current = true;
    const seq = ++loadSeq.current;
    void api.captureClose().catch((e) => {
      if (seq !== loadSeq.current) return;
      closing.current = false;
      setBusy(false);
      setStatus(errorText(e));
    });
  };

  // ---- keyboard ----------------------------------------------------------
  const keys = useRef({ done, cancel, undo, redoOne, img, tool, papka, busy, retry });
  keys.current = { done, cancel, undo, redoOne, img, tool, papka, busy, retry };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      // Until release, sel is still the previous region (or null = full
      // screen). Never let a shortcut export that instead of the live box.
      if ((drag.current || keys.current.busy) && e.key !== "Escape") {
        e.preventDefault();
        return;
      }
      const target = e.target as HTMLElement;
      const { done, cancel, undo, redoOne, img, tool, papka, busy } = keys.current;
      const ctrl = e.ctrlKey || e.metaKey;
      // The picker owns its keyboard, including while projects are loading
      // and focus may still be on its opener. Esc peels off one layer.
      if (papka) {
        if (e.key === "Escape" && !busy) setPapka(false);
        if (e.key === "Escape" || (ctrl && e.code === "KeyS")) e.preventDefault();
        return;
      }
      // Enter activates the focused action, not a second implicit «Готово».
      // Keep editing keys native; the width slider has no Esc of its own.
      if (e.key === "Enter" && target.closest?.("button")) return;
      if (target.closest?.("textarea, select, input") && !(e.key === "Escape" && target.matches('input[type="range"]'))) return;
      if (e.key === "Escape") cancel();
      else if (e.key === "Enter" || (ctrl && (e.code === "KeyC" || e.code === "KeyS"))) void done();
      else if (keys.current.retry) return;
      else if (ctrl && e.code === "KeyZ") (e.shiftKey ? redoOne : undo)();
      else if (ctrl && e.code === "KeyY") redoOne();
      else if (ctrl && e.code === "KeyA" && img) setSel({ x: 0, y: 0, w: img.width, h: img.height });
      else if (!ctrl && !e.altKey && (e.code === "BracketLeft" || e.code === "BracketRight")) {
        const dir = e.code === "BracketRight" ? 1 : -1;
        if (tool === "text") setFont((f) => nextFont(f, dir));
        else setWidth((w) => nextWidth(w, dir));
      } else if (!ctrl && !e.altKey) {
        const t = TOOLS.find((x) => `Key${x.key}` === e.code);
        if (t) setTool(t.id);
        else if (e.code >= "Digit1" && e.code <= "Digit6") setColor(COLORS[Number(e.code.slice(5)) - 1]);
        else return;
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const textOpen = text !== null;
  useLayoutEffect(() => {
    if (textOpen) textField.current?.focus();
  }, [textOpen]);

  // ---- layout of the floating parts (CSS px) -----------------------------
  const area = sel ? { x: sel.x / k, y: sel.y / k, w: sel.w / k, h: sel.h / k } : null;
  // The bar stays mounted while there is an area (it rises in once) and only
  // steps aside while dragging or flying.
  const showBar = !!area && !retry;
  const barAway = dragging || flying;

  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    setBar((b) => (b.w === w && b.h === h ? b : { w, h }));
  });

  let barLeft = 0;
  let barTop = 0;
  if (area) {
    const right = area.x + area.w;
    const bottom = area.y + area.h;
    // Under the area; above it at the bottom of the screen; inside it when
    // the area fills the screen.
    if (bottom + GAP + bar.h <= view.h) barTop = bottom + GAP;
    // At the lower edge leave room for the size label above the frame.
    else if (area.y - GAP - bar.h >= 0) barTop = Math.max(GAP, area.y - 24 - GAP - bar.h);
    else barTop = Math.max(GAP, bottom - GAP - bar.h);
    barLeft = Math.max(GAP, Math.min(right - bar.w, view.w - bar.w - GAP));
  }
  const labelTop = area && area.y >= 26 ? area.y - 24 : (area?.y ?? 0) + 6;
  // Near the right edge anchor by the far side, so even the label of a
  // tiny selection fits without guessing the exact width of its digits.
  const labelEdge = area && area.x > view.w - 112
    ? { right: Math.max(GAP, view.w - area.x - area.w) }
    : { left: Math.max(GAP, (area?.x ?? 0) + (area && area.y >= 26 ? 0 : 6)) };

  return (
    <div
      ref={root}
      className={`capture tool-${tool}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onLostPointerCapture={onPointerEnd}
    >
      <canvas ref={canvas} className="cap-canvas" />
      <div className={`cap-dim${flying ? " away" : ""}`}>
        <div ref={hole} className="cap-hole" />
      </div>

      {!area && !dragging && img && !flying && !retry && (
        <div className="cap-hint">Выделите область · Enter — весь экран · Esc — отмена</div>
      )}

      {area && !dragging && !flying && !retry && (
        <div
          className={`cap-area${tool === "select" ? " movable" : ""}`}
          style={{ left: area.x, top: area.y, width: area.w, height: area.h }}
        >
          {HANDLES.map((h) => (
            <span key={h} className={`cap-handle h-${h}`} onPointerDown={(e) => startResize(e, h)} />
          ))}
        </div>
      )}

      {sel && area && !flying && (
        <div className="cap-size" style={{ ...labelEdge, top: labelTop }}>
          {Math.round(sel.w)}x{Math.round(sel.h)}
        </div>
      )}

      {text && (
        <textarea
          ref={textField}
          className="ed-text"
          style={{
            left: text.at[0] / k,
            top: text.at[1] / k,
            color,
            fontSize: textPx(font, unit) / k,
            lineHeight: 1.25,
          }}
          value={text.value}
          rows={Math.max(1, text.value.split("\n").length)}
          cols={Math.max(6, ...text.value.split("\n").map((l) => l.length + 1))}
          placeholder="Текст"
          onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => setText({ ...text, value: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              commitText();
            } else if (e.key === "Escape") {
              setText(null);
            }
          }}
          onBlur={commitText}
        />
      )}

      {showBar && (
        <div
          ref={barRef}
          className={`cap-bar${barAway ? " away" : ""}`}
          style={{ left: barLeft, top: barTop, maxWidth: view.w - GAP * 2 }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="ed-group">
            {TOOLS.map((t) => (
              <button
                key={t.id}
                className={`ed-tool${tool === t.id ? " active" : ""}`}
                title={`${t.title} (${t.key})`}
                onClick={() => {
                  if (text) commitText();
                  setTool(t.id);
                }}
              >
                <ToolIcon tool={t.id} />
              </button>
            ))}
          </div>
          <span className="ed-sep" />
          <ToolOptions wheelEnabled={!busy && !barAway && !papka} tool={tool} color={color} onColor={setColor} width={width} onWidth={setWidth} font={font} onFont={setFont} />
          <span className="ed-sep" />
          <div className="ed-group">
            <button className="ed-tool" title="Отменить (Ctrl+Z)" disabled={!shapes.length} onClick={undo}>
              <ToolIcon tool="undo" />
            </button>
            <button className="ed-tool" title="Повторить (Ctrl+Y)" disabled={!redo.length} onClick={redoOne}>
              <ToolIcon tool="redo" />
            </button>
          </div>
          <span className="ed-sep" />
          <div className="ed-group">
            <button className="btn" disabled={busy} title="Распознать текст в области и положить его в буфер" onClick={() => void readText(false)}>
              Текст
            </button>
            <button className="btn" disabled={busy} title="Распознать текст в области и перевести" onClick={() => void readText(true)}>
              Перевести
            </button>
            <button className="btn" disabled={busy || !img} title="Сохранить снимок с подписью во «Входящие» проекта Papka" onClick={() => setPapka((open) => !open)}>
              <ProjectIcon width={14} height={14} />
              В проект…
            </button>
            <button className="btn primary" disabled={busy} title="На полку и в буфер обмена (Enter)" onClick={() => void done()}>
              <CheckIcon width={14} height={14} />
              Готово
            </button>
            <button className="ed-tool" title="Отмена (Esc)" onClick={cancel}>
              <CloseIcon width={14} height={14} />
            </button>
          </div>
        </div>
      )}

      {showBar && papka && !barAway && (
        <div
          className="cap-papka"
          style={{
            left: Math.max(GAP, Math.min(barLeft + bar.w - 380, view.w - 380 - GAP)),
            // Under the bar when there is room, otherwise above it.
            top: barTop + bar.h + GAP + 220 <= view.h ? barTop + bar.h + GAP : Math.max(GAP, barTop - GAP - 220),
          }}
        >
          <SendToProject what="снимок" send={sendToProject} onDone={() => setPapka(false)} onClose={() => setPapka(false)} />
        </div>
      )}

      {retry ? (
        <div className="cap-status cap-copy-retry" role="alert" onPointerDown={(e) => e.stopPropagation()}>
          <span title={status ?? undefined}>
            {retry === "sent" ? "Снимок отправлен в Papka. Не удалось закрыть окно." :
              retry === "close" ? "Снимок скопирован. Не удалось закрыть окно." : "Снимок на полке, но не в буфере обмена."}
          </span>
          {typeof retry === "object" && (
            <button className="btn primary" disabled={busy} onClick={() => void done()}>Повторить копирование</button>
          )}
          <button className="btn" disabled={busy} onClick={cancel}>Закрыть</button>
        </div>
      ) : (status || (busy && !flying)) && (
        <div
          className={`cap-status${status ? " error" : ""}${showBar && barTop > view.h / 2 ? " at-top" : ""}`}
          role={status ? "alert" : "status"}
        >
          {status ?? "Секунду…"}
        </div>
      )}
    </div>
  );
}
