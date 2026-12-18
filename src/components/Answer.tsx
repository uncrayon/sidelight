import { memo, useMemo, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { BookOpen, FileText, Globe, Lightbulb } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import "katex/dist/katex.min.css";
import { prepareMath } from "../lib/math";
import { inTauri } from "../lib/platform";

/**
 * Turns the citation marks models are asked to write into links the renderer can style:
 * [p. 3] and [pp. 3–4] point at a page, [knowledge] marks a claim with no source.
 * [web: Site](url) and [lit: Author Year](url) are already links.
 */
export function linkCitations(text: string): string {
  return text
    .replace(/\[(pp?\.?\s*(\d+)(?:\s*[-–,;]\s*(?:pp?\.?\s*)?\d+)*)\](?!\()/g, "[$1](#page-$2)")
    .replace(/\[knowledge\](?!\()/gi, "[Model knowledge](#knowledge)");
}

export interface Source {
  kind: "paper" | "web" | "lit";
  label: string;
  href: string;
}

/** Every page, web page and paper an answer cites, once each, pages first. */
export function sourcesOf(text: string): Source[] {
  const pages = new Set<number>();
  for (const m of linkCitations(text).matchAll(/\]\(#page-(\d+)\)/g)) pages.add(Number(m[1]));
  const links = new Map<string, Source>();
  for (const m of text.matchAll(/\[(web|lit):\s*([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g)) {
    if (!links.has(m[3])) links.set(m[3], { kind: m[1] as "web" | "lit", label: m[2].trim(), href: m[3] });
  }
  return [
    ...[...pages].sort((a, b) => a - b).map((p) => ({ kind: "paper" as const, label: `p. ${p}`, href: `#page-${p}` })),
    ...links.values(),
  ];
}

const textOf = (node: ReactNode): string =>
  typeof node === "string" ? node : Array.isArray(node) ? node.map(textOf).join("") : "";

export function openExternal(href: string) {
  if (inTauri()) openUrl(href).catch(() => {});
  else window.open(href, "_blank", "noopener");
}

export const hostOf = (href: string) => {
  try {
    return new URL(href).hostname.replace(/^www\./, "");
  } catch {
    return href;
  }
};

/** A model's answer: Markdown with LaTeX, and citations as chips. */
export const Answer = memo(function Answer({ text, onJump }: { text: string; onJump: (index: number) => void }) {
  const components = useMemo<Components>(
    () => ({
      a({ href = "", children }) {
        const page = href.match(/^#page-(\d+)$/);
        if (page) {
          return (
            <button className="sr-cite sr-cite-paper" onClick={() => onJump(Number(page[1]) - 1)} title={`Go to page ${page[1]}`}>
              <FileText className="sr-icon" />
              {children}
            </button>
          );
        }
        if (href === "#knowledge") {
          return (
            <span className="sr-cite sr-cite-knowledge" title="From the model's own knowledge, with no source">
              <Lightbulb className="sr-icon" />
              Model knowledge
            </span>
          );
        }
        const label = textOf(children);
        const kind = /^lit:/i.test(label) ? "lit" : "web";
        const shown = label.replace(/^(lit|web):\s*/i, "") || hostOf(href);
        const Icon = kind === "lit" ? BookOpen : Globe;
        return (
          <a
            className={`sr-cite sr-cite-${kind}`}
            href={href}
            title={href}
            onClick={(e) => {
              e.preventDefault();
              openExternal(href);
            }}
          >
            <Icon className="sr-icon" />
            {shown}
          </a>
        );
      },
    }),
    [onJump],
  );

  return (
    <div className="answer">
      <Markdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]} components={components}>
        {linkCitations(prepareMath(text))}
      </Markdown>
    </div>
  );
});
