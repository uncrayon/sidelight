import { pdfjs, textContentOf, type PDFDocumentProxy } from "./pdf";
import { onOcr } from "./ocrText";
import type { Rect } from "./paperData";

/** A box on one page, in fractions of its size. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

// --- Selected text -------------------------------------------------------------------------

/** Joins the many small boxes of a selection into one per line. */
export function mergeLines(rects: DOMRect[]): DOMRect[] {
  const lines: DOMRect[] = [];
  for (const r of [...rects].sort((a, b) => a.top - b.top || a.left - b.left)) {
    const line = lines.find((l) => {
      const overlap = Math.min(l.bottom, r.bottom) - Math.max(l.top, r.top);
      const gap = Math.max(r.left - l.right, l.left - r.right);
      return overlap > 0.5 * Math.min(l.height, r.height) && gap < Math.max(r.height, l.height) * 0.8;
    });
    if (line) {
      const left = Math.min(line.left, r.left);
      const top = Math.min(line.top, r.top);
      const right = Math.max(line.right, r.right);
      const bottom = Math.max(line.bottom, r.bottom);
      lines[lines.indexOf(line)] = new DOMRect(left, top, right - left, bottom - top);
    } else lines.push(r);
  }
  return lines;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** The boxes of the selected text, one per line, on every page the selection crosses. */
export function rangeRects(range: Range, viewer: HTMLElement): Rect[] {
  const out: Rect[] = [];
  for (const page of viewer.querySelectorAll<HTMLElement>(".pdf-page")) {
    if (!range.intersectsNode(page)) continue;
    const layer = page.querySelector(".textLayer, .epub-text");
    if (!layer) continue;
    const box = page.getBoundingClientRect();
    const raw: DOMRect[] = [];
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!range.intersectsNode(n)) continue;
      const r = document.createRange();
      r.selectNodeContents(n);
      if (n === range.startContainer) r.setStart(n, range.startOffset);
      if (n === range.endContainer) r.setEnd(n, range.endOffset);
      for (const c of r.getClientRects()) if (c.width > 0.5 && c.height > 0.5) raw.push(c);
    }
    const index = Number(page.dataset.page) - 1;
    for (const c of mergeLines(raw)) {
      const x = clamp01((c.left - box.left) / box.width);
      const y = clamp01((c.top - box.top) / box.height);
      const w = clamp01((c.right - box.left) / box.width) - x;
      const h = clamp01((c.bottom - box.top) / box.height) - y;
      if (w > 0.002 && h > 0.002) out.push({ p: index, x, y, w, h });
    }
  }
  return out;
}

// --- Where text sits on a page, worked out the way pdf.js lays out its text layer ----------

export interface TextItem {
  str: string;
  /** Top-left corner and size, in PDF units at scale 1. */
  x: number;
  y: number;
  w: number;
  h: number;
  font: string;
  eol: boolean;
  /** Horizontal text only gets boxes; anything rotated is still searched. */
  flat: boolean;
}

export interface PageText {
  width: number;
  height: number;
  items: TextItem[];
}

let ctx: CanvasRenderingContext2D | null = null;
const measurer = () => (ctx ??= document.createElement("canvas").getContext("2d")!);

const ascents = new Map<string, number>();
function ascentOf(font: string, style: { ascent?: number; descent?: number }): number {
  let a = ascents.get(font);
  if (a === undefined) {
    const c = measurer();
    c.font = `30px ${font}`;
    const m = c.measureText("");
    const up = m.fontBoundingBoxAscent;
    const down = Math.abs(m.fontBoundingBoxDescent);
    a = up ? up / (up + down) : style.ascent ? style.ascent : style.descent ? 1 + style.descent : 0.8;
    ascents.set(font, a);
  }
  return a;
}

/** How far into `str` the character at `k` starts, as a fraction of its width. */
function offsetFraction(str: string, font: string, k: number): number {
  if (k <= 0) return 0;
  if (k >= str.length) return 1;
  const c = measurer();
  c.font = `20px ${font}`;
  const all = c.measureText(str).width;
  return all > 0 ? c.measureText(str.slice(0, k)).width / all : k / str.length;
}

const texts = new WeakMap<PDFDocumentProxy, Map<number, Promise<PageText>>>();
// A scanned page's text changes when it's recognized.
onOcr((doc, page) => texts.get(doc)?.delete(page));

export function pageText(doc: PDFDocumentProxy, index: number): Promise<PageText> {
  let pages = texts.get(doc);
  if (!pages) texts.set(doc, (pages = new Map()));
  let got = pages.get(index);
  if (!got) {
    got = (async () => {
      const page = await doc.getPage(index + 1);
      const { pageWidth, pageHeight, pageX, pageY } = page.getViewport({ scale: 1 }).rawDims as {
        pageWidth: number;
        pageHeight: number;
        pageX: number;
        pageY: number;
      };
      const content = await textContentOf(doc, index);
      const flip = [1, 0, 0, -1, -pageX, pageY + pageHeight];
      const items: TextItem[] = [];
      for (const item of content.items) {
        if (!("str" in item)) continue;
        const style = content.styles[item.fontName] ?? { fontFamily: "sans-serif" };
        const tx = pdfjs.Util.transform(flip, item.transform);
        const angle = Math.atan2(tx[1], tx[0]) + ((style as { vertical?: boolean }).vertical ? Math.PI / 2 : 0);
        const fontHeight = Math.hypot(tx[2], tx[3]);
        const font = style.fontFamily;
        items.push({
          str: item.str,
          x: tx[4],
          y: tx[5] - fontHeight * ascentOf(font, style as { ascent?: number; descent?: number }),
          w: item.width,
          h: fontHeight,
          font,
          eol: item.hasEOL,
          flat: Math.abs(angle) < 1e-3,
        });
      }
      return { width: pageWidth, height: pageHeight, items };
    })();
    pages.set(index, got);
  }
  return got;
}

// --- Search ---------------------------------------------------------------------------------

export interface Hit {
  page: number;
  boxes: Box[];
  /** In a book shown at another text size, the numbered page it's on; `page` is the one shown. */
  numbered?: number;
}

/** Lower case, without accents, ligatures split: "cafe" finds "Café", "fi" finds "ﬁ". */
const fold = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();

/** The page's text as one folded string, with where each character came from. */
function pageIndex(pt: PageText) {
  let text = "";
  const from: [number, number][] = []; // [item, char], or [-1, -1] for a space put between items
  const push = (c: string, item: number, k: number) => {
    const space = /\s/.test(c);
    if (space && (text === "" || text.endsWith(" "))) return;
    for (const ch of space ? " " : fold(c)) {
      text += ch;
      from.push([item, k]);
    }
  };
  pt.items.forEach((it, i) => {
    let str = it.str;
    const next = pt.items[i + 1]?.str ?? "";
    // A word broken across lines: "infor-" then "mation" is searched as "information".
    const hyphenated = it.eol && /[-‐]$/.test(str) && /^\p{Ll}/u.test(next);
    if (hyphenated) str = str.slice(0, -1);
    for (let k = 0; k < str.length; k++) push(str[k], i, k);
    if (it.eol && !hyphenated) push(" ", -1, -1);
  });
  return { text, from };
}

function boxesFor(pt: PageText, from: [number, number][], start: number, end: number): Box[] {
  const spans = new Map<number, [number, number]>();
  for (let j = start; j < end; j++) {
    const [item, k] = from[j];
    if (item < 0) continue;
    const s = spans.get(item);
    spans.set(item, s ? [Math.min(s[0], k), Math.max(s[1], k)] : [k, k]);
  }
  const boxes: Box[] = [];
  for (const [i, [a, b]] of spans) {
    const it = pt.items[i];
    if (!it.flat) continue;
    const x0 = it.x + it.w * offsetFraction(it.str, it.font, a);
    const x1 = it.x + it.w * offsetFraction(it.str, it.font, b + 1);
    boxes.push({ x: x0 / pt.width, y: it.y / pt.height, w: Math.max(0, x1 - x0) / pt.width, h: it.h / pt.height });
  }
  return boxes;
}

/**
 * Finds `query` on every page, in order. Calls `onHits` as pages are done, so counts can
 * show while a long paper is searched; `cancelled` stops it early.
 */
export async function searchPaper(doc: PDFDocumentProxy, query: string, onHits: (hits: Hit[], done: boolean) => void, cancelled: () => boolean) {
  const q = fold(query).replace(/\s+/g, " ").trim();
  const hits: Hit[] = [];
  if (!q) return onHits(hits, true);
  let shown = 0;
  for (let i = 0; i < doc.numPages; i++) {
    const pt = await pageText(doc, i);
    if (cancelled()) return;
    const { text, from } = pageIndex(pt);
    for (let at = text.indexOf(q); at >= 0; at = text.indexOf(q, at + q.length)) {
      hits.push({ page: i, boxes: boxesFor(pt, from, at, at + q.length) });
    }
    if (hits.length !== shown && (i % 4 === 3 || hits.length - shown > 20)) {
      shown = hits.length;
      onHits(hits.slice(), false);
    }
  }
  onHits(hits, true);
}

// --- Text near a point, for link previews ----------------------------------------------------

interface Line {
  x: number;
  y: number;
  h: number;
  text: string;
}

function linesOf(items: TextItem[]): Line[] {
  const sorted = items.filter((i) => i.flat && i.str.trim()).sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: { y: number; h: number; items: TextItem[] }[] = [];
  for (const it of sorted) {
    const row = rows.find((r) => Math.abs(r.y - it.y) < it.h * 0.5);
    if (row) row.items.push(it);
    else rows.push({ y: it.y, h: it.h, items: [it] });
  }
  return rows
    .map((r) => {
      // Left to right, whatever order the items' heights put them in.
      const row = r.items.sort((a, b) => a.x - b.x);
      let text = "";
      let end = -Infinity;
      for (const it of row) {
        const gap = it.x - end;
        text += (text && gap > it.h * 0.15 && !text.endsWith(" ") && !it.str.startsWith(" ") ? " " : "") + it.str;
        end = Math.max(end, it.x + it.w);
      }
      return { x: row[0].x, y: r.y, h: r.h, text };
    })
    .sort((a, b) => a.y - b.y);
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NOT_NAMES = new Set(["et", "al", "and", "see", "e.g", "cf", "in", "the"]);

/**
 * The line a link lands on. Many PDFs put the target a line or two above the entry it means,
 * so look nearby for the link's own label first: "[12]" finds the line starting "[12]" or "12.",
 * and "Smith et al., 2020" one starting "Smith".
 */
function startLine(lines: Line[], destY: number, label: string): number {
  const near = (l: Line) => l.y >= destY - l.h * 4 && l.y <= destY + l.h * 8;
  const digits = /^\W*(\d+)[\W\d]*$/.exec(label)?.[1];
  // A year, as in "(2020)", isn't a reference number.
  const num = digits && Number(digits) < 1000 ? digits : null;
  const name = digits ? null : label.split(/[^\p{L}'’-]+/u).find((w) => w.length > 1 && !NOT_NAMES.has(w.toLowerCase()));
  const pattern = num ? new RegExp(`^\\s*[[(]?${num}(?:[\\]).]|\\s)`) : name ? new RegExp(`^\\s*(?:\\[[^\\]]*\\]\\s*)?${escape(name)}`, "iu") : null;
  if (pattern) {
    const i = lines.findIndex((l) => near(l) && pattern.test(l.text));
    if (i >= 0) return i;
  }
  return lines.findIndex((l) => l.y + l.h * 0.5 >= destY - 2);
}

/** The words a link covers, such as "[12]" or "Smith et al., 2020". */
export async function textUnder(doc: PDFDocumentProxy, page: number, box: Box): Promise<string> {
  const pt = await pageText(doc, page);
  const bx = box.x * pt.width;
  const by = box.y * pt.height;
  const bw = box.w * pt.width;
  const bh = box.h * pt.height;
  const parts = pt.items
    // Items the link really covers, not a neighbour it grazes: "[10, 13, 20]" is often three links.
    .filter((i) => i.flat && i.str.trim() && i.y < by + bh && i.y + i.h > by && Math.min(i.x + i.w, bx + bw) - Math.max(i.x, bx) >= Math.min(i.w, bw) * 0.5)
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map((i) => {
      // One item can be a whole line, or a whole "[9, 10, 13]": keep the words whose middles
      // fall inside the link, estimating where each word sits from its share of the characters.
      const words = [...i.str.matchAll(/\S+/g)];
      if (i.w <= 0 || words.length < 2) return i.str;
      const per = i.w / i.str.length;
      const middle = (m: RegExpMatchArray) => i.x + ((m.index ?? 0) + m[0].length / 2) * per;
      const inside = words.filter((m) => middle(m) >= bx && middle(m) <= bx + bw);
      if (inside.length) return inside.map((m) => m[0]).join(" ");
      const centre = bx + bw / 2;
      return words.reduce((a, b) => (Math.abs(middle(b) - centre) < Math.abs(middle(a) - centre) ? b : a))[0];
    });
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * The text inside a box the reader drew, `box` in fractions of the page: the words whose middles
 * fall in it, a line break between lines.
 */
export async function textInArea(doc: PDFDocumentProxy, page: number, box: Box): Promise<string> {
  const pt = await pageText(doc, page);
  const [bx, by, bw, bh] = [box.x * pt.width, box.y * pt.height, box.w * pt.width, box.h * pt.height];
  const items = pt.items
    .filter((i) => i.flat && i.str.trim() && i.y + i.h / 2 >= by && i.y + i.h / 2 <= by + bh && i.x < bx + bw && i.x + i.w > bx)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  let out = "";
  let lastY: number | null = null;
  for (const i of items) {
    const per = i.str.length ? i.w / i.str.length : 0;
    const words = [...i.str.matchAll(/\S+/g)].filter((m) => {
      const middle = i.x + ((m.index ?? 0) + m[0].length / 2) * per;
      return middle >= bx && middle <= bx + bw;
    });
    if (!words.length) continue;
    if (lastY !== null) out += Math.abs(i.y - lastY) > i.h / 2 ? "\n" : " ";
    out += words.map((m) => m[0]).join(" ");
    lastY = i.y;
  }
  // Math fonts map brackets and the like to control characters.
  return out.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/[ \t]+/g, " ").trim();
}

/**
 * The text that starts at a link's destination, such as a reference in the bibliography:
 * the lines from that point down to the next entry, in the same column.
 */
export async function textAt(doc: PDFDocumentProxy, page: number, x: number | null, y: number | null, label = ""): Promise<string> {
  const pt = await pageText(doc, page);
  const mid = pt.width / 2;
  const flat = pt.items.filter((i) => i.flat && i.str.trim());
  const twoColumns = flat.filter((i) => i.x > mid + 5).length > 10 && flat.filter((i) => i.x + i.w < mid + 5).length > 10;
  const destX = (x ?? 0) * pt.width;
  const destY = (y ?? 0) * pt.height;
  const inColumn = !twoColumns || x === null ? () => true : destX < mid ? (i: TextItem) => i.x < mid - 5 : (i: TextItem) => i.x >= mid - 5;
  const lines = linesOf(flat.filter(inColumn));
  const start = startLine(lines, destY, label);
  if (start < 0) return "";
  const first = lines[start];
  const second = lines[start + 1];
  const hanging = second && second.x > first.x + 3 && second.y - first.y < first.h * 2.2;
  const picked = [first];
  for (let i = start + 1; i < lines.length && picked.length < 8; i++) {
    const l = lines[i];
    const prev = lines[i - 1];
    if (l.y - prev.y > Math.max(prev.h, l.h) * 2.2) break;
    if (/^\s*(\[\d+\]|\d+\.\s)/.test(l.text)) break;
    if (hanging && l.x <= first.x + 1) break;
    picked.push(l);
  }
  const joined = picked.reduce((acc, l) => (acc && /[-‐]$/.test(acc) && /^\p{Ll}/u.test(l.text) ? acc.slice(0, -1) + l.text : acc ? `${acc} ${l.text}` : l.text), "");
  const tidy = joined.replace(/\s+/g, " ").trim();
  return tidy.length > 700 ? `${tidy.slice(0, 697)}…` : tidy;
}
