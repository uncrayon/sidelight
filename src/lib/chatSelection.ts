/** Text selected inside one chat message. */
export interface ChatPick {
  text: string;
  /** The message it was selected in. */
  msgId: string;
  /** Where the selection is on screen. */
  rect: DOMRect;
}

const elementOf = (n: Node) => (n instanceof Element ? n : n.parentElement);
const mathAround = (n: Node) => {
  const e = elementOf(n);
  return e?.closest(".katex-display") ?? e?.closest(".katex") ?? null;
};

/** The TeX a formula was drawn from, which KaTeX keeps in its MathML. */
const texOf = (math: Element) =>
  math.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() ?? math.querySelector(".katex-html")?.textContent ?? "";

/**
 * Reads the selection when it lies within one message of the chat. A selection that starts or
 * ends inside a formula takes the whole formula, and formulas come back as $TeX$, so a model
 * reads the quote as it was written instead of as drawn symbols.
 */
export function chatSelection(thread: HTMLElement): ChatPick | null {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const shown = sel.getRangeAt(0);
  const msg = elementOf(shown.startContainer)?.closest<HTMLElement>("[data-msg]");
  if (!msg || !thread.contains(msg) || elementOf(shown.endContainer)?.closest("[data-msg]") !== msg) return null;

  const range = shown.cloneRange();
  const start = mathAround(range.startContainer);
  if (start) range.setStartBefore(start);
  const end = mathAround(range.endContainer);
  if (end) range.setEndAfter(end);

  const text = tidy(plainText(range.cloneContents()));
  if (text.length < 2) return null;
  return { text, msgId: msg.dataset.msg ?? "", rect: shown.getBoundingClientRect() };
}

function plainText(frag: DocumentFragment): string {
  for (const d of frag.querySelectorAll(".katex-display")) d.replaceWith(`\n$$${texOf(d)}$$\n`);
  for (const k of frag.querySelectorAll(".katex")) k.replaceWith(`$${texOf(k)}$`);
  // Keep paragraphs, list items and table rows on lines of their own.
  for (const b of frag.querySelectorAll("p, li, h1, h2, h3, h4, tr, pre, blockquote")) b.append("\n");
  for (const c of frag.querySelectorAll("td, th")) c.append(" ");
  return frag.textContent ?? "";
}

const tidy = (s: string) =>
  s
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
