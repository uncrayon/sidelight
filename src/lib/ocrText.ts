import type { PDFDocumentProxy, TextContent } from "pdfjs-dist/types/src/display/api";

/**
 * Text recognized on scanned pages (see ocr.ts), kept per open PDF, and laid out the way pdf.js
 * lays out a page's own text: search, selection, highlights and the chat then work on a scan
 * as they do on any PDF.
 */

/**
 * One line as the app saves it: its text, how sure the recognizer was (0 to 1), its box, then
 * its words' boxes one after another (x, y, w, h each), in fractions of the page. The words
 * are the text split at its spaces.
 */
export interface OcrLine {
  t: string;
  c: number;
  b: [number, number, number, number];
  w: number[];
}

const results = new WeakMap<PDFDocumentProxy, Map<number, OcrLine[]>>();
const listeners = new Set<(doc: PDFDocumentProxy, page: number) => void>();

export function ocrLines(doc: PDFDocumentProxy, index: number): OcrLine[] | undefined {
  return results.get(doc)?.get(index);
}

/** The pages recognized so far. */
export function ocrPages(doc: PDFDocumentProxy): number[] {
  return [...(results.get(doc)?.keys() ?? [])].sort((a, b) => a - b);
}

export function setOcrLines(doc: PDFDocumentProxy, index: number, lines: OcrLine[]) {
  let pages = results.get(doc);
  if (!pages) results.set(doc, (pages = new Map()));
  pages.set(index, lines);
  listeners.forEach((l) => l(doc, index));
}

/** Calls `listener` whenever a page's recognized text arrives. */
export function onOcr(listener: (doc: PDFDocumentProxy, page: number) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A page's recognized text, one line per line. */
export function ocrPageText(lines: OcrLine[]): string {
  return lines.map((l) => l.t).join("\n");
}

/** A page with less of its own text than this is a scan, or a page that's one picture. */
export const looksEmpty = (text: string) => text.replace(/\s+/g, "").length < 20;

const FONT = "sans-serif";
let ascent: number | null = null;

/** How far above its baseline the text layer puts the top of a word: as pdf.js measures it. */
function fontAscent(): number {
  if (ascent !== null) return ascent;
  const c = document.createElement("canvas").getContext("2d");
  let ratio = 0.8;
  if (c) {
    c.font = `30px ${FONT}`;
    const m = c.measureText("");
    const up = m.fontBoundingBoxAscent;
    const down = Math.abs(m.fontBoundingBoxDescent);
    if (up) ratio = up / (up + down);
  }
  return (ascent = ratio);
}

/**
 * The recognized words of a page as pdf.js's text content, in PDF units: one item per word, each
 * as wide as the gap to the next so a selection runs on without breaks.
 */
export async function ocrTextContent(doc: PDFDocumentProxy, index: number): Promise<TextContent | null> {
  const lines = ocrLines(doc, index);
  if (!lines?.length) return null;
  const page = await doc.getPage(index + 1);
  const { pageWidth, pageHeight, pageX, pageY } = page.getViewport({ scale: 1 }).rawDims as {
    pageWidth: number;
    pageHeight: number;
    pageX: number;
    pageY: number;
  };
  const up = fontAscent();
  const items: TextContent["items"] = [];
  for (const line of lines) {
    const words = line.t.split(" ");
    words.forEach((str, k) => {
      const [x, y, w, h] = line.w.slice(4 * k, 4 * k + 4);
      if (h === undefined) return;
      const last = k === words.length - 1;
      const next = last ? undefined : line.w[4 * (k + 1)];
      const height = h * pageHeight;
      const width = (next !== undefined && next > x ? next - x : w) * pageWidth;
      const baseline = (y + h * up) * pageHeight;
      items.push({
        str: last ? str : `${str} `,
        dir: "ltr",
        width,
        height,
        transform: [height, 0, 0, height, pageX + x * pageWidth, pageY + pageHeight - baseline],
        fontName: FONT,
        hasEOL: last,
      });
    });
  }
  return { items, styles: { [FONT]: { fontFamily: FONT, ascent: up, descent: up - 1, vertical: false } }, lang: null } as TextContent;
}
