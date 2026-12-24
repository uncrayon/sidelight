import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, FileText, ImageOff, MessageSquare, Sigma, Table, X } from "lucide-react";
import { modelName, textOnly, type Provider } from "../lib/ai";
import { areaImage, areaText, type LoadedPaper } from "../lib/document";
import type { Quote, Rect } from "../lib/paperData";
import type { PdfSelectionController } from "../lib/pdfSelection";

/** What the area menu's buttons ask the model; the chat shows `label`. */
export const AREA_ASKS = {
  latex: {
    label: "Write it as LaTeX",
    ask: "Write what's in this area as LaTeX: the math exactly as printed, in one ```latex code block I can paste into a document. Then show it rendered once, so I can check it against the page.",
  },
  table: {
    label: "Transcribe the table",
    ask: "Transcribe the table in this area as a Markdown table, keeping every row, column, header, unit and footnote mark as printed. Put math in $…$.",
  },
  text: {
    label: "Transcribe the text",
    ask: "Transcribe the text in this area exactly as written, handwriting included, keeping its line breaks. Put math in $…$, and write [illegible] for anything you can't read.",
  },
} as const;
export type AreaAsk = keyof typeof AREA_ASKS;

/** Boxes smaller than this, in pixels, are clicks. */
const MIN_SIDE = 8;

interface Drawn {
  page: HTMLElement;
  index: number;
  /** In fractions of the page. */
  box: Rect;
}

interface Props {
  viewer: HTMLElement | null;
  /** A PDF's selected text, which a box replaces. */
  selection: PdfSelectionController | null;
  paper: LoadedPaper;
  /** Plain drags draw boxes, not only Alt-drags and drags on pages with no text. */
  mode: boolean;
  onModeChange: (on: boolean) => void;
  onAsk: (q: Quote) => void;
  onAskNow: (q: Quote, kind: AreaAsk) => void;
  /** The chat's model: one that can't see pictures gets only the area's text, and the menu says so. */
  provider: Provider | null;
}

/** A PDF page with no text to select: a scan, or a page that's one picture. */
const textless = (page: HTMLElement) => page.hasAttribute("data-textless");

/**
 * Draws a box over part of a page, then asks about it: the model gets a picture of the area, so
 * equations, tables, figures and handwriting read as they look. On scanned pages any drag draws
 * one; elsewhere Alt-drag, or the header's area button.
 */
export function AreaSelect({ viewer, selection, paper, mode, onModeChange, onAsk, onAskNow, provider }: Props) {
  const [drawn, setDrawn] = useState<Drawn | null>(null);
  const [drawing, setDrawing] = useState(false);
  const [found, setFound] = useState<{ text: string; image: string | null } | null>(null);
  const [copied, setCopied] = useState(false);
  const [, setTick] = useState(0);
  const menu = useRef<HTMLDivElement>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const changeMode = useRef(onModeChange);
  changeMode.current = onModeChange;

  useEffect(() => {
    if (!viewer) return;
    viewer.toggleAttribute("data-area-mode", mode);
  }, [viewer, mode]);

  useEffect(() => {
    if (!viewer) return;
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement;
      const page = target.closest<HTMLElement>(".pdf-page");
      if (!page || !viewer.contains(page)) return;
      if (!modeRef.current && !e.altKey && (!textless(page) || target.closest(".page-link, .page-pin"))) return;
      e.preventDefault();
      e.stopPropagation();
      selection?.clear();
      getSelection()?.removeAllRanges();
      const b = page.getBoundingClientRect();
      const index = Number(page.dataset.page) - 1;
      const fx = (x: number) => Math.min(Math.max((x - b.left) / b.width, 0), 1);
      const fy = (y: number) => Math.min(Math.max((y - b.top) / b.height, 0), 1);
      const [x0, y0] = [fx(e.clientX), fy(e.clientY)];
      const boxTo = (x: number, y: number): Rect => ({ p: index, x: Math.min(x0, fx(x)), y: Math.min(y0, fy(y)), w: Math.abs(fx(x) - x0), h: Math.abs(fy(y) - y0) });
      setFound(null);
      setDrawing(true);
      setDrawn({ page, index, box: boxTo(e.clientX, e.clientY) });
      const noSelect = (ev: Event) => ev.preventDefault();
      const move = (ev: PointerEvent) => setDrawn({ page, index, box: boxTo(ev.clientX, ev.clientY) });
      const up = (ev: PointerEvent) => {
        // The selection menu and links wait for this pointerup and the click after it.
        ev.stopPropagation();
        const swallow = (c: MouseEvent) => (c.stopPropagation(), c.preventDefault());
        window.addEventListener("click", swallow, true);
        setTimeout(() => window.removeEventListener("click", swallow, true), 0);
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", up, true);
        document.removeEventListener("selectstart", noSelect, true);
        setDrawing(false);
        const box = boxTo(ev.clientX, ev.clientY);
        if (box.w * b.width < MIN_SIDE || box.h * b.height < MIN_SIDE) {
          setDrawn(null);
          return;
        }
        setDrawn({ page, index, box });
        changeMode.current(false);
        Promise.all([areaText(paper, index, box, page).catch(() => ""), paper.kind === "epub" ? areaImage(paper, index, box, page).catch(() => null) : Promise.resolve(null)]).then(
          ([text, image]) => setFound({ text, image }),
        );
      };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", up, true);
      document.addEventListener("selectstart", noSelect, true);
    };
    viewer.addEventListener("pointerdown", down, true);
    return () => viewer.removeEventListener("pointerdown", down, true);
  }, [viewer, selection, paper]);

  // Keep the menu by its box while the pages scroll or resize; Escape or a click elsewhere closes it.
  useEffect(() => {
    if (!drawn || drawing || !viewer) return;
    const follow = () => setTick((t) => t + 1);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setDrawn(null);
    const away = (e: PointerEvent) => !menu.current?.contains(e.target as Node) && setDrawn(null);
    viewer.addEventListener("scroll", follow, { passive: true });
    window.addEventListener("resize", follow);
    window.addEventListener("keydown", key);
    window.addEventListener("pointerdown", away);
    return () => {
      viewer.removeEventListener("scroll", follow);
      window.removeEventListener("resize", follow);
      window.removeEventListener("keydown", key);
      window.removeEventListener("pointerdown", away);
    };
  }, [drawn, drawing, viewer]);

  // Escape leaves area mode too.
  useEffect(() => {
    if (!mode) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && changeMode.current(false);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [mode]);

  useEffect(() => setCopied(false), [drawn]);
  // A page zoomed or turned away loses its box.
  useEffect(() => () => setDrawn(null), [paper]);

  if (!drawn || !drawn.page.isConnected) return null;
  const { box, page, index } = drawn;
  const outline = createPortal(
    <div className="area-box" style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` }} />,
    page,
  );
  if (drawing) return outline;

  const r = page.getBoundingClientRect();
  const v = viewer!.getBoundingClientRect();
  const bottom = r.top + (box.y + box.h) * r.height;
  const top = r.top + box.y * r.height;
  const below = bottom + 52 < v.bottom;
  const x = Math.min(Math.max(r.left + (box.x + box.w / 2) * r.width, v.left + 180), v.right - 180);
  const y = below ? Math.max(bottom + 8, v.top + 8) : Math.max(top - 8, v.top + 52);

  // An EPUB's text is already text: an area with no picture in it is asked about as a passage.
  const number = paper.kind === "epub" ? paper.book.numberOf(index, box.y + box.h / 2) : index;
  const quote: Quote | null = found && {
    text: found.text,
    page: number,
    ...(paper.kind === "pdf" ? { area: box } : found.image ? { area: { ...box, p: number }, image: found.image } : {}),
  };
  const blind = textOnly(provider) && !!quote?.area;
  const nothing = (paper.kind === "epub" && found && !found.text && !found.image) || (blind && found && !found.text.trim());
  const done = () => setDrawn(null);
  const ready = !!quote && !nothing;
  const who = provider ? modelName(provider) : "";

  return (
    <>
      {outline}
      <div
        ref={menu}
        className={`sr-popover area-menu ${below ? "below" : "above"}`}
        role="toolbar"
        aria-label="Area of the page"
        style={{ left: x, top: y }}
      >
        {nothing ? (
          <span className="area-menu-note">
            {blind ? `${who} can't see pictures, and there's no text here. Choose a model that can see pictures, like Claude or Codex.` : "Nothing to read here"}
          </span>
        ) : (
          <>
            <button className="sr-btn sr-btn-flat" disabled={!ready} onClick={() => quote && (onAsk(quote), done())} title="Ask about this area">
              <MessageSquare />
              Ask
            </button>
            <span className="sr-popover-sep" />
            <button className="sr-btn sr-btn-flat" disabled={!ready} onClick={() => quote && (onAskNow(quote, "latex"), done())} title={AREA_ASKS.latex.label}>
              <Sigma />
              LaTeX
            </button>
            <button className="sr-btn sr-btn-flat" disabled={!ready} onClick={() => quote && (onAskNow(quote, "table"), done())} title={AREA_ASKS.table.label}>
              <Table />
              Table
            </button>
            <button className="sr-btn sr-btn-flat" disabled={!ready} onClick={() => quote && (onAskNow(quote, "text"), done())} title="Transcribe the text, handwriting included">
              <FileText />
              Text
            </button>
            {!!found?.text && (
              <button
                className="sr-btn sr-btn-flat sr-btn-icon"
                aria-label={copied ? "Copied" : "Copy the text"}
                title={copied ? "Copied" : "Copy the text as the file has it"}
                onClick={() => navigator.clipboard.writeText(found.text).then(() => setCopied(true))}
              >
                {copied ? <Check /> : <Copy />}
              </button>
            )}
          </>
        )}
        <span className="sr-popover-sep" />
        <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="Close" title="Close (Esc)" onClick={done}>
          <X />
        </button>
        {blind && !nothing && (
          <span className="area-menu-foot">
            <ImageOff className="sr-icon" />
            {who} can't see pictures: it gets only the text here.
          </span>
        )}
      </div>
    </>
  );
}
