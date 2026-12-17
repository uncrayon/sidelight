import type { PDFDocumentProxy } from "./pdf";
import type { PaperContext } from "./ai";

/** Text of every page, read once per paper. */
const cache = new WeakMap<PDFDocumentProxy, Promise<string[]>>();

export function pageTexts(doc: PDFDocumentProxy): Promise<string[]> {
  let texts = cache.get(doc);
  if (!texts) {
    texts = (async () => {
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
    cache.set(doc, texts);
  }
  return texts;
}

/**
 * The paper as one text with [Page N] markers, N counting from the first page as the viewer
 * does. A paper longer than the provider takes is cut to the pages around `focus`.
 */
export function paperContext(title: string, texts: string[], maxChars: number, focus: number): PaperContext {
  const block = (i: number) => `[Page ${i + 1}]\n${texts[i]}\n`;
  const total = texts.reduce((n, _, i) => n + block(i).length, 0);
  if (total <= maxChars) {
    return { title, text: texts.map((_, i) => block(i)).join("\n"), pages: texts.length, partial: false };
  }
  // Grow outward from the focus page, then keep page order.
  const chosen = new Set<number>();
  let used = 0;
  for (let d = 0; d < texts.length; d++) {
    for (const i of d === 0 ? [focus] : [focus - d, focus + d]) {
      if (i < 0 || i >= texts.length) continue;
      const len = block(i).length;
      if (used + len > maxChars) continue;
      chosen.add(i);
      used += len;
    }
  }
  const text = [...chosen].sort((a, b) => a - b).map(block).join("\n");
  return { title, text, pages: texts.length, partial: true };
}
