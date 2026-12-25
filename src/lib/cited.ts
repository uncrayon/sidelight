// Papers the open one cites, read when the reader asks: from the library when it has them, else
// a free copy, else the abstract. Nothing is downloaded before a click.
import { invoke } from "@tauri-apps/api/core";
import { closeDocument, coverOf, openDocument } from "./document";
import { pickDocument, readDocumentPath, type PickedFile } from "./files";
import { fingerprint } from "./hash";
import { findPaper, linkOf, matchPaper, savePaper, type Fetched, type PaperEntry, type PaperSource } from "./library";
import { inTauri } from "./platform";
import { ensureText, storeText } from "./shelf";

/** A paper an answer suggests reading: [read: Galias 2023 | Its title](address, or #). */
export interface Cited {
  label: string;
  title: string;
  link: string;
}

const READ = /^[ \t]*(?:[-*]\s+)?\[read:\s*([^\]|]+?)\s*\|\s*((?:[^\][]|\[[^\][]*\])+?)\s*\]\(([^)\s]*)\)[ \t.]*$/gim;
/** A suggestion still being written, at the end of an answer. */
const HALF = /\n[ \t]*(?:[-*]\s+)?\[(?:r(?:e(?:a(?:d(?::[^\n]*)?)?)?)?)?$/i;

/** An answer without its suggestions of papers to read, and those suggestions. */
export function splitCited(text: string): { text: string; cited: Cited[] } {
  const cited: Cited[] = [];
  const rest = text.replace(READ, (_, label: string, title: string, link: string) => {
    if (!cited.some((c) => c.title === title)) cited.push({ label, title, link: /^https?:\/\//i.test(link) ? link : "" });
    return "";
  });
  return { text: (cited.length ? rest : text).replace(HALF, "").trimEnd(), cited: cited.slice(0, 2) };
}

/** An answer as text for elsewhere: citations of the library's papers without Sidelight's own links. */
export const plainAnswer = (text: string) => splitCited(text).text.replace(/\[lib:\s*([^\]]+)\]\(#lib-[^)]*\)/gi, "[$1]");

export type Got =
  | { status: "ready"; entry: PaperEntry }
  | Extract<Fetched, { status: "abstract" | "notFound" }>;

/** The library's copy, if it has the paper. */
export async function inLibrary(c: Cited): Promise<PaperEntry | undefined> {
  const link = c.link ? await linkOf(c.link) : null;
  return matchPaper({ ...(link ?? {}), title: c.title });
}

/** Gets the paper: the library's copy, or a free one, which joins the library. */
export async function getCited(c: Cited): Promise<Got> {
  const have = await inLibrary(c);
  if (have && (await ensureText(have))) return { status: "ready", entry: have };
  if (!inTauri()) return import("../dev/mockAi").then((m) => m.mockCited(c));
  const got = await invoke<Fetched>("fetch_cited", { title: c.title, label: c.label, link: c.link });
  if (got.status !== "ok") return got;
  const file = await readDocumentPath(got.path);
  const source: PaperSource = { kind: got.kind, ref: got.reference, url: got.url, path: got.path };
  const extra = { ...(got.preprint ? { preprint: true } : {}), ...(got.doi && got.kind !== "doi" ? { doi: got.doi } : {}) };
  return { status: "ready", entry: await addToLibrary(file, source, got.title || c.title, extra) };
}

/** Lets the reader pick their own copy of the paper; null if they cancel. */
export async function addOwnCopy(c: Cited): Promise<PaperEntry | null> {
  const file = await pickDocument();
  return file && addToLibrary(file, { kind: "file", path: file.path ?? "" }, c.title);
}

/** Adds a paper to the library, with its text and cover, without opening it in a tab. */
async function addToLibrary(file: PickedFile, source: PaperSource, title: string, extra: Partial<PaperEntry> = {}): Promise<PaperEntry> {
  const id = fingerprint(file.data);
  const known = findPaper(id);
  if (known) return known;
  const paper = { ...(await openDocument(file.data, file.name, id)), title };
  try {
    savePaper({ id, title, fileName: file.name, pages: paper.sizes.length, source, openedAt: Date.now(), ...extra });
    await storeText(paper);
    await coverOf(paper).then((cover) => savePaper({ id, cover }), () => {});
  } finally {
    closeDocument(paper);
  }
  return findPaper(id)!;
}
