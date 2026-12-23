import { useSyncExternalStore } from "react";

/**
 * The size of a book's text, kept for every book: 1 is the size the book asks for. PDFs have
 * fixed pages, so it doesn't reach them.
 */
export const TEXT_SIZES = [0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.35, 1.5, 1.75, 2, 2.5];

const KEY = "sidelight.textSize";

const saved = () => {
  const n = Number(localStorage.getItem(KEY));
  return TEXT_SIZES.includes(n) ? n : 1;
};

let size = saved();
const listeners = new Set<() => void>();

export const textSize = () => size;

export function setTextSize(next: number) {
  if (next === size || !TEXT_SIZES.includes(next)) return;
  size = next;
  localStorage.setItem(KEY, String(next));
  listeners.forEach((l) => l());
}

/** One size up or down. */
export const stepTextSize = (d: 1 | -1) => setTextSize(TEXT_SIZES[TEXT_SIZES.indexOf(size) + d] ?? size);

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

export const useTextSize = () => useSyncExternalStore(subscribe, textSize);
