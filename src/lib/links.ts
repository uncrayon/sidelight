import type { PDFDocumentProxy, RefProxy } from "pdfjs-dist/types/src/display/api";
import type { Box } from "./geometry";

/** A link in the PDF: to another place in it (`dest`), or to a web address. */
export interface PageLink {
  box: Box;
  dest?: unknown;
  url?: string;
}

/** Where a link inside the paper goes: a page, and a point on it in fractions when known. */
export interface Target {
  page: number;
  x: number | null;
  y: number | null;
}

const cache = new WeakMap<PDFDocumentProxy, Map<number, Promise<PageLink[]>>>();

export function pageLinks(doc: PDFDocumentProxy, index: number): Promise<PageLink[]> {
  let pages = cache.get(doc);
  if (!pages) cache.set(doc, (pages = new Map()));
  let got = pages.get(index);
  if (!got) {
    got = (async () => {
      const page = await doc.getPage(index + 1);
      const [x0, y0, x1, y1] = page.view;
      const w = x1 - x0;
      const h = y1 - y0;
      const annots = (await page.getAnnotations({ intent: "display" })) as {
        subtype?: string;
        rect?: number[];
        dest?: unknown;
        url?: string;
      }[];
      const links: PageLink[] = [];
      for (const a of annots) {
        if (a.subtype !== "Link" || !a.rect || (!a.dest && !a.url)) continue;
        const [ax, ay, bx, by] = a.rect;
        const box = { x: (Math.min(ax, bx) - x0) / w, y: (y1 - Math.max(ay, by)) / h, w: Math.abs(bx - ax) / w, h: Math.abs(by - ay) / h };
        if (box.w <= 0 || box.h <= 0) continue;
        links.push(a.dest ? { box, dest: a.dest } : { box, url: a.url });
      }
      return links;
    })().catch(() => []);
    pages.set(index, got);
  }
  return got;
}

/** Works out a destination: named, or an explicit [page, kind, …] array. */
export async function resolveDest(doc: PDFDocumentProxy, dest: unknown): Promise<Target | null> {
  try {
    const explicit = typeof dest === "string" ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || !explicit.length) return null;
    const [ref, kind, ...args] = explicit as [unknown, { name?: string } | null, ...(number | null)[]];
    const page = typeof ref === "number" ? ref : await doc.getPageIndex(ref as RefProxy);
    const [x0, y0, x1, y1] = (await doc.getPage(page + 1)).view;
    let left: number | null = null;
    let top: number | null = null;
    switch (kind?.name) {
      case "XYZ":
        [left = null, top = null] = args;
        break;
      case "FitH":
      case "FitBH":
        [top = null] = args;
        break;
      case "FitR":
        left = args[0] ?? null;
        top = args[3] ?? null;
        break;
    }
    const frac = (v: number) => Math.min(1, Math.max(0, v));
    return {
      page,
      x: left === null ? null : frac((left - x0) / (x1 - x0)),
      y: top === null ? null : frac((y1 - top) / (y1 - y0)),
    };
  } catch {
    return null;
  }
}
