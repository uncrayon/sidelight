// The legacy build brings what an older system WebView lacks: the modern one needs Safari 18.4
// or newer just to load, which leaves Macs on Monterey or earlier with an empty window.
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentProxy, RefProxy, TextContent } from "pdfjs-dist/types/src/display/api";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import type { OutlineEntry, PageSize, PdfPaper } from "./document";
import { looksEmpty, ocrLines, ocrPageText, ocrTextContent } from "./ocrText";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export { pdfjs };
export type { PDFDocumentProxy };
export type { LoadedPaper, OutlineEntry, PageSize } from "./document";
export { pageLabel } from "./document";

/** Decoders, character maps and fonts pdf.js loads on demand; see pdfjsAssets in vite.config.ts. */
const assetUrl = (dir: string) => new URL(`pdfjs/${dir}/`, document.baseURI).href;

export async function loadPaper(data: Uint8Array, fileName: string): Promise<Omit<PdfPaper, "id">> {
  const doc = await pdfjs.getDocument({
    data,
    wasmUrl: assetUrl("wasm"),
    cMapUrl: assetUrl("cmaps"),
    standardFontDataUrl: assetUrl("standard_fonts"),
    iccUrl: assetUrl("iccs"),
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  }).promise;
  const [sizes, labels, meta] = await Promise.all([
    pageSizes(doc),
    doc.getPageLabels().catch(() => null),
    doc.getMetadata().catch(() => null),
  ]);
  const info = (meta?.info ?? {}) as { Title?: unknown };
  const title = typeof info.Title === "string" && info.Title.trim() ? info.Title.trim() : null;
  return { kind: "pdf", doc, fileName, title, sizes, labels };
}

/** Sizes of every page at scale 1, in CSS pixels. */
async function pageSizes(doc: PDFDocumentProxy): Promise<PageSize[]> {
  const sizes: PageSize[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    sizes.push({ width: vp.width, height: vp.height });
  }
  return sizes;
}

type RawOutline = { title: string; dest: string | unknown[] | null; items: RawOutline[] };

/** The PDF's bookmarks, flattened, with each entry's 0-based page index. */
export async function loadOutline(doc: PDFDocumentProxy): Promise<OutlineEntry[]> {
  const raw = (await doc.getOutline()) as RawOutline[] | null;
  if (!raw) return [];
  const out: OutlineEntry[] = [];
  const walk = async (items: RawOutline[], level: number) => {
    for (const item of items) {
      out.push({ title: item.title, level, pageIndex: await destPage(doc, item.dest) });
      if (item.items?.length) await walk(item.items, level + 1);
    }
  };
  await walk(raw, 1);
  return out;
}

async function destPage(doc: PDFDocumentProxy, dest: string | unknown[] | null): Promise<number | null> {
  try {
    const explicit = typeof dest === "string" ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || explicit.length === 0) return null;
    const target = explicit[0];
    if (typeof target === "number") return target;
    if (target && typeof target === "object") return await doc.getPageIndex(target as RefProxy);
  } catch {
    // A broken bookmark: show it without a page.
  }
  return null;
}

/** The first page as a small JPEG data URL, for the library. */
export async function renderCover(doc: PDFDocumentProxy, width = 240): Promise<string> {
  const page = await doc.getPage(1);
  const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  await page.render({ canvas, viewport }).promise;
  const url = canvas.toDataURL("image/jpeg", 0.72);
  canvas.width = canvas.height = 0;
  return url;
}

/** Text of every page as the PDF has it, read once per paper. */
const texts = new WeakMap<PDFDocumentProxy, Promise<string[]>>();

export function nativeTexts(doc: PDFDocumentProxy): Promise<string[]> {
  let got = texts.get(doc);
  if (!got) {
    got = (async () => {
      const out: string[] = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        let text = "";
        for (const item of content.items) {
          if (!("str" in item)) continue;
          text += item.str + (item.hasEOL ? "\n" : "");
        }
        out.push(text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim());
      }
      return out;
    })();
    texts.set(doc, got);
  }
  return got;
}

/** Text of every page: the PDF's own, or on a scanned page the text recognized so far. */
export async function pageTexts(doc: PDFDocumentProxy): Promise<string[]> {
  const own = await nativeTexts(doc);
  return own.map((text, i) => {
    const lines = looksEmpty(text) ? ocrLines(doc, i) : undefined;
    return lines?.length ? ocrPageText(lines) : text;
  });
}

/**
 * A page's text with where it sits, for its text layer and for search: the PDF's own, or on a
 * scanned page the words recognized on it.
 */
export async function textContentOf(doc: PDFDocumentProxy, index: number): Promise<TextContent> {
  const page = await doc.getPage(index + 1);
  const own = await page.getTextContent();
  if (ocrLines(doc, index)?.length && looksEmpty(own.items.map((i) => ("str" in i ? i.str : "")).join(""))) {
    const recognized = await ocrTextContent(doc, index);
    if (recognized) return recognized;
  }
  return own;
}
