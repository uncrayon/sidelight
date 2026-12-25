// The library as something to search: every paper's text, kept by the app (src-tauri/src/shelf.rs)
// for the search on the start page and for models that may look beyond the paper being read.
import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import type { Provider, ShelfPaper } from "./ai";
import { usesTools } from "./ai";
import { closeDocument, openDocument, recognizedPages, textsOf, type LoadedPaper } from "./document";
import { readDocumentPath } from "./files";
import { fingerprint } from "./hash";
import { findPaper, library, numbersOn, savePaper, sourceLabel, type PaperEntry } from "./library";
import { disposeRecognition, recognitionOf } from "./ocr";
import type { ChatScope, LibraryScope } from "./paperData";
import { inTauri } from "./platform";

// ---- Saving texts ---------------------------------------------------------------------------

/** Development only: a plain browser keeps the texts of the papers opened since it loaded. */
const devTexts = new Map<string, string[]>();
const stored = new Map<string, Promise<boolean>>();

/**
 * Hands an open document's text to the app, once, and again when more of its scanned pages have
 * been recognized. Resolves false when it couldn't be saved.
 */
export async function storeText(paper: LoadedPaper): Promise<boolean> {
  const [pages, recognized] = await Promise.all([textsOf(paper), recognizedPages(paper)]);
  const key = `${paper.id}:${recognized.length}`;
  let done = stored.get(key);
  if (!done) {
    const title = findPaper(paper.id)?.title || paper.title || paper.fileName;
    done = (inTauri() ? invoke<void>("text_store", { id: paper.id, title, pages }) : Promise.resolve(void devTexts.set(paper.id, pages))).then(
      () => inTauri(),
      (e) => {
        console.error(e);
        stored.delete(key);
        return false;
      },
    );
    stored.set(key, done);
    if (paper.kind === "pdf") learnNumbers(paper.id, pages[0] ?? "");
  }
  return done;
}

/** Notes the numbers on a paper's first page, unless they're known. */
function learnNumbers(id: string, firstPage: string) {
  const entry = findPaper(id);
  if (!entry || entry.arxiv || entry.doi) return;
  const found = numbersOn(firstPage);
  if (found.arxiv || found.doi) savePaper({ id, ...found });
}

/** How many papers still have to be read before the search covers them. */
let left = 0;
const listeners = new Set<() => void>();
const setLeft = (n: number) => {
  left = n;
  listeners.forEach((l) => l());
};
export const usePreparing = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => left,
  );

const rest = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Reads the papers whose text isn't saved yet: those opened before Sidelight searched the
 * library. One at a time in the background, once per start; a file that has moved is left out.
 */
export async function prepareLibrary() {
  if (!inTauri()) return;
  await library.loaded;
  const have = new Set(await invoke<string[]>("text_list").catch(() => []));
  const missing = library.get().value.papers.filter((p) => !have.has(p.id) && p.source.path);
  setLeft(missing.length);
  for (const entry of missing) {
    await rest(400);
    // Removed, or opened by the reader, in the meantime.
    if (findPaper(entry.id) && ![...stored.keys()].some((k) => k.startsWith(entry.id))) await readClosed(entry).catch((e) => console.warn(entry.fileName, e));
    setLeft(left - 1);
  }
}

/** Whether a library paper's text can be read by a model now, reading it from its file if need be. */
export async function ensureText(entry: PaperEntry): Promise<boolean> {
  if (!inTauri()) return true;
  const saved = async () => (await invoke<string[]>("text_list")).includes(entry.id);
  if (await saved()) return true;
  if (entry.source.path) await readClosed(entry).catch(() => {});
  return saved();
}

async function readClosed(entry: PaperEntry) {
  const file = await readDocumentPath(entry.source.path!);
  if (fingerprint(file.data) !== entry.id) return; // another version of the file
  const paper = await openDocument(file.data, file.name, entry.id);
  try {
    // A scan's text is what was recognized on it before.
    await recognitionOf(paper)?.loaded;
    await storeText(paper);
  } finally {
    disposeRecognition(paper);
    closeDocument(paper);
  }
}

// ---- Searching ------------------------------------------------------------------------------

export interface ShelfHit {
  paper: string;
  /** Page index, from 0. */
  page: number;
  excerpt: string;
}

const shelfPaper = (p: PaperEntry): ShelfPaper => ({ id: p.id, title: p.title || p.fileName, source: sourceLabel(p), preprint: !!p.preprint });

/** The best pages of the whole library for some words, best first. */
export function searchLibrary(query: string): Promise<ShelfHit[]> {
  const papers = library.get().value.papers.map(shelfPaper);
  if (inTauri()) return invoke<ShelfHit[]>("library_search", { query, papers });
  const q = query.toLowerCase().trim();
  const hits = [...devTexts].flatMap(([paper, pages]) =>
    pages.flatMap((text, page) => {
      const at = text.toLowerCase().indexOf(q);
      return at < 0 ? [] : [{ paper, page, excerpt: `…${text.slice(Math.max(0, at - 60), at + 120).replace(/\s+/g, " ")}…` }];
    }),
  );
  return Promise.resolve(q ? hits.slice(0, 30) : []);
}

// ---- What a chat may use --------------------------------------------------------------------

/** Which of a chat's two choices a model goes by; see ChatScope. */
export const scopeKey = (p: Provider | null): keyof ChatScope => (usesTools(p) ? "tools" : "api");

/** Where this chat's answers may look, with the defaults: all of it for Claude and Codex unless Settings says no, none for API models. */
export function scopeFor(chosen: ChatScope | undefined, provider: Provider | null, byDefault: boolean): LibraryScope {
  return chosen?.[scopeKey(provider)] ?? (usesTools(provider) && byDefault ? "all" : "none");
}

/** The library's papers besides the one being read, the ones read last first. */
export const otherPapers = (papers: PaperEntry[], self: string) => papers.filter((p) => p.id !== self).sort((a, b) => b.openedAt - a.openedAt);

/** The papers a question sends along to look in; null when there are none. */
export function libraryFor(scope: LibraryScope, self: string, focus?: string): { papers: ShelfPaper[]; focus?: string } | null {
  if (scope === "none" && !focus) return null;
  const papers = otherPapers(library.get().value.papers, self).filter((p) => scope === "all" || p.id === focus || (Array.isArray(scope) && scope.includes(p.id)));
  return papers.length ? { papers: papers.map(shelfPaper), ...(focus ? { focus } : {}) } : null;
}
