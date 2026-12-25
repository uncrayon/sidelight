import { DocStore, deleteDoc, newId } from "./docs";
import type { EpubBook } from "./epub";

/** A passage of the paper, as quoted in the chat. */
export interface Quote {
  text: string;
  /** Page index, from 0. For a passage of the chat, the page being read when it was quoted. */
  page: number;
  /** A passage of the chat rather than of the paper. */
  fromChat?: boolean;
  /** An area of the page the reader boxed, such as an equation, a table, a figure or handwriting. */
  area?: Rect;
  /** The area's picture, kept when it can't be drawn again from the page: an EPUB's. */
  image?: string;
}

/** What a quote says in a list or an export: an area with no text gets a name. */
export const quoteText = (q: Quote) => q.text || `[Area of page ${q.page + 1}]`;

export type HighlightColor = "yellow" | "green" | "blue" | "red" | "purple";
export const COLORS: HighlightColor[] = ["yellow", "green", "blue", "red", "purple"];

/** A box on a page: `p` is the page index; the rest are fractions of the page's size. */
export interface Rect {
  p: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Highlight {
  id: string;
  page: number;
  color: HighlightColor;
  text: string;
  rects: Rect[];
  /** The reader's own note on it; empty for a plain highlight. */
  note: string;
  createdAt: number;
  updatedAt: number;
}

/** A chat answer kept in Notes, with the question it answered. */
export interface SavedAnswer {
  /** The chat message's id. */
  id: string;
  question: string;
  quote: Quote | null;
  answer: string;
  model: string;
  createdAt: number;
}

/** The rest of the library a chat may look in: none of it, all of it, or these papers. */
export type LibraryScope = "none" | "all" | string[];
/**
 * What the reader chose for a chat. API models have their own: passages from the library are
 * billed with each question, so turning it on for Claude doesn't turn it on for them.
 */
export interface ChatScope {
  tools?: LibraryScope;
  api?: LibraryScope;
}

/** A study guide written by a model: Markdown, with the pages it cites. */
export interface Guide {
  text: string;
  model: string;
  createdAt: number;
}

/** A chat message as saved: what's shown, without the state of an answer being written. */
export interface StoredMsg {
  id: string;
  role: "user" | "assistant";
  content: string;
  prompt?: string;
  /** The question as asked, when the chat shows a shorter one ("As LaTeX"). */
  asked?: string;
  quote?: Quote | null;
  /** Scanned pages whose pictures went with the question. */
  pages?: number[];
  /** The library paper this question asks to read closely, by id: a cited one just added. */
  focus?: string;
  /** Only this cited paper's abstract could be had, and went with the question. */
  abstractOf?: { label: string; title: string; link: string; page: string | null };
  /** Sent without its picture to this model, which can't see pictures. */
  textOnly?: string;
  label?: string;
  stopped?: boolean;
  error?: { message: string; kind: "signIn" | "key" | "pictures" | "other" };
}

export interface PastChat {
  id: string;
  title: string;
  updatedAt: number;
  messages: StoredMsg[];
  scope?: ChatScope;
}

export interface PaperDoc {
  version: 1;
  highlights: Highlight[];
  answers: SavedAnswer[];
  chatId: string;
  chat: StoredMsg[];
  pastChats: PastChat[];
  /** Where the current chat's answers may look. */
  scope?: ChatScope;
  guide?: Guide;
  /** The page breaks a book's highlights were last placed on (`EpubBook.layout`). */
  layout?: string;
}

const MAX_PAST_CHATS = 30;

const empty = (): PaperDoc => ({ version: 1, highlights: [], answers: [], chatId: newId(), chat: [], pastChats: [] });

function fix(raw: unknown): PaperDoc {
  const r = (raw ?? {}) as Partial<PaperDoc>;
  const list = <T>(v: T[] | undefined) => (Array.isArray(v) ? v : []);
  return {
    version: 1,
    highlights: list(r.highlights).filter((h) => h && Array.isArray(h.rects)),
    answers: list(r.answers),
    chatId: typeof r.chatId === "string" ? r.chatId : newId(),
    chat: list(r.chat),
    pastChats: list(r.pastChats),
    ...(r.scope && typeof r.scope === "object" ? { scope: r.scope } : {}),
    ...(r.guide && typeof r.guide.text === "string" ? { guide: r.guide } : {}),
    ...(typeof r.layout === "string" ? { layout: r.layout } : {}),
  };
}

const stores = new Map<string, DocStore<PaperDoc>>();

/** The notes, highlights and chats of one paper. */
export function paperDoc(id: string): DocStore<PaperDoc> {
  let s = stores.get(id);
  if (!s) {
    s = new DocStore(`paper-${id}`, empty, fix);
    stores.set(id, s);
  }
  return s;
}

export function forgetPaperDoc(id: string) {
  stores.get(id)?.dispose();
  stores.delete(id);
  return deleteDoc(`paper-${id}`);
}

/**
 * A book's pages can break elsewhere than when it was highlighted: with another computer's fonts,
 * or a newer Sidelight. Its highlights go where their text is now.
 */
export async function placeHighlights(id: string, book: Pick<EpubBook, "layout" | "relocate">, pagesThen: number) {
  const store = paperDoc(id);
  await store.loaded;
  const { highlights, layout } = store.get().value;
  if (!highlights.length || layout === book.layout) return;
  store.update((d) => ({
    ...d,
    layout: book.layout,
    highlights: d.highlights.map((h) => {
      const rects = book.relocate(h.text, h.rects, pagesThen);
      return rects?.length ? { ...h, page: rects[0].p, rects } : h;
    }),
  }));
}

/** Notes of papers that aren't open, for exports. */
export async function loadPaperDoc(id: string): Promise<PaperDoc> {
  const s = paperDoc(id);
  await s.loaded;
  return s.get().value;
}

const chatTitle = (msgs: StoredMsg[]) => {
  const first = msgs.find((m) => m.role === "user")?.content.trim() ?? "Chat";
  return first.length > 80 ? `${first.slice(0, 77)}…` : first;
};

/** The current chat, for the history. */
const asPast = (d: PaperDoc): PastChat => ({
  id: d.chatId,
  title: chatTitle(d.chat),
  updatedAt: Date.now(),
  messages: d.chat,
  ...(d.scope ? { scope: d.scope } : {}),
});

/** Puts the current chat in the history and starts an empty one. */
export function startNewChat(d: PaperDoc): PaperDoc {
  if (!d.chat.length) return d;
  const past = asPast(d);
  return { ...d, chatId: newId(), chat: [], scope: undefined, pastChats: [past, ...d.pastChats].slice(0, MAX_PAST_CHATS) };
}

/** Brings back a chat from the history; the current one takes its place there. */
export function resumeChat(d: PaperDoc, id: string): PaperDoc {
  const pick = d.pastChats.find((c) => c.id === id);
  if (!pick) return d;
  const rest = d.pastChats.filter((c) => c.id !== id);
  const current = d.chat.length ? [asPast(d)] : [];
  return { ...d, chatId: pick.id, chat: pick.messages, scope: pick.scope, pastChats: [...current, ...rest].slice(0, MAX_PAST_CHATS) };
}

/** Notes in reading order: by page, then down the page. */
export function byPosition<T extends { page: number | null; rects?: Rect[] }>(a: T, b: T) {
  const pa = a.page ?? Infinity;
  const pb = b.page ?? Infinity;
  if (pa !== pb) return pa - pb;
  return (a.rects?.[0]?.y ?? 0) - (b.rects?.[0]?.y ?? 0);
}

/** The first page an answer cites, as an index. */
export function firstCitedPage(text: string): number | null {
  const m = text.match(/\[pp?\.?\s*(\d+)/);
  return m ? Number(m[1]) - 1 : null;
}
