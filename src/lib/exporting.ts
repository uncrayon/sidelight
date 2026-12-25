import { invoke } from "@tauri-apps/api/core";
import type { Card } from "./cards";
import { plainAnswer } from "./cited";
import { sourceLabel, type PaperEntry } from "./library";
import { byPosition, quoteText, type PaperDoc } from "./paperData";
import { inTauri } from "./platform";

/** Asks where to save, then writes. Resolves with where it went, or null if cancelled. */
export async function saveExport(fileName: string, contents: string, kind: "markdown" | "anki"): Promise<string | null> {
  if (inTauri()) return invoke<string | null>("export_file", { fileName, contents, kind });
  // A plain browser (development only): download it.
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([contents], { type: "text/plain" }));
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return fileName;
}

/** A file name from a paper's title. */
export const fileStem = (title: string) =>
  title
    .replace(/[\\/:*?"<>|\n\r\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80) || "Sidelight";

const quote = (text: string) => text.replace(/\s+/g, " ").trim().replace(/^/, "> ");
const page = (p: number | null) => (p === null ? "" : ` (p. ${p + 1})`);

/** A paper's study guide, highlights, notes, saved answers and cards as one Markdown document. */
export function paperMarkdown(entry: Pick<PaperEntry, "title" | "fileName" | "source">, doc: PaperDoc, cards: Card[]): string {
  const out: string[] = [`# ${entry.title || entry.fileName}`, ""];
  const s = entry.source;
  const where = s.kind === "file" ? entry.fileName : `[${sourceLabel(entry as PaperEntry)}](${s.url})`;
  out.push(`Source: ${where}  `, `Exported from Sidelight on ${new Date().toLocaleDateString()}`, "");

  // Its headings go one level down, under the guide's own.
  if (doc.guide) out.push("## Study guide", "", doc.guide.text.replace(/^(#+ )/gm, "#$1"), "", `*${doc.guide.model}*`, "");
  const highlights = [...doc.highlights].sort(byPosition);
  if (highlights.length) {
    out.push("## Highlights and notes", "");
    for (const h of highlights) {
      out.push(`${quote(h.text)}${page(h.page)}`, "");
      if (h.note.trim()) out.push(h.note.trim(), "");
    }
  }
  if (doc.answers.length) {
    out.push("## Saved answers", "");
    for (const a of doc.answers) {
      out.push(`### ${a.question.replace(/\s+/g, " ").trim()}`, "");
      if (a.quote) out.push(`${quote(quoteText(a.quote))}${page(a.quote.page)}`, "");
      out.push(plainAnswer(a.answer).trim(), "", `*${a.model}*`, "");
    }
  }
  if (cards.length) {
    out.push("## Flashcards", "");
    for (const c of cards) out.push(`**Q:** ${c.front}  `, `**A:** ${c.back}${page(c.page)}`, "");
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

/** Markdown with LaTeX as HTML for Anki: bold, italics, code, line breaks, and math in \( \) and \[ \]. */
function ankiHtml(md: string): string {
  const maths: string[] = [];
  const keep = (tex: string) => `\u0000${maths.push(tex) - 1}\u0000`;
  let s = md
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => keep(`\\[${t.trim()}\\]`))
    .replace(/\$([^$\n]+?)\$/g, (_, t) => keep(`\\(${t.trim()}\\)`));
  s = s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>")
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\t/g, " ")
    .replace(/\r?\n/g, "<br>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => maths[Number(i)].replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
}

/**
 * Cards as a text file Anki imports with File › Import: tab-separated, with the headers that
 * tell Anki the note type, the deck (one per paper, under "Sidelight") and the tags.
 */
export function ankiText(cards: Card[], titleOf: (paperId: string) => string): string {
  const deck = (id: string) => `Sidelight::${titleOf(id).replace(/::/g, ":").replace(/[\t\r\n]+/g, " ").trim().slice(0, 90) || "Paper"}`;
  const lines = ["#separator:tab", "#html:true", "#notetype:Basic", "#deck column:3", "#tags column:4"];
  for (const c of cards) {
    const source = `<br><br><small>${ankiHtml(titleOf(c.paperId))}${c.page === null ? "" : `, p. ${c.page + 1}`}</small>`;
    lines.push([ankiHtml(c.front), ankiHtml(c.back) + source, deck(c.paperId), "sidelight"].join("\t"));
  }
  return lines.join("\n") + "\n";
}
