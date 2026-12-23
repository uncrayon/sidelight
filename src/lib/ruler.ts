import { useSyncExternalStore, type CSSProperties } from "react";
import type { LoadedPaper } from "./document";
import { pageText, type Box } from "./geometry";
import { onOcr } from "./ocrText";

/**
 * The reading ruler: two bars that follow the reader down the page with a few clear lines
 * between them. Here are its settings, and where a page's columns and lines are; the bars
 * themselves are in ReadingRuler.tsx.
 */

// --- What the reader chose ------------------------------------------------------------------

export const RULER_COLORS = ["blue", "yellow", "green", "red", "purple", "grey"] as const;
export type RulerColor = (typeof RULER_COLORS)[number];

/** The faintest the bars go: any fainter and they can't be seen. */
export const MIN_RULER_STRENGTH = 0.1;
export const MAX_RULER_LINES = 5;

export interface RulerPrefs {
  on: boolean;
  color: RulerColor | "custom";
  /** The reader's own color, `#rrggbb`, kept while another one is in use. */
  custom: string;
  /** How much the bars cover the text under them: 1 hides it. */
  strength: number;
  /** Lines left clear between the bars. */
  lines: number;
}

const KEY = "sidelight.ruler";
const DEFAULTS: RulerPrefs = { on: false, color: "blue", custom: "#ffbe6f", strength: 0.6, lines: 3 };

function saved(): RulerPrefs {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<RulerPrefs>;
    return {
      on: s.on === true,
      color: s.color === "custom" ? s.color : (RULER_COLORS.find((c) => c === s.color) ?? DEFAULTS.color),
      custom: /^#[0-9a-f]{6}$/i.test(s.custom ?? "") ? s.custom! : DEFAULTS.custom,
      strength: typeof s.strength === "number" && s.strength >= MIN_RULER_STRENGTH && s.strength <= 1 ? s.strength : DEFAULTS.strength,
      lines: Number.isInteger(s.lines) && s.lines! >= 1 && s.lines! <= MAX_RULER_LINES ? s.lines! : DEFAULTS.lines,
    };
  } catch {
    return DEFAULTS;
  }
}

let prefs = saved();
const listeners = new Set<() => void>();

export function setRuler(patch: Partial<RulerPrefs>) {
  prefs = { ...prefs, ...patch };
  localStorage.setItem(KEY, JSON.stringify(prefs));
  listeners.forEach((l) => l());
}

export const toggleRuler = () => setRuler({ on: !prefs.on });

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

export const useRuler = () => useSyncExternalStore(subscribe, () => prefs);

/** What the bars' styles need besides `data-color`, which knows the ready-made colors. */
export const rulerStyle = (p: RulerPrefs) =>
  ({ "--ruler-strength": p.strength, ...(p.color === "custom" && { "--ruler-color": p.custom }) }) as CSSProperties;

// --- Where the lines are --------------------------------------------------------------------

/** A line of text, in fractions of the page. */
export interface PageLine extends Box {
  /** Its column, or -1 when it runs across them. */
  col: number;
}

export interface PageLines {
  /** In reading order: down each column, and across at a line that crosses them. */
  lines: PageLine[];
  /** Left edge and width of each column's text; empty on a page with one column. */
  columns: { x: number; w: number }[];
  /** From one line's top to the next in most of the page, as a fraction of its height. */
  pitch: number;
  /** How many of its lines agree on that. */
  sure: number;
}

type Piece = { x: number; y: number; w: number; h: number };

const median = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[v.length >> 1] : 0);

/** The value most others are close to: a page's usual line spacing, whatever its equations do. */
function usual(v: number[]): number {
  let best = 0;
  let count = 0;
  for (const a of [...v].sort((x, y) => x - y)) {
    const n = v.filter((b) => Math.abs(b - a) < a * 0.03).length;
    if (n > count) [best, count] = [a, n];
  }
  return best;
}

/**
 * Boxes that share a line, joined into stretches of text. Wide gaps split a line, as the gap
 * between columns can be as small as the letters are tall. Once it's known where the columns
 * are split (`cuts`), only gaps there do.
 */
function piecesOf(boxes: Piece[], cuts?: number[]): Piece[] {
  const rows: { y: number; h: number; boxes: Piece[] }[] = [];
  for (const b of [...boxes].sort((a, c) => a.y - c.y || a.x - c.x)) {
    // The rows are in order, so a box's row is among the last ones.
    let row;
    for (let i = rows.length - 1; i >= 0 && i >= rows.length - 8 && !row; i--) {
      const r = rows[i];
      if (Math.min(r.y + r.h, b.y + b.h) - Math.max(r.y, b.y) > 0.5 * Math.min(r.h, b.h)) row = r;
    }
    if (row) row.boxes.push(b);
    else rows.push({ y: b.y, h: b.h, boxes: [b] });
  }
  const out: Piece[] = [];
  for (const r of rows) {
    let last: Piece | null = null;
    for (const b of r.boxes.sort((a, c) => a.x - c.x)) {
      const end: number = last ? last.x + last.w : 0;
      const split = b.x - end >= 0.6 * Math.max(last?.h ?? 0, b.h) && (!cuts || cuts.some((c) => c > end - 1 && c < b.x + 1));
      if (last && !split) grow(last, b);
      else out.push((last = { ...b }));
    }
  }
  return out;
}

function grow(a: Piece, b: Piece) {
  const right = Math.max(a.x + a.w, b.x + b.w);
  const bottom = Math.max(a.y + a.h, b.y + b.h);
  a.x = Math.min(a.x, b.x);
  a.y = Math.min(a.y, b.y);
  a.w = right - a.x;
  a.h = bottom - a.y;
}

/**
 * The white strip that splits these pieces into columns: where the most text ends on its left
 * and starts on its right. Text may cross it (a title, a wide table), as long as enough doesn't.
 */
function gutterOf(pieces: Piece[], lo: number, hi: number): number | null {
  const span = hi - lo;
  let best = 0;
  let from = 0;
  let to = 0;
  for (let x = lo + span * 0.2; x <= hi - span * 0.2; x += 1) {
    let left = 0;
    let right = 0;
    for (const p of pieces) {
      if (p.x + p.w <= x + 1) left++;
      else if (p.x >= x - 1) right++;
    }
    const both = Math.min(left, right);
    const crossing = pieces.length - left - right;
    if (both < 3 || (both < 10 && crossing > both)) continue;
    if (both > best) {
      best = both;
      from = to = x;
    } else if (both === best && x - to <= 1.5) to = x;
  }
  if (!best) return null;
  // A column's lines start at one edge. Equations leave gaps too, but start anywhere.
  const cut = (from + to) / 2;
  const aligned = (side: Piece[]) => side.some((p) => side.filter((q) => Math.abs(q.x - p.x) < 3).length >= Math.max(3, side.length * 0.5));
  return aligned(pieces.filter((p) => p.x + p.w <= cut + 1)) && aligned(pieces.filter((p) => p.x >= cut - 1)) ? cut : null;
}

/** Works out a page's columns and lines from the boxes of its words, in any unit. */
export function arrange(boxes: Piece[], width: number, height: number, oneColumn = false): PageLines {
  let pieces = piecesOf(boxes);
  // Only real stretches of text tell where the columns are, not labels in a figure.
  const stretches = (all: Piece[]) => all.filter((p) => p.w >= width * 0.12);
  let long = stretches(pieces);

  let cuts: number[] = [];
  if (!oneColumn && long.length) {
    const first = gutterOf(long, 0, width);
    if (first !== null) {
      const left = gutterOf(long.filter((p) => p.x + p.w <= first + 1), 0, first);
      const right = gutterOf(long.filter((p) => p.x >= first - 1), first, width);
      cuts = [left, first, right].filter((c) => c !== null);
    } else {
      // The last page of a two-column paper often has text in its first column only.
      const x0 = Math.min(...long.map((p) => p.x));
      const x1 = Math.max(...long.map((p) => p.x + p.w));
      if (long.length >= 3 && (x1 < width * 0.52 || x0 > width * 0.48)) cuts = [width / 2];
    }
  }

  pieces = piecesOf(boxes, cuts);
  long = stretches(pieces);

  const colOf = (p: Piece) => {
    if (!cuts.length) return 0;
    if (cuts.some((c) => p.x < c - 1 && p.x + p.w > c + 1)) return -1;
    return cuts.filter((c) => p.x + p.w / 2 > c).length;
  };

  // Pieces on the same line of the same column are one line: words set far apart, an equation.
  const groups = new Map<number, Piece[]>();
  for (const p of pieces.sort((a, b) => a.y - b.y)) {
    const col = colOf(p);
    let group = groups.get(col);
    if (!group) groups.set(col, (group = []));
    const last = group[group.length - 1];
    if (last && last.y + last.h - p.y > 0.4 * Math.min(last.h, p.h)) grow(last, p);
    else group.push({ ...p });
  }

  const columns = cuts.length
    ? Array.from({ length: cuts.length + 1 }, (_, i) => {
        const [lo, hi] = [i ? cuts[i - 1] : 0, i < cuts.length ? cuts[i] : width];
        const own = long.filter((p) => colOf(p) === i);
        if (own.length) {
          const x = Math.min(...own.map((p) => p.x));
          return { x, w: Math.max(...own.map((p) => p.x + p.w)) - x };
        }
        // An empty column mirrors the other one.
        const other = long.filter((p) => colOf(p) >= 0);
        const x0 = Math.min(...other.map((p) => p.x));
        const x1 = Math.max(...other.map((p) => p.x + p.w));
        return other.length && cuts.length === 1 ? { x: width - x1, w: x1 - x0 } : { x: lo, w: hi - lo };
      })
    : [];

  const steps: number[] = [];
  const heights: number[] = [];
  let all: { l: Piece; col: number; long: boolean; wide: number }[] = [];
  for (const [col, group] of groups) {
    const wide = col < 0 || !columns.length ? width * 0.6 : columns[col].w;
    group.forEach((l, i) => {
      const long = l.w >= wide * 0.5;
      const next = group[i + 1];
      if (long) heights.push(l.h);
      if (long && next && next.w >= wide * 0.5) {
        const d = next.y - l.y;
        if (d < l.h * 2.5) steps.push(d);
      }
      all.push({ l, col, long, wide });
    });
  }
  const tall = median(heights);
  // Lines closer than their letters are tall are the parts of an equation.
  const pitch = usual(steps.filter((d) => d > tall * 0.95)) || tall * 1.2 || DEFAULT_PITCH * height;

  // Text across the page can have shorter lines among its own, or a wide space just where the
  // columns are split: lines on one side only, or one line in two halves, between two across.
  if (columns.length) {
    all.sort((a, b) => a.l.y - b.l.y);
    let from = -1;
    for (let i = 0; i < all.length; i++) {
      if (all[i].col >= 0) continue;
      const between = from >= 0 ? all.slice(from + 1, i) : [];
      const close = all.slice(from + 1, i + 1).every((a, k) => a.l.y - all[from + k]?.l.y < pitch * 3);
      const oneSide = between.every((a) => a.col === between[0].col);
      const oneLine = between.every((a) => Math.abs(a.l.y - between[0].l.y) < a.l.h * 0.5);
      if (from >= 0 && close && (oneSide || oneLine)) {
        between.forEach((a) => (a.col = -1));
        if (oneLine) between.slice(1).forEach((a) => (grow(between[0].l, a.l), (a.l.w = 0)));
      }
      from = i;
    }
    all = all.filter((a) => a.l.w > 0);
  }

  let kept: PageLine[] = [];
  const anchors = all.filter((a) => a.long);
  for (const { l, col, long, wide } of all) {
    const nearest = (cols: (c: number) => boolean) => Math.min(...anchors.filter((a) => cols(a.col)).map((a) => Math.abs(a.l.y - l.y)));
    // A short line that goes with text across the page, such as a heading or a caption's last
    // line, isn't the first column's.
    const joins = !long && col >= 0 && columns.length > 0 && nearest((c) => c < 0) < nearest((c) => c >= 0);
    const own = joins ? -1 : col;
    // Skip page numbers and a figure's labels: short, no bigger than the text, and with no line
    // of it next to them.
    if (l.w >= wide * 0.3 || l.h > tall * 1.25 || nearest((c) => c === own) < Math.max(pitch, l.h * 1.2) * 1.8) kept.push({ ...l, col: own });
  }

  // The rows of a tall equation overlap: take the ones that start together as one.
  const last = new Map<number, PageLine>();
  kept.sort((a, b) => a.y - b.y);
  kept = kept.filter((l) => {
    const above = last.get(l.col);
    if (above && l.y - above.y < pitch * 0.6) return grow(above, l), false;
    last.set(l.col, l);
    return true;
  });

  // Down each column in turn, stopping at every line that crosses them.
  const across = kept.filter((l) => l.col < 0).map((l) => l.y + l.h / 2);
  const band = (l: PageLine) => across.filter((y) => y < l.y + l.h / 2).length;
  const order = kept.map((l) => ({ l, band: band(l), col: l.col < 0 ? 99 : l.col }));
  order.sort((a, b) => a.band - b.band || a.col - b.col || a.l.y - b.l.y);

  const share = (p: number) => Math.min(Math.max(p / height, 0.006), 0.08);
  return {
    lines: order.map(({ l }) => ({ x: l.x / width, y: l.y / height, w: l.w / width, h: l.h / height, col: l.col })),
    columns: columns.map((c) => ({ x: c.x / width, w: c.w / width })),
    pitch: share(pitch),
    sure: steps.filter((d) => Math.abs(d - pitch) < pitch * 0.03).length,
  };
}

/** A line of 14 points on a Letter page: for pages without text, such as a scan not read yet. */
const DEFAULT_PITCH = 0.0177;
export const NO_LINES: PageLines = { lines: [], columns: [], pitch: DEFAULT_PITCH, sure: 0 };

const found = new WeakMap<object, Map<number, PageLines>>();
const loading = new WeakMap<object, Map<number, Promise<PageLines>>>();
const inner = (paper: LoadedPaper): object => (paper.kind === "pdf" ? paper.doc : paper.book);
// A scanned page gets its lines when it's recognized.
onOcr((doc, page) => {
  found.get(doc)?.delete(page);
  loading.get(doc)?.delete(page);
});

/** A page's lines, if they're known already. */
export const knownLines = (paper: LoadedPaper, page: number): PageLines | undefined => found.get(inner(paper))?.get(page);

function keep(paper: LoadedPaper, page: number, lines: PageLines) {
  const key = inner(paper);
  let pages = found.get(key);
  if (!pages) found.set(key, (pages = new Map()));
  pages.set(page, lines);
  return lines;
}

/** Finds a page's lines. A page of a book is read off the screen, so it has to be in the viewer. */
export function pageLines(paper: LoadedPaper, page: number, viewer: HTMLElement): Promise<PageLines> {
  const known = knownLines(paper, page);
  if (known) return Promise.resolve(known);
  if (paper.kind === "epub") {
    const el = viewer.querySelector<HTMLElement>(`.pdf-page[data-page="${page + 1}"]`);
    const flow = el?.querySelector<HTMLElement>(".epub-text");
    return Promise.resolve(el && flow ? keep(paper, page, bookLines(el, flow)) : NO_LINES);
  }
  let pages = loading.get(paper.doc);
  if (!pages) loading.set(paper.doc, (pages = new Map()));
  const got = pages.get(page);
  if (got) return got;
  const reading: Promise<PageLines> = pageText(paper.doc, page).then((pt) => {
    const lines = arrange(
      pt.items.filter((i) => i.flat && i.w > 0 && i.h > 0 && i.str.trim()),
      pt.width,
      pt.height,
    );
    // Recognized meanwhile: what this read is out of date.
    return pages.get(page) === reading ? keep(paper, page, lines) : lines;
  });
  pages.set(page, reading);
  return reading;
}

function bookLines(page: HTMLElement, flow: HTMLElement): PageLines {
  const box = page.getBoundingClientRect();
  const boxes: Piece[] = [];
  const range = document.createRange();
  const walker = document.createTreeWalker(flow, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.nodeValue?.trim()) continue;
    range.selectNodeContents(n);
    // The page shows one stretch of the chapter; the rest is laid out to its sides.
    for (const r of range.getClientRects()) {
      if (r.width > 0.5 && r.height > 0.5 && r.left >= box.left && r.right <= box.right + 1) boxes.push({ x: r.left - box.left, y: r.top - box.top, w: r.width, h: r.height });
    }
  }
  return arrange(boxes, box.width, box.height, true);
}

/** The part of the page the ruler covers: a column (`col`), or all of it (-1). */
export interface Strip {
  col: number;
  x: number;
  w: number;
}

const ALL: Strip = { col: -1, x: 0, w: 1 };

/** A column with half the gutter around it, so the bars reach a little past the text. */
export function stripOf(page: PageLines, col: number): Strip {
  const c = page.columns[col];
  if (!c) return ALL;
  const gaps = page.columns.slice(1).map((b, i) => b.x - (page.columns[i].x + page.columns[i].w));
  const pad = Math.min(Math.max(Math.min(...gaps) / 2, 0.005), 0.02);
  const x = Math.max(0, c.x - pad);
  return { col, x, w: Math.min(1, c.x + c.w + pad) - x };
}

/** What to cover with the pointer at (x, y): its column, or the page at a title or a wide figure. */
export function stripAt(page: PageLines, x: number, y: number): Strip {
  if (!page.columns.length) return ALL;
  let across = Infinity;
  let within = Infinity;
  for (const l of page.lines) {
    const d = Math.max(0, l.y - y, y - (l.y + l.h));
    if (l.col < 0) across = Math.min(across, d);
    // Labels in a figure that spans the page don't make it a column.
    else if (l.w >= page.columns[l.col].w * 0.5) within = Math.min(within, d);
  }
  if (across < within || within > page.pitch * 2.5) return ALL;
  let col = 0;
  page.columns.forEach((c, i) => {
    const before = page.columns[i - 1];
    if (before && x > (before.x + before.w + c.x) / 2) col = i;
  });
  return stripOf(page, col);
}

// --- How tall a line is -----------------------------------------------------------------------

/**
 * The ruler keeps one size through a document, so it's measured in lines of its ordinary text:
 * sized by the lines under it, it would jump at every list, abstract and block of code.
 */
const spacings = new WeakMap<object, number>();
const measuring = new WeakMap<object, Promise<void>>();
const SAMPLE = 8;
onOcr((doc) => measuring.delete(doc));

/** The document's line spacing, in pixels at scale 1; undefined until `measureLines` is done. */
export const lineSpacing = (paper: LoadedPaper): number | undefined => (paper.kind === "epub" ? paper.book.pitch : spacings.get(paper.doc));

/** Finds a PDF's line spacing from pages spread through it, or from page `near` when those have no text. */
export function measureLines(paper: LoadedPaper, near: number, viewer: HTMLElement): Promise<void> {
  if (paper.kind === "epub" || spacings.has(paper.doc)) return Promise.resolve();
  let got = measuring.get(paper.doc);
  if (!got) {
    const n = paper.sizes.length;
    const spread = [...new Set(Array.from({ length: Math.min(SAMPLE, n) }, (_, i) => Math.floor(((i + 0.5) * n) / Math.min(SAMPLE, n))))];
    const read = async (pages: number[]) => {
      const seen = await Promise.all(pages.map(async (p) => ({ p, lines: await pageLines(paper, p, viewer).catch(() => NO_LINES) })));
      return seen.filter((s) => s.lines.sure > 0).map(({ p, lines }) => ({ pitch: lines.pitch * paper.sizes[p].height, sure: lines.sure }));
    };
    got = (async () => {
      let pages = await read(spread);
      if (!pages.length) pages = await read([near]);
      let best = 0;
      let votes = 0;
      for (const a of pages) {
        const n = pages.reduce((sum, b) => sum + (Math.abs(b.pitch - a.pitch) < a.pitch * 0.03 ? b.sure : 0), 0);
        if (n > votes) [best, votes] = [a.pitch, n];
      }
      if (best && !spacings.has(paper.doc)) spacings.set(paper.doc, best);
    })();
    measuring.set(paper.doc, got);
  }
  return got;
}
