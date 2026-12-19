import { ai, type PaperContext, type Provider } from "./ai";
import { inTauri } from "./platform";
import { outlineOf, recognizedPages, textsOf, type LoadedPaper, type OutlineEntry } from "./document";

/**
 * A document this long or longer is a book: it's not sent whole with every question. The model
 * gets its contents and the pages around where the reader is, and searches the rest.
 * 200,000 characters is about 50,000 tokens, a long paper with its appendices.
 */
export const WHOLE_CHARS = 200_000;
/** Pages around the reader sent with a book: about 10,000 tokens. */
const WINDOW_CHARS = 40_000;
/** The table of contents sent with a book, at most. */
const CONTENTS_CHARS = 10_000;

const block = (texts: string[], i: number) => `[Page ${i + 1}]\n${texts[i]}\n`;

export const hasText = (texts: string[]) => texts.some((t) => t.trim());

/**
 * The paper as one text with [Page N] markers, N counting from the first page as the viewer
 * does. A paper longer than `maxChars` is cut to the pages around `focus`.
 */
export function paperContext(title: string, texts: string[], maxChars: number, focus: number): PaperContext {
  const total = texts.reduce((n, _, i) => n + block(texts, i).length, 0);
  if (total <= maxChars) {
    return { title, text: texts.map((_, i) => block(texts, i)).join("\n"), pages: texts.length, partial: false };
  }
  const chosen = around(texts, focus, focus, [0, texts.length - 1], maxChars);
  return { title, text: chosen.map((i) => block(texts, i)).join("\n"), pages: texts.length, partial: true };
}

/** Pages from `start` outward within `range`, always with `focus`, up to `maxChars`; in page order. */
function around(texts: string[], start: number, focus: number, [lo, hi]: [number, number], maxChars: number): number[] {
  const chosen = new Set<number>();
  let used = 0;
  const take = (i: number) => {
    if (i < lo || i > hi || chosen.has(i)) return;
    const len = block(texts, i).length;
    if (used + len > maxChars && chosen.size) return;
    chosen.add(i);
    used += len;
  };
  take(Math.min(hi, Math.max(lo, focus)));
  for (let d = 0; d <= hi - lo; d++) for (const i of d === 0 ? [start] : [start - d, start + d]) take(i);
  return [...chosen].sort((a, b) => a - b);
}

/**
 * The chapter `focus` is in, as first and last page: from the last outline entry at or before it,
 * at the top level that has several entries (a book's lone title entry isn't a chapter), to
 * just before the next.
 */
export function chapterOf(outline: OutlineEntry[] | null, focus: number, pages: number): [number, number] | null {
  const marks = (outline ?? []).filter((e) => e.pageIndex !== null && e.pageIndex < pages);
  const levels = [...new Set(marks.map((e) => e.level))].sort((a, b) => a - b);
  const level = levels.find((l) => marks.filter((e) => e.level === l).length >= 3);
  if (level === undefined) return null;
  const starts = [...new Set(marks.filter((e) => e.level <= level).map((e) => e.pageIndex as number))].sort((a, b) => a - b);
  let first = 0;
  let last = pages - 1;
  for (const p of starts) {
    if (p <= focus) first = p;
    else {
      last = p - 1;
      break;
    }
  }
  return [first, Math.max(first, last)];
}

/** The outline as an indented list with pages, dropping the deepest levels until it fits. */
export function contentsText(outline: OutlineEntry[] | null): string {
  let entries = (outline ?? []).filter((e) => e.title.trim());
  const line = (e: OutlineEntry) =>
    `${"  ".repeat(Math.max(0, e.level - 1))}- ${e.title.trim().replace(/\s+/g, " ")}${e.pageIndex !== null ? ` (p. ${e.pageIndex + 1})` : ""}`;
  for (;;) {
    const text = entries.map(line).join("\n");
    if (text.length <= CONTENTS_CHARS) return text;
    const deepest = Math.max(...entries.map((e) => e.level));
    const fewer = entries.filter((e) => e.level < deepest);
    if (!fewer.length || deepest <= 1) return text.slice(0, CONTENTS_CHARS);
    entries = fewer;
  }
}

/**
 * A book's pages around the reader: the chapter if it fits, else pages around a spot that moves
 * in steps of six pages, so a chat keeps the same context while the reader turns a page or two.
 */
export function bookWindow(texts: string[], outline: OutlineEntry[] | null, focus: number, maxChars = WINDOW_CHARS): number[] {
  const n = texts.length;
  const range = chapterOf(outline, focus, n) ?? [0, n - 1];
  let chars = 0;
  for (let i = range[0]; i <= range[1]; i++) chars += block(texts, i).length;
  if (chars <= maxChars) return Array.from({ length: range[1] - range[0] + 1 }, (_, k) => range[0] + k);
  const spot = Math.min(range[1], range[0] + Math.round((focus - range[0]) / 6) * 6);
  return around(texts, spot, focus, range, maxChars);
}

const stored = new Map<string, Promise<boolean>>();

/**
 * Hands a book's text to the app, which keeps it for the model to search. Once per book, and
 * again when more of its scanned pages have been recognized (`version`).
 */
function storeBook(id: string, title: string, texts: string[], version = 0): Promise<boolean> {
  if (!inTauri()) return Promise.resolve(false);
  const key = `${id}:${version}`;
  let done = stored.get(key);
  if (!done) {
    done = ai.storeBook(id, title, texts).then(
      () => true,
      (e) => {
        console.error(e);
        stored.delete(key);
        return false;
      },
    );
    stored.set(key, done);
  }
  return done;
}

/** "1–3, 7 and 9" */
export function pageRanges(pages: number[]): string {
  const runs: string[] = [];
  for (let k = 0; k < pages.length; ) {
    let end = k;
    while (end + 1 < pages.length && pages[end + 1] === pages[end] + 1) end++;
    runs.push(end > k ? `${pages[k] + 1}–${pages[end] + 1}` : String(pages[k] + 1));
    k = end + 1;
  }
  return runs.length > 1 ? `${runs.slice(0, -1).join(", ")} and ${runs[runs.length - 1]}` : (runs[0] ?? "");
}

/** What the model is told about text that was recognized on scanned pages. */
function recognizedNote(recognized: number[], pages: number, noun: string): string {
  if (!recognized.length) return "";
  const which = recognized.length === pages ? `This ${noun} is scanned. Its text` : `Page${recognized.length > 1 ? "s" : ""} ${pageRanges(recognized)} ${recognized.length > 1 ? "are scans. Their text" : "is a scan. Its text"}`;
  return `(${which} was recognized automatically and may have errors, mostly in equations, tables and figures.)\n\n`;
}

/**
 * What a question about the paper or book sends: all of it when it's short enough, else the
 * book's contents and the pages around `focus`, with its whole text kept for searching.
 */
export async function documentContext(paper: LoadedPaper, provider: Provider, focus: number): Promise<{ context: PaperContext; texts: string[] }> {
  const [texts, recognized] = await Promise.all([textsOf(paper), recognizedPages(paper)]);
  const title = paper.title ?? paper.fileName;
  const isBook = paper.kind === "epub";
  const total = texts.reduce((n, _, i) => n + block(texts, i).length, 0);
  const whole = Math.min(provider.maxPaperChars, WHOLE_CHARS);
  const note = recognizedNote(recognized, texts.length, total <= whole ? "paper" : "book");
  if (total <= whole) {
    const context = paperContext(title, texts, whole, focus);
    return { context: { ...context, text: note + context.text, kind: isBook ? "book" : "paper" }, texts };
  }
  const outline = await outlineOf(paper).catch(() => []);
  const pages = bookWindow(texts, outline, focus);
  const contents = contentsText(outline);
  const text = `${note}${contents ? `Contents:\n${contents}\n\n` : ""}${pages.map((i) => block(texts, i)).join("\n")}`;
  const kept = await storeBook(paper.id, title, texts, recognized.length);
  return { context: { title, text, pages: texts.length, partial: true, kind: "book", book: kept ? paper.id : null }, texts };
}
