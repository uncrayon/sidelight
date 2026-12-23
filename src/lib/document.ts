import { loadOutline, loadPaper, nativeTexts, pageTexts, renderCover, type PDFDocumentProxy } from "./pdf";
import { looksEmpty, ocrPages } from "./ocrText";
import { PAGE, loadEpub, looksLikeEpub, type EpubBook } from "./epub";
import { searchPaper, textInArea, type Box, type Hit } from "./geometry";
import type { ChatTurn } from "./ai";
import type { Quote } from "./paperData";

/**
 * An open document, PDF or EPUB, as the reader sees it: pages of known sizes, their text, an
 * outline. What only one kind has stays on `doc` (PDF) or `book` (EPUB).
 */

export interface PageSize {
  width: number;
  height: number;
}

export interface OutlineEntry {
  title: string;
  level: number;
  pageIndex: number | null;
}

interface Common {
  /** A fingerprint of the file's bytes: see library.ts. */
  id: string;
  fileName: string;
  title: string | null;
  sizes: PageSize[];
  labels: string[] | null;
}

export type PdfPaper = Common & { kind: "pdf"; doc: PDFDocumentProxy };
export type EpubPaper = Common & { kind: "epub"; book: EpubBook };
export type LoadedPaper = PdfPaper | EpubPaper;

/** Opens a PDF or an EPUB, telling them apart by their first bytes. */
export async function openDocument(data: Uint8Array, fileName: string, id: string, onProgress?: (done: number) => void): Promise<LoadedPaper> {
  if (looksLikeEpub(data)) {
    const book = await loadEpub(data, onProgress);
    const sizes = Array.from({ length: book.pages }, () => ({ width: PAGE.width, height: PAGE.height }));
    return { kind: "epub", id, fileName, title: book.title, sizes, labels: null, book };
  }
  return { ...(await loadPaper(data, fileName)), id };
}

/** A book with its pages laid out at another text size; null when `cancelled` says so first. */
export async function atTextSize(paper: EpubPaper, size: number, cancelled?: () => boolean): Promise<EpubPaper | null> {
  const book = await paper.book.resize(size, cancelled);
  return book && { ...paper, book, sizes: Array.from({ length: book.pages }, () => ({ width: PAGE.width, height: PAGE.height })) };
}

/** "book" or "paper", for the words around it. */
export const nounOf = (p: LoadedPaper) => (p.kind === "epub" ? "book" : "paper");

export function pageLabel(paper: LoadedPaper, index: number): string {
  return paper.labels?.[index] || String(index + 1);
}

/** Every page's text: a PDF's own, and on its scanned pages the text recognized so far. */
export function textsOf(paper: LoadedPaper): Promise<string[]> {
  return paper.kind === "pdf" ? pageTexts(paper.doc) : Promise.resolve(paper.book.texts);
}

/** Every page's own text, without what was recognized: for telling scanned pages apart. */
export function nativeTextsOf(paper: LoadedPaper): Promise<string[]> {
  return paper.kind === "pdf" ? nativeTexts(paper.doc) : Promise.resolve(paper.book.texts);
}

/** The scanned pages whose text has been recognized. */
export async function recognizedPages(paper: LoadedPaper): Promise<number[]> {
  if (paper.kind !== "pdf") return [];
  const done = new Set(ocrPages(paper.doc));
  return (await scannedPages(paper)).filter((i) => done.has(i));
}

/** The pages of a PDF that are scans: with no text of their own, or next to none. */
export async function scannedPages(paper: LoadedPaper): Promise<number[]> {
  if (paper.kind !== "pdf") return [];
  const own = await nativeTexts(paper.doc);
  return own.flatMap((t, i) => (looksEmpty(t) ? [i] : []));
}

const outlines = new WeakMap<object, Promise<OutlineEntry[]>>();

/** The bookmarks or table of contents, with each entry's page. */
export function outlineOf(paper: LoadedPaper): Promise<OutlineEntry[]> {
  const key = paper.kind === "pdf" ? paper.doc : paper.book;
  let got = outlines.get(key);
  if (!got) {
    got = paper.kind === "pdf" ? loadOutline(paper.doc) : Promise.resolve(paper.book.toc);
    outlines.set(key, got);
  }
  return got;
}

/** A small cover for the library, as a JPEG data URL: the PDF's first page, or the EPUB's cover. */
export async function coverOf(paper: LoadedPaper, width = 240): Promise<string> {
  if (paper.kind === "pdf") return renderCover(paper.doc, width);
  const canvas = document.createElement("canvas");
  const c = canvas.getContext("2d")!;
  const image = paper.book.cover ? await createImageBitmap(paper.book.cover).catch(() => null) : null;
  if (image) {
    canvas.width = width;
    canvas.height = Math.round((image.height / image.width) * width);
    c.drawImage(image, 0, 0, canvas.width, canvas.height);
    image.close();
  } else {
    // No cover: the title on a plain page.
    canvas.width = width;
    canvas.height = Math.round((PAGE.height / PAGE.width) * width);
    c.fillStyle = "#fff";
    c.fillRect(0, 0, canvas.width, canvas.height);
    c.fillStyle = "#333";
    c.font = `600 ${Math.round(width / 11)}px "Ubuntu Sans", sans-serif`;
    const words = (paper.title ?? paper.fileName).split(/\s+/);
    let line = "";
    let y = width / 4;
    for (const w of words) {
      const next = line ? `${line} ${w}` : w;
      if (c.measureText(next).width > width * 0.8 && line) {
        c.fillText(line, width * 0.1, y);
        line = w;
        y += width / 9;
      } else line = next;
    }
    c.fillText(line, width * 0.1, y);
  }
  const url = canvas.toDataURL("image/jpeg", 0.72);
  canvas.width = canvas.height = 0;
  return url;
}

/** Frees what an open document holds. */
export function closeDocument(paper: LoadedPaper) {
  if (paper.kind === "pdf") paper.doc.loadingTask.destroy();
  else paper.book.dispose();
}

/** Lower case, without accents, ligatures split: "cafe" finds "Café", "fi" finds "ﬁ". */
const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

const foldedPages = new WeakMap<string[], { folded: string; from: number[] }[]>();

/** A page's text folded for search, with each folded character's place in the page's text. */
function foldedPage(texts: string[], i: number) {
  let pages = foldedPages.get(texts);
  if (!pages) foldedPages.set(texts, (pages = []));
  if (pages[i]) return pages[i];
  const text = texts[i];
  const out: string[] = [];
  const from: number[] = [];
  let space = false;
  for (let k = 0; k < text.length; k++) {
    const code = text.charCodeAt(k);
    if (code < 128 ? code <= 32 : /\s/.test(text[k])) {
      if (!space) out.push(" "), from.push(k);
      space = true;
      continue;
    }
    space = false;
    const c = code < 128 ? text[k].toLowerCase() : fold(text[k]);
    for (const ch of c) out.push(ch), from.push(k);
  }
  return (pages[i] = { folded: out.join(""), from });
}

/** Finds `query` on every page, in order; see searchPaper. A book's matches are on the pages it shows. */
export async function searchDocument(paper: LoadedPaper, query: string, onHits: (hits: Hit[], done: boolean) => void, cancelled: () => boolean) {
  if (paper.kind === "pdf") return searchPaper(paper.doc, query, onHits, cancelled);
  const q = fold(query).replace(/\s+/g, " ").trim();
  const hits: Hit[] = [];
  if (!q) return onHits(hits, true);
  const { book } = paper;
  let since = performance.now();
  for (let i = 0; i < book.texts.length; i++) {
    if (cancelled()) return;
    const { folded, from } = foldedPage(book.texts, i);
    for (let at = folded.indexOf(q); at >= 0; at = folded.indexOf(q, at + q.length)) {
      hits.push({ ...book.find(i, from[at], from[at + q.length - 1] + 1), numbered: i });
    }
    // Let the page respond now and then, showing the hits so far.
    if (performance.now() - since > 12) {
      onHits(hits.slice(), false);
      await new Promise((r) => setTimeout(r));
      since = performance.now();
    }
  }
  onHits(hits, true);
}

// --- Pictures of pages, for models to look at ---------------------------------------------

/**
 * Pictures go to models at most this many pixels across and this many pixels in all: models
 * scale larger ones down anyway.
 */
export const PICTURE_SIDE = 1568;
const PICTURE_PIXELS = 1.15e6;

/** How much to enlarge an area w × h for its picture: small ones up to `most` times. */
const pictureScale = (w: number, h: number, most: number) => Math.min(most, PICTURE_SIDE / Math.max(w, h), Math.sqrt(PICTURE_PIXELS / (w * h)));

const overlaps = (a: DOMRect, b: { left: number; top: number; width: number; height: number }) =>
  a.right > b.left && a.left < b.left + b.width && a.bottom > b.top && a.top < b.top + b.height;

/** An EPUB page's area on screen, in client pixels. */
function screenBox(pageEl: HTMLElement, area: Box) {
  const b = pageEl.getBoundingClientRect();
  return { left: b.left + area.x * b.width, top: b.top + area.y * b.height, width: area.w * b.width, height: area.h * b.height };
}

/**
 * A picture of an area of a page (`area` in fractions of the page; the whole page by default),
 * as a JPEG data URL. An EPUB's text is already text, so for one this is the pictures under the
 * area, or null when there are none; `pageEl` is the page on screen.
 */
export async function areaImage(paper: LoadedPaper, index: number, area: Box = { x: 0, y: 0, w: 1, h: 1 }, pageEl?: HTMLElement | null): Promise<string | null> {
  const canvas = document.createElement("canvas");
  try {
    if (paper.kind === "pdf") {
      const page = await paper.doc.getPage(index + 1);
      const base = page.getViewport({ scale: 1 });
      const [w, h] = [area.w * base.width, area.h * base.height];
      // Small areas, such as one equation, get up to 4× (288 dpi) so fine print stays legible.
      const scale = pictureScale(w, h, 4);
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const viewport = page.getViewport({ scale, offsetX: -area.x * base.width * scale, offsetY: -area.y * base.height * scale });
      await page.render({ canvas, viewport, background: "#ffffff" }).promise;
    } else {
      if (!pageEl) return null;
      const box = screenBox(pageEl, area);
      const imgs = Array.from(pageEl.querySelectorAll<HTMLImageElement>(".ep-root img")).filter(
        (img) => img.complete && img.naturalWidth > 0 && overlaps(img.getBoundingClientRect(), box),
      );
      if (!imgs.length || box.width < 1 || box.height < 1) return null;
      const k = pictureScale(box.width, box.height, 3);
      canvas.width = Math.round(box.width * k);
      canvas.height = Math.round(box.height * k);
      const c = canvas.getContext("2d")!;
      c.fillStyle = "#ffffff";
      c.fillRect(0, 0, canvas.width, canvas.height);
      for (const img of imgs) {
        const r = img.getBoundingClientRect();
        c.drawImage(img, (r.left - box.left) * k, (r.top - box.top) * k, r.width * k, r.height * k);
      }
    }
    return canvas.toDataURL("image/jpeg", 0.85);
  } finally {
    canvas.width = canvas.height = 0;
  }
}

const pictures = new Map<string, Promise<string | null>>();
const PICTURES_KEPT = 16;

/** A PDF page's picture, or an area's, kept for a while: a chat sends the same ones again. */
export function pdfPicture(paper: LoadedPaper, index: number, area?: Box): Promise<string | null> {
  const key = `${paper.id}:${index}:${area ? [area.x, area.y, area.w, area.h].map((n) => n.toFixed(4)).join(",") : "page"}`;
  let got = pictures.get(key);
  if (got) {
    pictures.delete(key); // newest last
    pictures.set(key, got);
    return got;
  }
  got = areaImage(paper, index, area);
  got.catch(() => pictures.delete(key));
  pictures.set(key, got);
  while (pictures.size > PICTURES_KEPT) pictures.delete(pictures.keys().next().value!);
  return got;
}

/** A boxed quote's picture, if it has one. */
export function quotePicture(paper: LoadedPaper, q: Quote | null | undefined): Promise<string | null> {
  if (q?.image) return Promise.resolve(q.image);
  if (q?.area && paper.kind === "pdf") return pdfPicture(paper, q.area.p, q.area);
  return Promise.resolve(null);
}

/** How many pictures a question carried, without drawing them. */
export const pictureCount = (m: { quote?: Quote | null; pages?: number[] }, paper: LoadedPaper) =>
  (m.quote?.image || (m.quote?.area && paper.kind === "pdf") ? 1 : 0) + (paper.kind === "pdf" ? (m.pages?.length ?? 0) : 0);

/** A question's pictures: its boxed area, then the scanned pages it was about. */
export async function picturesOf(paper: LoadedPaper, m: { quote?: Quote | null; pages?: number[] }): Promise<string[]> {
  const out: (string | null)[] = [];
  if (pictureCount({ quote: m.quote }, paper)) out.push(await quotePicture(paper, m.quote).catch(() => null));
  if (paper.kind === "pdf") for (const p of m.pages ?? []) out.push(await pdfPicture(paper, p).catch(() => null));
  return out.map((u) => u ?? "");
}

/** Pictures per request: the Rust side sends no more than this. */
export const MAX_PICTURES = 8;

/**
 * A chat as the model gets it, the newest questions' pictures included and older ones left as
 * "" so the rest keep their numbers. `extra` pictures go with a question still to come.
 */
export async function chatTurns(
  paper: LoadedPaper,
  msgs: { role: "user" | "assistant"; content: string; prompt?: string; quote?: Quote | null; pages?: number[]; textOnly?: string }[],
  extra = 0,
  /** For a model that can't see pictures: they're all left out, still counted. */
  textOnly = false,
): Promise<ChatTurn[]> {
  let budget = textOnly ? 0 : MAX_PICTURES - extra;
  const turns: ChatTurn[] = msgs.map((m) => ({ role: m.role, content: m.prompt ?? m.content }));
  for (let i = msgs.length - 1; i >= 0; i--) {
    const n = msgs[i].role === "user" && !msgs[i].textOnly ? pictureCount(msgs[i], paper) : 0;
    if (!n) continue;
    turns[i].images = budget >= n ? await picturesOf(paper, msgs[i]) : Array<string>(n).fill("");
    budget -= n;
  }
  return turns;
}

/** The text inside an area of a page, one line per line; empty on a scanned page. */
export async function areaText(paper: LoadedPaper, index: number, area: Box, pageEl?: HTMLElement | null): Promise<string> {
  if (paper.kind === "pdf") return textInArea(paper.doc, index, area);
  const root = pageEl?.querySelector(".ep-root");
  if (!pageEl || !root) return "";
  const box = screenBox(pageEl, area);
  const range = document.createRange();
  const words: { text: string; top: number }[] = [];
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
    range.selectNodeContents(n);
    if (!Array.from(range.getClientRects()).some((r) => overlaps(r, box))) continue;
    for (const m of n.data.matchAll(/\S+/g)) {
      range.setStart(n, m.index ?? 0);
      range.setEnd(n, (m.index ?? 0) + m[0].length);
      const r = range.getBoundingClientRect();
      const [cx, cy] = [r.left + r.width / 2, r.top + r.height / 2];
      if (cx >= box.left && cx <= box.left + box.width && cy >= box.top && cy <= box.top + box.height) words.push({ text: m[0], top: r.top });
    }
  }
  let out = "";
  words.forEach((w, i) => (out += i === 0 ? w.text : (Math.abs(w.top - words[i - 1].top) > 4 ? "\n" : " ") + w.text));
  return out;
}

/** Whether a page has no text of its own: a scan, or a picture-only page. Give it the PDF's own texts. */
export function looksScanned(texts: string[], index: number): boolean {
  return looksEmpty(texts[index] ?? "");
}
