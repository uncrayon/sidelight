/**
 * Makes the math models write renderable. The renderer reads only $…$ and $$…$$, so \(…\) and
 * \[…\] are rewritten to those. In a table row, a | inside math would end the cell (as in
 * |x\rangle), so it becomes \vert. Code is left as it is.
 */
export function prepareMath(text: string): string {
  // Odd parts are fenced code blocks and inline code.
  const parts = text.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g);
  return parts.map((part, i) => (i % 2 ? part : fixMath(part))).join("");
}

function fixMath(s: string): string {
  const out = s
    // \[…\] alone on its lines: a display block, keeping the indent so it stays in a list item.
    .replace(/(^|\n)([ \t]*)\\\[([\s\S]+?)\\\][ \t]*(?=\n|$)/g, (_, start: string, indent: string, body: string) => {
      const lines = body.trim().split("\n").map((l) => indent + l.trim());
      return `${start}${indent}$$\n${lines.join("\n")}\n${indent}$$`;
    })
    // \[…\] within a sentence: displayed inline.
    .replace(/\\\[([\s\S]+?)\\\]/g, (_, body: string) => `$\\displaystyle ${body.trim()}$`)
    .replace(/\\\(([\s\S]+?)\\\)/g, (_, body: string) => `$${body.trim()}$`);
  return out
    .split("\n")
    .map((line) => (/^\s*\|/.test(line) ? tableRow(line) : line))
    .join("\n");
}

/** A | in a table row's math would split the cell: write it as \vert (and \| as \Vert). */
function tableRow(line: string): string {
  return line.replace(/\$\$([^$]+)\$\$|\$((?:\\.|[^$\\])+)\$/g, (whole: string, display?: string, inline?: string) => {
    const body = display ?? inline;
    if (body === undefined || !body.includes("|")) return whole;
    const fixed = body.replace(/\\\|/g, "\\Vert ").replace(/\|/g, "\\vert ");
    return display !== undefined ? `$$${fixed}$$` : `$${fixed}$`;
  });
}
