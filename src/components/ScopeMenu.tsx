import { useEffect, useRef, useState } from "react";
import { Check, FileText, Globe, LibraryBig, Search } from "lucide-react";
import type { PaperEntry } from "../lib/library";
import type { LibraryScope } from "../lib/paperData";

interface Props {
  noun: "paper" | "book";
  /** The library's other papers, the ones read last first. */
  papers: PaperEntry[];
  scope: LibraryScope;
  onScope: (s: LibraryScope) => void;
  web: boolean;
  onWeb: (on: boolean) => void;
  /** Whether the model looks things up itself; an API model gets passages from the library and no web. */
  tools: boolean;
  onDismiss: () => void;
}

/** "Paper only", "Paper, then web", "Paper, library, web", "Book, 3 more, web" */
export function scopeLabel(noun: "paper" | "book", scope: LibraryScope, others: number, web: boolean): string {
  const first = noun === "book" ? "Book" : "Paper";
  const library = !others || scope === "none" ? null : scope === "all" ? "library" : scope.length ? `${scope.length} more` : null;
  if (library && web) return `${first}, ${library}, web`;
  const second = library ?? (web ? "web" : null);
  return second ? `${first}, then ${second}` : `${first} only`;
}

/** Where a chat's answers may look, in the order they do: the paper, the library, the web. */
export function ScopeMenu({ noun, papers, scope, onScope, web, onWeb, tools, onDismiss }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  const [filter, setFilter] = useState("");
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (!ref.current?.contains(t) && !t.closest(".composer-scope")) dismiss.current();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && dismiss.current();
    window.addEventListener("pointerdown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("keydown", key);
    };
  }, []);

  const on = scope !== "none" && papers.length > 0;
  const chosen = Array.isArray(scope) ? scope : null;
  const q = filter.trim().toLowerCase();
  const shown = papers.filter((p) => !q || (p.title || p.fileName).toLowerCase().includes(q));
  const count = papers.length === 1 ? "1 other paper" : `${papers.length} other papers`;
  const libraryNote = !papers.length
    ? "No other papers yet"
    : on && !tools
      ? "Passages go with each question, and count on your API bill"
      : on
        ? `Searched on this computer when the ${noun} isn't enough`
        : count;

  return (
    <div className="menu composer-menu scope-menu" role="menu" ref={ref}>
      <div className="picker-head">Answers look in</div>
      <div className="menu-item picker-item scope-row scope-fixed">
        <FileText className="scope-icon" />
        <span className="picker-text">
          <span>This {noun}</span>
          <small>Always, and first</small>
        </span>
        <Check />
      </div>
      <button className="menu-item picker-item scope-row" role="menuitemcheckbox" aria-checked={on} disabled={!papers.length} onClick={() => onScope(on ? "none" : "all")}>
        <LibraryBig className="scope-icon" />
        <span className="picker-text">
          <span>Your library</span>
          <small>{libraryNote}</small>
        </span>
        {on && <Check />}
      </button>
      {on && papers.length > 1 && (
        <div className="scope-library" role="group" aria-label="Which papers">
          <div className="scope-which">
            <button className="sr-btn sr-btn-small" role="menuitemradio" aria-checked={!chosen} onClick={() => onScope("all")}>
              All {papers.length}
            </button>
            <button className="sr-btn sr-btn-small" role="menuitemradio" aria-checked={!!chosen} onClick={() => !chosen && onScope([])}>
              {chosen?.length ? `${chosen.length} chosen` : "Choose papers"}
            </button>
          </div>
          {chosen && (
            <>
              {papers.length > 8 && (
                <label className="picker-filter">
                  <Search />
                  <input autoFocus placeholder="Filter papers" value={filter} onChange={(e) => setFilter(e.target.value)} />
                </label>
              )}
              <div className="scope-papers">
                {shown.map((p) => {
                  const picked = chosen.includes(p.id);
                  return (
                    <button
                      key={p.id}
                      className="menu-item scope-paper"
                      role="menuitemcheckbox"
                      aria-checked={picked}
                      title={p.title || p.fileName}
                      onClick={() => onScope(picked ? chosen.filter((id) => id !== p.id) : [...chosen, p.id])}
                    >
                      <span>{p.title || p.fileName}</span>
                      {picked && <Check />}
                    </button>
                  );
                })}
                {!shown.length && <div className="picker-note">No paper has that in its title.</div>}
              </div>
            </>
          )}
        </div>
      )}
      <button className="menu-item picker-item scope-row" role="menuitemcheckbox" aria-checked={web} disabled={!tools} onClick={() => onWeb(!web)}>
        <Globe className="scope-icon" />
        <span className="picker-text">
          <span>The web</span>
          <small>{tools ? "Last, or for what only the web has" : "Only with Claude and Codex"}</small>
        </span>
        {web && <Check />}
      </button>
    </div>
  );
}
