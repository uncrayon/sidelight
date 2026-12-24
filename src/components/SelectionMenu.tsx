import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, Layers, MessageSquare, StickyNote, Trash2 } from "lucide-react";
import { rangeRects } from "../lib/geometry";
import { COLORS, type Highlight, type HighlightColor, type Quote, type Rect } from "../lib/paperData";
import { selectedRects, type PdfSelectionController } from "../lib/pdfSelection";

interface Selected {
  text: string;
  /** As it's copied: a PDF's with its paragraphs. */
  copy: string;
  page: number;
  rects: Rect[];
  /** The middle of its top edge, on screen. */
  x: number;
  y: number;
}

type Shown =
  | ({ kind: "selection" } & Selected)
  | { kind: "highlight"; h: Highlight; x: number; y: number };

const tidy = (s: string) => s.replace(/-\n(?=\p{Ll})/gu, "").replace(/\s+/g, " ").trim();

const COLOR_NAMES: Record<HighlightColor, string> = { yellow: "Yellow", green: "Green", blue: "Blue", red: "Red", purple: "Purple" };

interface Props {
  viewer: HTMLElement | null;
  /** Selects a PDF's text; without it, in a book, the browser does. */
  selection: PdfSelectionController | null;
  /** With their boxes on the pages shown. */
  highlights: Highlight[];
  /** The numbered page for a place on a shown one: a book at another text size shows other pages. */
  numberOf: (index: number, y: number) => number;
  /** `rects` are on the pages shown, `page` is the numbered one. */
  onHighlight: (color: HighlightColor, sel: { text: string; page: number; rects: Rect[] }, withNote: boolean) => void;
  onAsk: (q: Quote) => void;
  onCards: (q: Quote, note: string) => void;
  onRecolor: (id: string, color: HighlightColor) => void;
  onNote: (id: string) => void;
  onDelete: (id: string) => void;
}

/**
 * The small toolbar over the paper: over selected text it highlights, notes, asks or copies;
 * over a highlight (or its note pin) it changes, notes or removes it.
 */
export function SelectionMenu({ viewer, selection, highlights, numberOf, onHighlight, onAsk, onCards, onRecolor, onNote, onDelete }: Props) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [copied, setCopied] = useState(false);
  const menu = useRef<HTMLSpanElement>(null);
  const hl = useRef(highlights);
  hl.current = highlights;

  // A highlight that changed (recoloured) shows its new state; one deleted closes the menu.
  useEffect(() => {
    setShown((s) => {
      if (s?.kind !== "highlight") return s;
      const h = highlights.find((x) => x.id === s.h.id);
      return h ? { ...s, h } : null;
    });
  }, [highlights]);

  const selected = useCallback((): Selected | null => {
    if (!viewer) return null;
    if (selection) {
      const sel = selection.getSelection();
      const rects = selectedRects(selection);
      const page = viewer.querySelector<HTMLElement>(`.pdf-page[data-page="${(rects[0]?.p ?? -1) + 1}"]`);
      const text = tidy(sel?.text ?? "");
      if (!sel || !page || text.length < 2) return null;
      const b = page.getBoundingClientRect();
      const first = rects.filter((r) => r.p === rects[0].p);
      const middle = (Math.min(...first.map((r) => r.x)) + Math.max(...first.map((r) => r.x + r.w))) / 2;
      return { text, copy: sel.text, page: rects[0].p, rects, x: b.left + middle * b.width, y: b.top + Math.min(...first.map((r) => r.y)) * b.height };
    }
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const start = (range.startContainer.parentElement ?? null)?.closest<HTMLElement>(".pdf-page");
    if (!start || !viewer.contains(start)) return null;
    const text = tidy(sel.toString());
    if (text.length < 2) return null;
    const rects = rangeRects(range, viewer);
    const r = range.getBoundingClientRect();
    const page = numberOf(Number(start.dataset.page) - 1, rects[0] ? rects[0].y + rects[0].h / 2 : 0);
    return { text, copy: text, page, rects, x: r.left + r.width / 2, y: r.top };
  }, [viewer, selection, numberOf]);

  useEffect(() => {
    if (!viewer) return;
    const box = () => viewer.getBoundingClientRect();
    const at = (x: number, y: number) => {
      const b = box();
      return { x: Math.min(Math.max(x, b.left + 140), b.right - 140), y: Math.max(y, b.top + 44) };
    };

    const readSelection = () => {
      const sel = selected();
      if (!sel) return false;
      setCopied(false);
      setShown({ kind: "selection", ...sel, ...at(sel.x, sel.y) });
      return true;
    };

    const highlightAt = (target: HTMLElement, clientX: number, clientY: number) => {
      const pin = target.closest<HTMLElement>(".page-pin");
      const page = target.closest<HTMLElement>(".pdf-page");
      if (!page) return null;
      const b = page.getBoundingClientRect();
      const index = Number(page.dataset.page) - 1;
      if (pin) {
        const h = hl.current.find((x) => x.id === pin.dataset.highlight);
        const pr = pin.getBoundingClientRect();
        return h ? { h, x: pr.left + pr.width / 2, y: pr.top } : null;
      }
      const px = (clientX - b.left) / b.width;
      const py = (clientY - b.top) / b.height;
      // Lines of small print are only a few pixels tall: allow a little slack.
      const sx = 3 / b.width;
      const sy = 3 / b.height;
      for (let i = hl.current.length - 1; i >= 0; i--) {
        const h = hl.current[i];
        const r = h.rects.find((r) => r.p === index && px >= r.x - sx && px <= r.x + r.w + sx && py >= r.y - sy && py <= r.y + r.h + sy);
        if (r) return { h, x: clientX, y: b.top + r.y * b.height };
      }
      return null;
    };

    const up = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest(".page-link")) return;
      setTimeout(() => {
        if (readSelection()) return;
        const found = highlightAt(target, e.clientX, e.clientY);
        setShown(found ? { kind: "highlight", ...found, ...at(found.x, found.y) } : null);
        setCopied(false);
      }, 0);
    };
    const hide = () => setShown(null);
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
      else if (e.shiftKey) setTimeout(() => readSelection() || setShown((s) => (s?.kind === "selection" ? null : s)), 0);
    };
    const down = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node)) setShown((s) => (s?.kind === "highlight" ? null : s));
    };
    const collapse = () => getSelection()?.isCollapsed && setShown((s) => (s?.kind === "selection" ? null : s));
    viewer.addEventListener("pointerup", up);
    viewer.addEventListener("scroll", hide, { passive: true });
    window.addEventListener("keyup", key);
    window.addEventListener("pointerdown", down, true);
    document.addEventListener("selectionchange", collapse);
    return () => {
      viewer.removeEventListener("pointerup", up);
      viewer.removeEventListener("scroll", hide);
      window.removeEventListener("keyup", key);
      window.removeEventListener("pointerdown", down, true);
      document.removeEventListener("selectionchange", collapse);
    };
  }, [viewer, selected]);

  if (!shown) return null;

  const done = () => {
    selection?.clear();
    getSelection()?.removeAllRanges();
    setShown(null);
  };
  const copy = (text: string) => navigator.clipboard.writeText(text).then(() => setCopied(true));
  const current = shown.kind === "highlight" ? shown.h.color : null;
  // Pages between the ends may have loaded their text since the menu came up: take it as it is now.
  const highlight = (color: HighlightColor, withNote: boolean) => shown.kind === "selection" && onHighlight(color, (selection && selected()) || shown, withNote);
  const quote: Quote = shown.kind === "highlight" ? { text: shown.h.text, page: shown.h.page } : { text: shown.text, page: shown.page };

  return (
    <span
      ref={menu}
      className="sr-popover selection-menu"
      role="toolbar"
      aria-label={shown.kind === "highlight" ? "Highlight" : "Selected text"}
      style={{ left: shown.x, top: shown.y }}
      onPointerDown={(e) => e.preventDefault()} // keep the selection
    >
      {COLORS.map((c) => (
        <button
          key={c}
          className={`sr-swatch sr-hl-${c}`}
          aria-label={shown.kind === "highlight" ? `Make it ${COLOR_NAMES[c].toLowerCase()}` : `Highlight in ${COLOR_NAMES[c].toLowerCase()}`}
          title={COLOR_NAMES[c]}
          aria-pressed={current === c}
          onClick={() => {
            if (shown.kind === "highlight") onRecolor(shown.h.id, c);
            else {
              highlight(c, false);
              done();
            }
          }}
        />
      ))}
      <span className="sr-popover-sep" />
      <button
        className="sr-btn sr-btn-flat"
        title={shown.kind === "highlight" ? (shown.h.note.trim() ? "Edit the note" : "Add a note") : "Highlight and add a note"}
        onClick={() => {
          if (shown.kind === "highlight") onNote(shown.h.id);
          else highlight("yellow", true);
          done();
        }}
      >
        <StickyNote />
        Note
      </button>
      <button
        className="sr-btn sr-btn-flat"
        onClick={() => {
          onAsk(quote);
          done();
        }}
      >
        <MessageSquare />
        Ask
      </button>
      <span className="sr-popover-sep" />
      <button
        className="sr-btn sr-btn-flat sr-btn-icon"
        aria-label="Make flashcards"
        title="Make flashcards"
        onClick={() => {
          onCards(quote, shown.kind === "highlight" ? shown.h.note : "");
          done();
        }}
      >
        <Layers />
      </button>
      <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label={copied ? "Copied" : "Copy"} title={copied ? "Copied" : "Copy"} onClick={() => copy(shown.kind === "selection" ? shown.copy : quote.text)}>
        {copied ? <Check /> : <Copy />}
      </button>
      {shown.kind === "highlight" && (
        <button
          className="sr-btn sr-btn-flat sr-btn-icon"
          aria-label="Remove highlight"
          title="Remove highlight"
          onClick={() => {
            onDelete(shown.h.id);
            setShown(null);
          }}
        >
          <Trash2 />
        </button>
      )}
    </span>
  );
}
