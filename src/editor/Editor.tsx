import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, direction, errorText, on, type Provider, type ShelfItem, type Translation } from "../lib/api";
import { translate } from "../lib/translate";
import { isSuperseded } from "../lib/offline";
import { framesPresented } from "../lib/frames";
import {
  COLORS,
  DEFAULT_FONT,
  DEFAULT_WIDTH,
  bake,
  box,
  cropOf,
  imageAt,
  lastRotate,
  render,
  textPx,
  unitOf,
  type Base,
  type Box,
  type Pt,
  type Shape,
} from "./draw";
import { ToolIcon } from "./icons";
import { extendMark, isTiny, MARK_TOOLS, nextFont, nextWidth, startMark, textMark, type MarkTool } from "./marks";
import { ToolOptions } from "./ToolOptions";
import { CloseIcon } from "../components/Icons";

export type Tool = "select" | MarkTool | "crop";

const TOOLS: { id: Tool; key: string; title: string }[] = [
  { id: "select", key: "V", title: "Выбрать и двигать вставленные картинки" },
  ...MARK_TOOLS,
  { id: "crop", key: "C", title: "Обрезать" },
];

type Job<T> = { state: "idle" } | { state: "busy" } | { state: "done"; value: T } | { state: "error"; message: string };

/** Absolute zoom limits (1 = one image pixel per CSS pixel). */
const MIN_SCALE = 0.05;
const MAX_SCALE = 8;

interface TextDraft {
  at: Pt;
  value: string;
}

/** Moving or resizing a pasted picture. */
interface Grab {
  index: number;
  mode: "move" | "resize";
  start: Pt;
  orig: Extract<Shape, { t: "image" }>;
}

export function Editor({ initialId }: { initialId: string }) {
  // The same native editor can be retargeted, even to the same ID.
  // Each render's callbacks belong only to its own loaded document.
  const latest = useRef(0);
  const [documentKey, setDocumentKey] = useState(0);
  const isCurrent = () => documentKey === latest.current;
  const [id, setId] = useState(initialId);
  const [img, setImg] = useState<ImageBitmap | null>(null);
  // History as snapshots: every change (a new mark, a moved picture, a
  // rotation) is a new array; undo/redo swap whole arrays.
  const [shapes, setShapes] = useState<Shape[]>([]);
  const [past, setPast] = useState<Shape[][]>([]);
  const [future, setFuture] = useState<Shape[][]>([]);
  const [tool, setTool] = useState<Tool>("arrow");
  const [color, setColor] = useState(COLORS[0]);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [font, setFont] = useState(DEFAULT_FONT);
  const [selected, setSelected] = useState<number | null>(null);
  const [picker, setPicker] = useState<ShelfItem[] | null>(null);
  // View: `zoom` multiplies the fit-to-window scale; 1 = whole picture visible.
  const [zoom, setZoom] = useState(1);
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });
  const [paper, setPaper] = useState({ w: 1, h: 1 });
  const stage = useRef<HTMLElement>(null);
  const anchor = useRef<{ fx: number; fy: number; cx: number; cy: number } | null>(null);
  const pan = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [spaceDown, setSpaceDown] = useState(false);
  const [text, setText] = useState<TextDraft | null>(null);
  const [status, setStatus] = useState<{ message: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const transferring = useRef(false);
  // History snapshots are immutable. Only retry the clipboard for the
  // revision saved on the shelf; editing the picture needs a fresh save.
  const [partial, setPartial] = useState<{ shapes: Shape[]; id: string } | null>(null);
  const retryId = partial?.shapes === shapes ? partial.id : null;
  const [savedRevision, setSavedRevision] = useState<Shape[] | null>(null);
  const closeOnly = savedRevision === shapes;
  // Side panel: text found on the picture and its translation.
  const [panel, setPanel] = useState(false);
  const [ocrText, setOcrText] = useState("");
  const [ocr, setOcr] = useState<Job<null> | { state: "stale" }>({ state: "idle" });
  const [tr, setTr] = useState<Job<Translation>>({ state: "idle" });
  const provider = useRef<Provider>("offline");
  const ocrFrame = useRef(0);
  const trSeq = useRef(0);
  const trTimer = useRef<number>();

  const canvas = useRef<HTMLCanvasElement>(null);
  const textField = useRef<HTMLTextAreaElement>(null);
  const textCommitted = useRef(false);
  const draft = useRef<Shape | null>(null);
  const grab = useRef<Grab | null>(null);
  const editPointer = useRef<number | null>(null);
  const crop = useRef<Box>({ x: 0, y: 0, w: 1, h: 1 });
  const frame = useRef(0);

  const unit = img ? unitOf(img.width, img.height) : 1;
  // Everything up to the last rotation, baked once; marks after it go on top.
  const rot = lastRotate(shapes);
  const rotShape = rot >= 0 ? shapes[rot] : null;
  const base: Base | null = useMemo(
    () => (img ? bake(img, shapes.slice(0, rot + 1), unitOf(img.width, img.height)) : null),
    // The prefix only changes when the last rotation itself changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [img, rot, rotShape],
  );
  const segment = useMemo(() => shapes.slice(rot + 1), [shapes, rot]);

  const failure = useCallback((error: unknown) => setStatus({ message: errorText(error), error: true }), []);
  const flash = (message: string) => {
    const notice = { message, error: false };
    setStatus(notice);
    window.setTimeout(() => setStatus((s) => (s === notice ? null : s)), 1600);
  };

  // ---- loading -----------------------------------------------------------
  const load = useCallback(async (shotId: string) => {
    const request = ++latest.current;
    window.clearTimeout(trTimer.current);
    trSeq.current++;
    setBusy(true);
    setPicker(null);
    setPanel(false);
    setOcr({ state: "idle" });
    setTr({ state: "idle" });
    draft.current = null;
    grab.current = null;
    editPointer.current = null;
    pan.current = null;
    try {
      const bytes = await api.shelfImage(shotId);
      if (request !== latest.current) return;
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      if (request !== latest.current) {
        bitmap.close();
        return;
      }
      setImg(bitmap);
      setShapes([]);
      setPast([]);
      setFuture([]);
      setSelected(null);
      setText(null);
      setId(shotId);
      setPartial(null);
      setSavedRevision(null);
      setStatus(null);
      setOcrText("");
      setZoom(1);
    } catch (e) {
      if (request !== latest.current) return;
      failure(e);
    }
    setDocumentKey(request);
    transferring.current = false;
    setBusy(false);
    // Reveal only the latest frame, never a late response from a prior shot.
    await framesPresented(400, 3);
    if (request === latest.current) void api.editorShow().catch(() => {});
  }, [failure]);

  // A 4K frame is ~33 MB. Release it when React replaces it, not while
  // the previous canvas is still drawing it.
  useLayoutEffect(() => () => {
    cancelAnimationFrame(frame.current);
    img?.close();
  }, [img]);

  useEffect(() => {
    let current = true;
    let received = false;
    const apply = (next: Provider) => {
      if (!current || provider.current === next) return;
      provider.current = next;
      window.clearTimeout(trTimer.current);
      trSeq.current++;
      setTr({ state: "idle" });
    };
    const off = on<{ provider: Provider }>("settings", (settings) => {
      received = true;
      apply(settings.provider);
    });
    void api.getSettings().then((settings) => {
      if (!received) apply(settings.provider);
    }).catch(() => {});
    return () => {
      current = false;
      void off.then((stop) => stop());
    };
  }, []);

  useEffect(() => {
    void load(initialId);
    // Another screenshot clicked while the editor is open: just switch.
    // Closing never asks either: unsaved marks are dropped (Ctrl+S saves).
    const unlisten = on<string>("editor-open", (next) => void load(next));
    return () => {
      latest.current++;
      trSeq.current++;
      window.clearTimeout(trTimer.current);
      void unlisten.then((off) => off());
    };
  }, [initialId, load]);

  // ---- history -----------------------------------------------------------
  const commit = (next: Shape[]) => {
    setPast((p) => [...p, shapes]);
    setFuture([]);
    setShapes(next);
  };
  const add = (s: Shape) => commit([...shapes, s]);
  const undo = () => {
    if (!past.length) return;
    setFuture((f) => [shapes, ...f]);
    setShapes(past[past.length - 1]);
    setPast((p) => p.slice(0, -1));
    setSelected(null);
  };
  const redoOne = () => {
    if (!future.length) return;
    setPast((p) => [...p, shapes]);
    setShapes(future[0]);
    setFuture((f) => f.slice(1));
    setSelected(null);
  };

  // ---- drawing -----------------------------------------------------------
  const redraw = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      if (!base || !canvas.current) return;
      const d = draft.current;
      const list = d && d.t !== "crop" ? [...segment, d] : segment;
      // With the crop tool the whole picture is shown, the current crop as a frame.
      let cropDraft = d && d.t === "crop" ? box(d.a, d.b) : null;
      if (!cropDraft && tool === "crop") cropDraft = cropOf(segment, base.width, base.height);
      const c = render(canvas.current, base, list, cropDraft, unit);
      crop.current = c;
      setPaper((p) => (p.w === c.w && p.h === c.h ? p : { w: c.w, h: c.h }));
    });
  }, [base, segment, tool, unit]);

  useLayoutEffect(redraw, [redraw]);

  const toImage = (e: { clientX: number; clientY: number }): Pt => {
    const r = canvas.current!.getBoundingClientRect();
    const c = crop.current;
    return [((e.clientX - r.left) / r.width) * c.w + c.x, ((e.clientY - r.top) / r.height) * c.h + c.y];
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isCurrent() || editPointer.current !== null || e.button !== 0 || !base) return;
    setPicker(null);
    if (text) {
      commitText();
      return;
    }
    const p = toImage(e);
    if (tool === "select") {
      const hit = imageAt(shapes, p);
      setSelected(hit);
      if (hit !== null) startGrab(e, hit, "move");
      return;
    }
    setSelected(null);
    if (tool === "text") {
      // Keep the browser from moving focus to the canvas after this event;
      // the new text field takes it (see the effect below).
      e.preventDefault();
      textCommitted.current = false;
      setText({ at: p, value: "" });
      return;
    }
    if (tool === "step") {
      add(startMark("step", p, color, width, shapes)!);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    editPointer.current = e.pointerId;
    draft.current = tool === "crop" ? { t: "crop", a: p, b: p } : startMark(tool, p, color, width, shapes);
    redraw();
  };

  const startGrab = (e: React.PointerEvent, index: number, mode: Grab["mode"]) => {
    if (!isCurrent() || editPointer.current !== null || e.button !== 0) return;
    const s = shapes[index];
    if (s.t !== "image") return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    editPointer.current = e.pointerId;
    grab.current = { index, mode, start: toImage(e), orig: s };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (editPointer.current !== e.pointerId) return;
    const g = grab.current;
    if (g) {
      const p = toImage(e);
      const dx = p[0] - g.start[0];
      const dy = p[1] - g.start[1];
      const o = g.orig;
      const next =
        g.mode === "move"
          ? { ...o, x: o.x + dx, y: o.y + dy }
          : (() => {
              // Corner drag keeps the picture's proportions.
              const k = Math.max(0.05, Math.max((o.width + dx) / o.width, (o.height + dy) / o.height));
              return { ...o, width: o.width * k, height: o.height * k };
            })();
      const live = shapes.slice();
      live[g.index] = next;
      setShapes(live);
      return;
    }
    const d = draft.current;
    if (!d) return;
    extendMark(d, toImage(e), e.shiftKey);
    redraw();
  };

  const cancelPointer = (e: React.PointerEvent) => {
    if (editPointer.current !== e.pointerId) return;
    editPointer.current = null;
    draft.current = null;
    const g = grab.current;
    grab.current = null;
    // Unlike a mark, a picture is moved live. A lost pointer must restore
    // the original shape without adding anything to the undo stack.
    if (g) setShapes((list) => list.map((s, i) => i === g.index && s.t === "image" && s.src === g.orig.src ? g.orig : s));
    else redraw();
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (editPointer.current !== e.pointerId) return;
    editPointer.current = null;
    const g = grab.current;
    if (g) {
      grab.current = null;
      // The live drag edited `shapes` in place of history; record it once.
      const moved = shapes[g.index];
      if (moved !== g.orig) {
        const before = shapes.slice();
        before[g.index] = g.orig;
        setPast((p) => [...p, before]);
        setFuture([]);
      }
      return;
    }
    const d = draft.current;
    draft.current = null;
    if (!d) return;
    if (!isTiny(d)) add(d);
    else redraw();
  };

  // A delayed paste or save must not discard marks, text, or a gesture
  // started after the command.
  const latestEdit = useRef({ shapes, text });
  useLayoutEffect(() => {
    latestEdit.current = { shapes, text };
  }, [shapes, text]);
  const changedSinceRequest = () =>
    latestEdit.current.shapes !== shapes || latestEdit.current.text !== text || !!draft.current || !!grab.current;

  // Pasted bitmaps are shared by undo/redo snapshots. Release them when
  // the editor switches documents or closes, never during an undo.
  const pasted = useRef(new Set<ImageBitmap>());
  // Undo followed by a different edit discards the redo branch. Only then
  // check which pasted images have become unreachable from the history.
  const hadRedo = useRef(false);
  useLayoutEffect(() => {
    const discarded = hadRedo.current && !future.length;
    hadRedo.current = future.length > 0;
    if (!discarded || !pasted.current.size) return;
    const unused = new Set(pasted.current);
    for (const revision of [shapes, ...past]) {
      for (const mark of revision) if (mark.t === "image") unused.delete(mark.src);
      if (!unused.size) break;
    }
    for (const bitmap of unused) {
      pasted.current.delete(bitmap);
      bitmap.close();
    }
  }, [future, past, shapes]);
  useLayoutEffect(() => {
    const images = pasted.current;
    return () => {
      for (const bitmap of images) bitmap.close();
      images.clear();
    };
  }, [img]);

  // ---- pictures on top -----------------------------------------------------
  /** Puts a picture in the middle of the visible area, at most half its size. */
  const placeImage = (bitmap: ImageBitmap) => {
    if (!isCurrent() || changedSinceRequest()) {
      bitmap.close();
      if (isCurrent()) failure("Кадр изменился. Повторите вставку.");
      return;
    }
    const c = crop.current;
    const k = Math.min(1, (c.w * 0.5) / bitmap.width, (c.h * 0.5) / bitmap.height);
    const w = bitmap.width * k;
    const h = bitmap.height * k;
    pasted.current.add(bitmap);
    const s: Shape = { t: "image", src: bitmap, x: c.x + (c.w - w) / 2, y: c.y + (c.h - h) / 2, width: w, height: h };
    commit([...shapes, s]);
    setStatus(null);
    setSelected(shapes.length);
    setTool("select");
  };

  // Keep save/copy and paste mutually exclusive until decoding finishes.
  const pasteImage = async (item?: ShelfItem) => {
    if (!isCurrent() || !img || transferring.current) return;
    transferring.current = true;
    setBusy(true);
    setPicker(null);
    try {
      if (item) {
        const bytes = await api.shelfImage(item.id);
        if (isCurrent()) placeImage(await createImageBitmap(new Blob([bytes], { type: "image/png" })));
        return;
      }
      const raw = new Uint8Array(await invoke<ArrayBuffer>("clipboard_image"));
      if (!isCurrent()) return;
      const view = new DataView(raw.buffer);
      const w = view.getUint32(0, true);
      const h = view.getUint32(4, true);
      const pixels = new ImageData(new Uint8ClampedArray(raw.buffer, 8, w * h * 4), w, h);
      placeImage(await createImageBitmap(pixels));
    } catch (e) {
      if (isCurrent()) failure(e);
    } finally {
      if (isCurrent()) {
        transferring.current = false;
        setBusy(false);
      }
    }
  };

  const openPicker = async () => {
    if (picker) {
      setPicker(null);
      return;
    }
    try {
      const snap = await api.snapshot();
      if (isCurrent()) setPicker(snap.shelf.filter((s) => s.id !== id));
    } catch (e) {
      if (isCurrent()) failure(e);
    }
  };

  const deleteSelected = () => {
    if (selected === null) return;
    commit(shapes.filter((_, i) => i !== selected));
    setSelected(null);
  };

  const rotate = (dir: 1 | -1) => {
    setSelected(null);
    commit([...shapes, { t: "rotate", dir }]);
  };

  // ---- text --------------------------------------------------------------
  const commitText = () => {
    if (textCommitted.current) return;
    textCommitted.current = true;
    const mark = text && textMark(text.value, text.at, color, font);
    if (mark) add(mark);
    setText(null);
  };

  const textOpen = text !== null;
  useLayoutEffect(() => {
    if (textOpen) textField.current?.focus();
  }, [textOpen]);

  // ---- output ------------------------------------------------------------
  /** PNG of the current crop; `bare` leaves the annotations out (for OCR). */
  const exportPng = async (bare = false): Promise<Uint8Array> => {
    if (!img || !base) throw new Error("картинка не загружена");
    const out = document.createElement("canvas");
    if (bare) {
      // OCR must not see annotations baked into the rotated preview.
      const list = shapes.filter((s) => s.t === "crop" || s.t === "rotate");
      const r = lastRotate(list);
      const clean = bake(img, list.slice(0, r + 1), unit);
      render(out, clean, list.slice(r + 1), null, unit);
      if (clean instanceof HTMLCanvasElement) clean.width = 0;
    } else {
      render(out, base, segment, null, unit);
    }
    const blob = await new Promise<Blob | null>((ok) => out.toBlob(ok, "image/png"));
    out.width = 0;
    if (!blob) throw new Error("не удалось собрать PNG");
    return new Uint8Array(await blob.arrayBuffer());
  };

  const output = async (action: "save" | "copy") => {
    // A live crop is not yet in the export list. Keyboard shortcuts also
    // bypass the disabled buttons and must obey the same pending write.
    if (!isCurrent() || !img || draft.current || grab.current || transferring.current) return;
    transferring.current = true;
    setBusy(true);
    try {
      if (action === "save" && closeOnly) {
        await getCurrentWindow().close();
        return;
      }
      if (action === "save" && retryId) {
        await api.shelfCopy(retryId);
      } else {
        const png = await exportPng();
        if (!isCurrent()) return;
        const saved = await invoke<string | null>("editor_result", png, {
          headers: { "x-notch-action": action, "x-notch-source": id },
        });
        if (!isCurrent()) return;
        if (saved) {
          setPartial({ shapes, id: saved });
          if (changedSinceRequest()) failure("На полке предыдущая версия, буфер недоступен. Новые правки ещё не сохранены.");
          else setStatus(null);
          return;
        }
      }
      if (!isCurrent()) return;
      // A successful Ctrl+C also completes a previously partial save.
      // Remember the actual exported revision even if the user edited it.
      if (action === "save" || retryId) {
        setSavedRevision(shapes);
        setPartial(null);
      }
      if (action === "save") {
        if (changedSinceRequest()) failure("Сохранена предыдущая версия. Новые правки ещё не сохранены.");
        else await getCurrentWindow().close();
      } else {
        flash("Скопировано в буфер");
      }
    } catch (e) {
      if (isCurrent()) failure(e);
    } finally {
      if (isCurrent()) {
        transferring.current = false;
        setBusy(false);
      }
    }
  };

  // ---- text & translation ------------------------------------------------
  const cropBox = base ? cropOf(segment, base.width, base.height) : null;
  // OCR ignores annotations, but not a new crop or rotation. Invalidate
  // both queued requests and displayed answers before the next paint.
  useLayoutEffect(() => {
    ocrFrame.current++;
    window.clearTimeout(trTimer.current);
    trSeq.current++;
    setOcr((job) => job.state === "idle" ? job : { state: "stale" });
    setTr((job) => job.state === "idle" ? job : { state: "idle" });
  }, [rotShape, cropBox?.x, cropBox?.y, cropBox?.w, cropBox?.h]);

  const runTranslate = async (source: string) => {
    if (!isCurrent()) return;
    window.clearTimeout(trTimer.current);
    if (!source.trim()) {
      setTr({ state: "idle" });
      return;
    }
    const seq = ++trSeq.current;
    setTr({ state: "busy" });
    try {
      const value = await translate(source.trim(), provider.current);
      if (seq === trSeq.current) setTr({ state: "done", value });
    } catch (e) {
      if (seq === trSeq.current) setTr(isSuperseded(e) ? { state: "idle" } : { state: "error", message: errorText(e) });
    }
  };

  /** Reads the text in the current crop (whole picture without a crop). */
  const recognize = async (): Promise<string | null> => {
    if (!isCurrent() || draft.current || grab.current) return null;
    const frame = ++ocrFrame.current;
    const active = () => isCurrent() && frame === ocrFrame.current;
    setPanel(true);
    setOcrText("");
    setOcr({ state: "busy" });
    try {
      const png = await exportPng(true);
      if (!active()) return null;
      const { text: found } = await api.ocrPng(png);
      if (!active()) return null;
      setOcrText(found);
      setOcr({ state: "done", value: null });
      return found;
    } catch (e) {
      if (active()) setOcr({ state: "error", message: errorText(e) });
      return null;
    }
  };

  const showText = () => {
    if (panel && ocr.state !== "busy") {
      setPanel(false);
      return;
    }
    if (ocr.state !== "done") void recognize();
    else setPanel(true);
  };

  const translateImage = async () => {
    setPanel(true);
    // Never forward an old OCR job to a newly selected service.
    const seq = trSeq.current;
    const source = ocr.state === "done" ? ocrText : await recognize();
    if (source && seq === trSeq.current) void runTranslate(source);
  };

  const onOcrEdit = (value: string) => {
    setOcrText(value);
    // A previously translated line must stop being copyable before the
    // debounce, even if the new line is empty or an old request finishes.
    if (tr.state === "idle") return;
    window.clearTimeout(trTimer.current);
    trSeq.current++;
    if (!value.trim()) {
      setTr({ state: "idle" });
      return;
    }
    setTr({ state: "busy" });
    trTimer.current = window.setTimeout(() => void runTranslate(value), 600);
  };

  const copyText = async (value: string) => {
    try {
      await api.copyText(value);
      if (isCurrent()) flash("Текст скопирован");
    } catch (e) {
      if (isCurrent()) failure(e);
    }
  };

  const textReady = ocr.state === "done" && !!ocrText.trim();
  const [from, to] = tr.state === "done" ? [tr.value.from, tr.value.to] : direction(ocrText);

  // ---- zoom & pan --------------------------------------------------------
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStageSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const PAD = 32;
  // Fit the picture into the window, never enlarge it (until the stage is measured: 1).
  const fit =
    stageSize.w > PAD && stageSize.h > PAD ? Math.min(1, (stageSize.w - PAD) / paper.w, (stageSize.h - PAD) / paper.h) : 1;
  const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, fit * zoom));

  /** Zooms keeping the picture point under (cx, cy) where it is. */
  const zoomAt = (factor: number, cx?: number, cy?: number) => {
    const el = stage.current;
    const cv = canvas.current;
    if (!el || !cv) return;
    const r = cv.getBoundingClientRect();
    const sr = el.getBoundingClientRect();
    const x = cx ?? sr.left + sr.width / 2;
    const y = cy ?? sr.top + sr.height / 2;
    anchor.current = { fx: (x - r.left) / r.width, fy: (y - r.top) / r.height, cx: x - sr.left, cy: y - sr.top };
    setZoom((z) => {
      const target = Math.min(MAX_SCALE, Math.max(MIN_SCALE, fit * z * factor));
      return target / fit;
    });
  };

  useLayoutEffect(() => {
    const a = anchor.current;
    const el = stage.current;
    const cv = canvas.current;
    if (!a || !el || !cv) return;
    anchor.current = null;
    const paperEl = cv.parentElement!;
    el.scrollLeft = paperEl.offsetLeft + a.fx * cv.clientWidth - a.cx;
    el.scrollTop = paperEl.offsetTop + a.fy * cv.clientHeight - a.cy;
  }, [scale]);

  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return; // ToolOptions handles plain wheel over the drawing.
      e.preventDefault();
      zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  // Middle button, or Space held: drag the picture around when zoomed in.
  const onStagePointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 1 && !(e.button === 0 && spaceDown)) return;
    e.preventDefault();
    e.stopPropagation();
    const el = stage.current!;
    pan.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
    el.setPointerCapture(e.pointerId);
  };
  const onStagePointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const p = pan.current;
    if (!p) return;
    const el = stage.current!;
    el.scrollLeft = p.left - (e.clientX - p.x);
    el.scrollTop = p.top - (e.clientY - p.y);
  };
  const onStagePointerUp = () => (pan.current = null);

  const stepFont = (dir: 1 | -1) => setFont((f) => nextFont(f, dir));
  const stepWidth = (dir: 1 | -1) => setWidth((w) => nextWidth(w, dir));

  // ---- keyboard ----------------------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const ctrl = e.ctrlKey || e.metaKey;
      // Zoom works everywhere, also while typing a label.
      if (ctrl && (e.code === "Equal" || e.code === "NumpadAdd")) {
        e.preventDefault();
        zoomAt(1.25);
        return;
      }
      if (ctrl && (e.code === "Minus" || e.code === "NumpadSubtract")) {
        e.preventDefault();
        zoomAt(0.8);
        return;
      }
      if (ctrl && (e.code === "Digit0" || e.code === "Numpad0")) {
        e.preventDefault();
        setZoom(1);
        return;
      }
      // Text fields (annotation text, recognised text) handle their own keys.
      if (text || (e.target as HTMLElement).matches?.("textarea, input, select")) return;
      // Copying selected OCR/translation text must not put the entire
      // screenshot on the clipboard. Space activates a focused button.
      if (ctrl && e.code === "KeyC" && window.getSelection()?.toString()) return;
      if (e.code === "Space") {
        if (e.target instanceof HTMLButtonElement) return;
        e.preventDefault();
        setSpaceDown(true);
        return;
      }
      if (!ctrl && (e.code === "BracketLeft" || e.code === "BracketRight")) {
        const dir = e.code === "BracketRight" ? 1 : -1;
        if (tool === "text") stepFont(dir);
        else stepWidth(dir);
        return;
      }
      if ((e.code === "Delete" || e.code === "Backspace") && selected !== null) {
        e.preventDefault();
        deleteSelected();
        return;
      }
      if (e.code === "Escape") {
        setSelected(null);
        setPicker(null);
        return;
      }
      if (ctrl && e.code === "KeyZ") {
        e.preventDefault();
        if (e.shiftKey) redoOne();
        else undo();
      } else if (ctrl && e.code === "KeyY") {
        e.preventDefault();
        redoOne();
      } else if (ctrl && e.code === "KeyS") {
        e.preventDefault();
        if (!e.repeat) void output("save");
      } else if (ctrl && e.code === "KeyC") {
        e.preventDefault();
        if (!e.repeat) void output("copy");
      } else if (ctrl && e.code === "KeyV") {
        e.preventDefault();
        void pasteImage();
      } else if (!ctrl && !e.altKey) {
        const t = TOOLS.find((x) => `Key${x.key}` === e.code);
        if (t) setTool(t.id);
        else if (e.code >= "Digit1" && e.code <= "Digit6") setColor(COLORS[Number(e.code.slice(5)) - 1]);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => e.code === "Space" && setSpaceDown(false);
    const onBlur = () => setSpaceDown(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  });

  // ---- view --------------------------------------------------------------
  const textStyle = (): React.CSSProperties => {
    if (!text || !img) return {};
    const c = crop.current;
    return {
      left: (text.at[0] - c.x) * scale,
      top: (text.at[1] - c.y) * scale,
      fontSize: textPx(font, unit) * scale,
      lineHeight: 1.25,
      color,
    };
  };
  const sel = selected !== null ? shapes[selected] : null;
  const selBox =
    sel && sel.t === "image" && tool !== "crop"
      ? {
          left: (sel.x - crop.current.x) * scale,
          top: (sel.y - crop.current.y) * scale,
          width: sel.width * scale,
          height: sel.height * scale,
        }
      : null;
  const notice = status ?? (retryId ? { message: "Снимок на полке, но не в буфере обмена.", error: true } : null);

  return (
    <div className="editor">
      <header className="ed-bar">
        <div className="ed-group">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              className={`ed-tool${tool === t.id ? " active" : ""}`}
              title={`${t.title} (${t.key})`}
              onClick={() => setTool(t.id)}
            >
              <ToolIcon tool={t.id} />
            </button>
          ))}
        </div>
        <span className="ed-sep" />
        <ToolOptions wheelEnabled={!!img && !busy && !picker && !spaceDown} tool={tool} color={color} onColor={setColor} width={width} onWidth={setWidth} font={font} onFont={setFont} />
        <span className="ed-sep" />
        <div className="ed-group">
          <button className="ed-tool" title="Повернуть влево" disabled={!img} onClick={() => rotate(-1)}>
            <ToolIcon tool="rotl" />
          </button>
          <button className="ed-tool" title="Повернуть вправо" disabled={!img} onClick={() => rotate(1)}>
            <ToolIcon tool="rotr" />
          </button>
          <div className="ed-menu-host">
            <button className={`ed-tool${picker ? " active" : ""}`} title="Вставить картинку с полки" onClick={() => void openPicker()}>
              <ToolIcon tool="layer" />
            </button>
            {picker && (
              <div className="ed-picker">
                <button className="btn" onClick={() => void pasteImage()}>
                  Из буфера обмена (Ctrl+V)
                </button>
                {picker.length === 0 ? (
                  <span className="dim">На полке нет других скриншотов</span>
                ) : (
                  <div className="ed-picker-grid">
                    {picker.map((item) => (
                      <button key={item.id} title={`${item.width}×${item.height}`} onClick={() => void pasteImage(item)}>
                        <img src={item.thumb} alt="" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
        <span className="ed-sep" />
        <div className="ed-group">
          <button className="ed-tool" title="Отменить (Ctrl+Z)" disabled={!past.length} onClick={undo}>
            <ToolIcon tool="undo" />
          </button>
          <button className="ed-tool" title="Повторить (Ctrl+Y)" disabled={!future.length} onClick={redoOne}>
            <ToolIcon tool="redo" />
          </button>
        </div>
        <span className="ed-sep" />
        <div className="ed-group">
          <button
            className={`btn${panel ? " on" : ""}`}
            disabled={!isCurrent() || !img || ocr.state === "busy"}
            onClick={showText}
            title="Распознать текст в рамке обрезки или на всей картинке (офлайн)"
          >
            Текст
          </button>
          <button className="btn" disabled={!isCurrent() || !img || ocr.state === "busy"} onClick={() => void translateImage()} title="Распознать и перевести">
            Перевести
          </button>
        </div>
        <div className="ed-actions">
          {notice && (
            <span className={notice.error ? "ed-status error" : "ed-status"} role={notice.error ? "alert" : "status"} title={notice.message}>
              {notice.message}
            </span>
          )}
          {cropBox && base && (cropBox.w !== base.width || cropBox.h !== base.height) && (
            <span className="ed-status dim">
              {cropBox.w}×{cropBox.h}
            </span>
          )}
          <button className="btn" title="По размеру окна (Ctrl+0). Масштаб: Ctrl+колесо" onClick={() => setZoom(1)}>
            {Math.round(scale * 100)}%
          </button>
          <button className="btn" disabled={busy || !img} onClick={() => void output("copy")} title="Копировать результат (Ctrl+C)">
            Копировать
          </button>
          <button
            className="btn primary"
            disabled={busy || !img}
            onClick={() => void output("save")}
            title={closeOnly ? "Снимок сохранён. Повторить закрытие (Ctrl+S)" : retryId ? "Снимок на полке. Повторить копирование и закрыть (Ctrl+S)" : "На полку и в буфер (Ctrl+S). Без сохранения окно просто закрывается."}
          >
            {closeOnly ? "Закрыть" : retryId ? "Повторить копирование" : "Сохранить"}
          </button>
        </div>
      </header>
      <div className="ed-body">
        <main
          ref={stage}
          className={`ed-stage${spaceDown ? " panning" : ""}`}
          onPointerDownCapture={onStagePointerDown}
          onPointerMove={onStagePointerMove}
          onPointerUp={onStagePointerUp}
          onPointerCancel={onStagePointerUp}
        >
          <div className="ed-paper" style={{ width: paper.w * scale, height: paper.h * scale }}>
            <canvas
              style={{ width: paper.w * scale, height: paper.h * scale }}
              ref={canvas}
              className={`ed-canvas tool-${tool}${scale > 2 ? " crisp" : ""}`}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={cancelPointer}
              onLostPointerCapture={cancelPointer}
            />
            {selBox && selected !== null && (
              <div
                className="ed-selection"
                style={selBox}
                onPointerDown={(e) => startGrab(e, selected, "move")}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={cancelPointer}
                onLostPointerCapture={cancelPointer}
              >
                <span
                  className="ed-handle"
                  title="Потяните, чтобы изменить размер"
                  onPointerDown={(e) => startGrab(e, selected, "resize")}
                />
                <button className="ed-sel-delete" title="Удалить (Delete)" onPointerDown={(e) => e.stopPropagation()} onClick={deleteSelected}>
                  <CloseIcon width={12} height={12} />
                </button>
              </div>
            )}
            {text && (
              <textarea
                ref={textField}
                className="ed-text"
                style={textStyle()}
                value={text.value}
                cols={Math.max(8, ...text.value.split("\n").map((l) => l.length + 3))}
                rows={Math.max(1, text.value.split("\n").length)}
                placeholder="Текст"
                onChange={(e) => setText({ ...text, value: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    commitText();
                  } else if (e.key === "Escape") {
                    textCommitted.current = true;
                    setText(null);
                  }
                }}
                onBlur={commitText}
              />
            )}
          </div>
        </main>
        {panel && (
          <aside className="ed-panel">
            <section className="ed-panel-part">
              <div className="ed-panel-head">
                <span>Текст на картинке</span>
                {ocr.state === "busy" && <span className="spinner" />}
                {(ocr.state === "stale" || ocr.state === "error") && (
                  <button
                    className="btn"
                    onClick={() => void recognize()}
                    title={ocr.state === "error" ? "Повторить распознавание" : "Рамка или поворот изменились"}
                  >
                    Распознать заново
                  </button>
                )}
                <span className="push" />
                <button className="icon-btn small" title="Скрыть" onClick={() => setPanel(false)}>
                  <CloseIcon width={13} height={13} />
                </button>
              </div>
              {ocr.state === "error" ? (
                <p className="error" role="alert">{ocr.message}</p>
              ) : (
                <textarea
                  className="ed-ocr"
                  value={ocrText}
                  readOnly={ocr.state !== "done"}
                  placeholder={ocr.state === "busy" ? "Распознаю…" : "Текст не найден"}
                  spellCheck={false}
                  onChange={(e) => onOcrEdit(e.target.value)}
                />
              )}
              <div className="ed-panel-actions">
                <button className="btn" disabled={!textReady} onClick={() => void copyText(ocrText)}>
                  Копировать
                </button>
                <button className="btn" disabled={!textReady || tr.state === "busy"} onClick={() => void runTranslate(ocrText)}>
                  Перевести
                </button>
              </div>
            </section>
            {tr.state !== "idle" && (
              <section className="ed-panel-part">
                <div className="ed-panel-head">
                  <span>
                    {from.toUpperCase()} → {to.toUpperCase()}
                  </span>
                  {tr.state === "busy" && <span className="spinner" />}
                </div>
                {tr.state === "error" && <p className="error">{tr.message}</p>}
                {tr.state === "done" && <div className="ed-translation">{tr.value.text}</div>}
                <div className="ed-panel-actions">
                  <button
                    className="btn"
                    disabled={tr.state !== "done"}
                    onClick={() => tr.state === "done" && void copyText(tr.value.text)}
                  >
                    Копировать перевод
                  </button>
                </div>
              </section>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
