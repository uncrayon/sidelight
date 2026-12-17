import { Download, Pencil, Plus, Sparkles, Trash2 } from "lucide-react";
import { dueLabel, isDue, type Card } from "../lib/cards";
import { Answer } from "./Answer";

interface Props {
  cards: Card[];
  onReview: () => void;
  onNew: () => void;
  onSuggest: () => void;
  onEdit: (card: Card) => void;
  onDelete: (id: string) => void;
  onExport: () => void;
  onJump: (page: number) => void;
}

/** The Flashcards sidebar: this paper's cards, with review and ways to add more. */
export function CardsView(p: Props) {
  const now = Date.now();
  const due = p.cards.filter((c) => isDue(c, now)).length;
  return (
    <div className="sr-sidebar-scroll cards-list">
      <div className="cards-summary">
        <div className="cards-count">
          <strong>{p.cards.length === 1 ? "1 card" : `${p.cards.length} cards`}</strong>
          <span className="sr-caption sr-dim">{due ? `${due} to review now` : p.cards.length ? "Nothing to review now" : "None yet"}</span>
        </div>
        <button className={`sr-btn ${due ? "sr-btn-suggested" : ""}`} disabled={!due} onClick={p.onReview}>
          Review
        </button>
      </div>
      <div className="cards-actions">
        <button className="sr-btn" onClick={p.onNew}>
          <Plus />
          New
        </button>
        <button className="sr-btn" onClick={p.onSuggest} title="A model reads the paper and suggests cards">
          <Sparkles />
          Suggest
        </button>
      </div>
      {!p.cards.length && (
        <div className="sidebar-empty">
          Make cards from a highlight or a chat answer, or let a model suggest some from the whole paper.
        </div>
      )}
      {p.cards.map((c) => (
        <article key={c.id} className="sr-note note-card flashcard">
          <div className="flashcard-front">
            <Answer text={c.front} onJump={p.onJump} />
          </div>
          <div className="flashcard-back">
            <Answer text={c.back} onJump={p.onJump} />
          </div>
          <div className="sr-note-meta">
            {c.page !== null && (
              <button className="note-page" onClick={() => p.onJump(c.page!)} title="Show in the paper">
                p. {c.page + 1}
              </button>
            )}
            <span>{dueLabel(c, now)}</span>
            <span className="note-actions">
              <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Edit card" title="Edit card" onClick={() => p.onEdit(c)}>
                <Pencil />
              </button>
              <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Delete card" title="Delete card" onClick={() => p.onDelete(c.id)}>
                <Trash2 />
              </button>
            </span>
          </div>
        </article>
      ))}
      {p.cards.length > 0 && (
        <button className="sr-btn sr-btn-flat sr-btn-small cards-export" onClick={p.onExport} title="A text file Anki imports with File › Import">
          <Download />
          Export for Anki…
        </button>
      )}
    </div>
  );
}
