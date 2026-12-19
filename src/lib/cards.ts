import { ai, type Provider } from "./ai";
import { DocStore, newId } from "./docs";
import { documentContext, hasText } from "./paperText";
import type { LoadedPaper } from "./document";
import { quoteText, type Quote } from "./paperData";

/** A flashcard. Fronts and backs are Markdown with LaTeX. */
export interface Card {
  id: string;
  paperId: string;
  front: string;
  back: string;
  /** Page index the answer comes from. */
  page: number | null;
  createdAt: number;
  updatedAt: number;
  /** When it's next shown, in ms. A new card is due at once. */
  due: number;
  /** Days between reviews; 0 while it's new or being relearned. */
  interval: number;
  ease: number;
  /** Which learning step a new or forgotten card is on. */
  step: number;
  reps: number;
  lapses: number;
}

export interface Draft {
  front: string;
  back: string;
  page: number | null;
}

interface CardsDoc {
  version: 1;
  cards: Card[];
}

export const cardsStore = new DocStore<CardsDoc>("cards", () => ({ version: 1, cards: [] }), (raw) => {
  const cards = (raw as CardsDoc)?.cards;
  return { version: 1, cards: Array.isArray(cards) ? cards.filter((c) => c && typeof c.front === "string") : [] };
});

export function addCards(paperId: string, drafts: Draft[]) {
  const now = Date.now();
  const fresh: Card[] = drafts.map((d) => ({
    id: newId(),
    paperId,
    front: d.front.trim(),
    back: d.back.trim(),
    page: d.page,
    createdAt: now,
    updatedAt: now,
    due: now,
    interval: 0,
    ease: 2.5,
    step: 0,
    reps: 0,
    lapses: 0,
  }));
  cardsStore.update((doc) => ({ ...doc, cards: [...doc.cards, ...fresh] }));
}

export function updateCard(id: string, patch: Partial<Card>) {
  cardsStore.update((doc) => ({ ...doc, cards: doc.cards.map((c) => (c.id === id ? { ...c, ...patch, updatedAt: Date.now() } : c)) }));
}

export function deleteCard(id: string) {
  cardsStore.update((doc) => ({ ...doc, cards: doc.cards.filter((c) => c.id !== id) }));
}

export function deleteCardsOf(paperId: string) {
  cardsStore.update((doc) => ({ ...doc, cards: doc.cards.filter((c) => c.paperId !== paperId) }));
}

// Scheduling: a small version of the SM-2 method Anki used for years. New cards go through
// two short steps (1 and 10 minutes), then come back after a day, then at growing intervals.

export type Grade = 1 | 2 | 3 | 4; // Again, Hard, Good, Easy

const MIN = 60_000;
const DAY = 86_400_000;
const STEPS = [1 * MIN, 10 * MIN];
const MAX_DAYS = 36500;

export function schedule(c: Card, g: Grade, now = Date.now()): Card {
  const done = { ...c, reps: c.reps + 1 };
  const inDays = (days: number, ease = c.ease): Card => {
    const interval = Math.min(MAX_DAYS, Math.max(1, Math.round(days)));
    return { ...done, ease, interval, step: 0, due: now + interval * DAY };
  };
  if (c.interval === 0) {
    if (g === 1) return { ...done, step: 0, due: now + STEPS[0] };
    if (g === 2) return { ...done, due: now + (c.step === 0 ? 6 * MIN : STEPS[1]) };
    if (g === 3) {
      if (c.step + 1 < STEPS.length) return { ...done, step: c.step + 1, due: now + STEPS[c.step + 1] };
      return inDays(1);
    }
    return inDays(4);
  }
  if (g === 1) return { ...done, lapses: c.lapses + 1, ease: Math.max(1.3, c.ease - 0.2), interval: 0, step: 1, due: now + STEPS[1] };
  if (g === 2) return inDays(Math.max(c.interval + 1, c.interval * 1.2), Math.max(1.3, c.ease - 0.15));
  if (g === 3) return inDays(Math.max(c.interval + 1, c.interval * c.ease));
  return inDays(Math.max(c.interval + 1, c.interval * c.ease * 1.3), c.ease + 0.15);
}

/** "1 min", "10 min", "3 h", "4 days", "2 mo", "1.5 yr" */
export function spanLabel(ms: number): string {
  const min = Math.max(1, Math.round(ms / MIN));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h`;
  const d = Math.round(ms / DAY);
  if (d < 31) return d === 1 ? "1 day" : `${d} days`;
  if (d < 365) return `${Math.round(d / 30)} mo`;
  const y = Math.round((d / 365) * 10) / 10;
  return `${y} yr`;
}

export const nextLabel = (c: Card, g: Grade, now = Date.now()) => spanLabel(schedule(c, g, now).due - now);

export const isDue = (c: Card, now = Date.now()) => c.due <= now;

/** When a card comes up next, in words: "now", "in 3 days". */
export function dueLabel(c: Card, now = Date.now()): string {
  if (c.reps === 0) return "New";
  return c.due <= now ? "Due now" : `Due in ${spanLabel(c.due - now)}`;
}

// Writing cards with a model

/** Reads the cards out of a model's reply, or null if there are none. */
export function parseCards(text: string): Draft[] | null {
  const s = text.replace(/```(?:json)?/gi, "");
  const a = s.indexOf("[");
  const b = s.lastIndexOf("]");
  if (a < 0 || b <= a) return null;
  const json = s.slice(a, b + 1);
  // Models often write LaTeX like "\frac" without escaping the backslash. In JSON that is
  // an escape (\f, \t, \b, \r, \n…) or an error, so a reply that fails or comes back with
  // control characters is read again with those backslashes doubled.
  const latex = (t: string) => t.replace(/\\\\|\\(?=[a-zA-Z]{2,})/g, (m) => (m === "\\\\" ? m : "\\\\"));
  const mangled = (v: unknown[]) => JSON.stringify(v).match(/\\[tbfr]/);
  let raw: unknown;
  try {
    raw = JSON.parse(json);
    if (Array.isArray(raw) && mangled(raw)) raw = JSON.parse(latex(json));
  } catch {
    try {
      raw = JSON.parse(latex(json));
    } catch {
      return null;
    }
  }
  if (!Array.isArray(raw)) return null;
  const drafts = raw
    .filter((x) => x && typeof x.front === "string" && typeof x.back === "string" && x.front.trim() && x.back.trim())
    .slice(0, 30)
    .map((x) => ({
      front: String(x.front).trim(),
      back: String(x.back).trim(),
      page: Number.isInteger(x.page) && x.page > 0 ? (x.page as number) - 1 : null,
    }));
  return drafts.length ? drafts : null;
}

const quoted = (text: string) => `> ${text.replace(/\n/g, "\n> ")}`;

export const ask = {
  fromAnswer: (question: string, quote: Quote | null, answer: string) =>
    `Turn this question and answer from our conversation about the paper into 1 to 3 flashcards. Keep only what is worth remembering.

Question: ${question}${quote ? `\n${quote.fromChat ? "About this part of the conversation" : quote.area ? `About an area of page ${quote.page + 1} (a picture)` : `About this passage on page ${quote.page + 1}`}:\n${quoted(quoteText(quote))}` : ""}

Answer:
${answer}`,
  fromPassage: (text: string, page: number, note: string) =>
    `Write 1 or 2 flashcards about this passage on page ${page + 1}:
${quoted(text)}${note.trim() ? `\n\nMy note on it: ${note.trim()}` : ""}`,
  fromPaper: () =>
    "Write 8 to 12 flashcards that cover this paper's main ideas: the problem it addresses, its key definitions, its method, and its main results.",
  fromChapter: () =>
    "Write 8 to 12 flashcards that cover the main ideas of the chapter I'm reading, from the pages included here: its key terms, claims, people, events and examples.",
};

/** Asks a model for cards. Rejects with a message to show if it fails. */
export async function writeCards(o: { id: string; provider: Provider; paper: LoadedPaper; focus: number; instruction: string }): Promise<Draft[]> {
  const { context, texts } = await documentContext(o.paper, o.provider, o.focus);
  if (!hasText(texts)) throw new Error(`This ${o.paper.kind === "epub" ? "book" : "PDF"} has no text to read: it may be a scan. Recognize its text first.`);
  const got = { text: "", error: null as string | null, ended: false };
  await ai.ask(
    { id: o.id, provider: o.provider.id, web: false, paper: context, messages: [{ role: "user", content: o.instruction }], mode: "cards" },
    (e) => {
      if (e.type === "delta") got.text += e.text;
      else if (e.type === "replace") got.text = e.text;
      else if (e.type === "error") got.error = e.message;
      else if (e.type === "done") got.ended = true;
    },
  );
  if (got.error) throw new Error(got.error);
  if (!got.ended) throw new Error("Stopped.");
  const drafts = parseCards(got.text);
  if (!drafts) throw new Error("The reply had no cards in it. Try again, or with another model.");
  return drafts;
}
