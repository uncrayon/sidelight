import { useEffect, useRef, useState } from "react";
import { Download, Layers, MessageSquare, Sparkles, Trash2 } from "lucide-react";
import { byPosition, firstCitedPage, quoteText, type Highlight, type PaperDoc, type Quote, type SavedAnswer } from "../lib/paperData";
import { Answer } from "./Answer";

interface Props {
  doc: PaperDoc;
  editing: string | null;
  onEditing: (id: string | null) => void;
  onJump: (page: number, y?: number | null) => void;
  onNoteChange: (id: string, note: string) => void;
  onDeleteHighlight: (id: string) => void;
  onDeleteAnswer: (id: string) => void;
  onAsk: (q: Quote) => void;
  onCardsFromHighlight: (h: Highlight) => void;
  onCardsFromAnswer: (a: SavedAnswer) => void;
  onExport: () => void;
}

type Item = { kind: "highlight"; h: Highlight; page: number | null; rects: Highlight["rects"] } | { kind: "answer"; a: SavedAnswer; page: number | null };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The Notes sidebar: highlights with their notes, and answers saved from the chat, in reading order. */
export function NotesView(p: Props) {
  const items: Item[] = [
    ...p.doc.highlights.map((h) => ({ kind: "highlight" as const, h, page: h.page, rects: h.rects })),
    ...p.doc.answers.map((a) => ({ kind: "answer" as const, a, page: a.quote?.page ?? firstCitedPage(a.answer) })),
  ].sort(byPosition);

  if (!items.length) {
    return (
      <div className="sr-sidebar-scroll">
        <div className="sidebar-empty">
          <strong>No notes yet</strong>
          Select text in the paper to highlight it or add a note. Answers you save from the chat show up here too.
        </div>
      </div>
    );
  }

  const counts = [
    p.doc.highlights.length ? plural(p.doc.highlights.length, "highlight", "highlights") : "",
    p.doc.answers.length ? plural(p.doc.answers.length, "answer", "answers") : "",
  ].filter(Boolean);

  return (
    <div className="sr-sidebar-scroll notes-list">
      <div className="side-head">
        <span className="sr-caption sr-dim">{counts.join(" · ")}</span>
        <button className="sr-btn sr-btn-flat sr-btn-small" onClick={p.onExport} title="Save as a Markdown file">
          <Download />
          Export
        </button>
      </div>
      {items.map((it) =>
        it.kind === "highlight" ? <HighlightNote key={it.h.id} h={it.h} {...p} /> : <AnswerNote key={it.a.id} a={it.a} {...p} />,
      )}
    </div>
  );
}

function HighlightNote({ h, editing, onEditing, onJump, onNoteChange, onDeleteHighlight, onAsk, onCardsFromHighlight }: Props & { h: Highlight }) {
  const isEditing = editing === h.id;
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (isEditing) ref.current?.scrollIntoView({ block: "nearest" });
  }, [isEditing]);
  const first = h.rects.find((r) => r.p === h.page);
  return (
    <article className="sr-note note-card" ref={ref}>
      <div className="sr-note-meta">
        <span className={`sr-dot sr-hl-${h.color}`} />
        <button className="note-page" onClick={() => onJump(h.page, first?.y)} title="Show in the paper">
          p. {h.page + 1}
        </button>
        <span className="note-actions">
          <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Ask about it" title="Ask about it" onClick={() => onAsk({ text: h.text, page: h.page })}>
            <MessageSquare />
          </button>
          <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Make flashcards" title="Make flashcards" onClick={() => onCardsFromHighlight(h)}>
            <Layers />
          </button>
          <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Remove highlight" title="Remove highlight" onClick={() => onDeleteHighlight(h.id)}>
            <Trash2 />
          </button>
        </span>
      </div>
      <button className="sr-note-quote note-quote" onClick={() => onJump(h.page, first?.y)}>
        {h.text}
      </button>
      {isEditing ? (
        <textarea
          className="note-editor"
          autoFocus
          rows={3}
          placeholder="Your note"
          aria-label="Note"
          value={h.note}
          onChange={(e) => onNoteChange(h.id, e.target.value)}
          onBlur={() => onEditing(null)}
          onKeyDown={(e) => {
            if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) {
              e.preventDefault();
              onEditing(null);
            }
          }}
        />
      ) : h.note.trim() ? (
        <p className="sr-note-body note-text" onClick={() => onEditing(h.id)} title="Edit the note">
          {h.note}
        </p>
      ) : (
        <button className="note-add" onClick={() => onEditing(h.id)}>
          Add a note
        </button>
      )}
    </article>
  );
}

function AnswerNote({ a, onJump, onDeleteAnswer, onCardsFromAnswer }: Props & { a: SavedAnswer }) {
  const [open, setOpen] = useState(false);
  const long = a.answer.length > 360;
  const page = a.quote?.page ?? firstCitedPage(a.answer);
  return (
    <article className="sr-note note-card">
      <div className="sr-note-meta">
        <Sparkles className="sr-icon" />
        <span>Answer</span>
        {page !== null && (
          <button className="note-page" onClick={() => onJump(page)} title="Show in the paper">
            p. {page + 1}
          </button>
        )}
        <span className="note-actions">
          <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Make flashcards" title="Make flashcards" onClick={() => onCardsFromAnswer(a)}>
            <Layers />
          </button>
          <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Remove from notes" title="Remove from notes" onClick={() => onDeleteAnswer(a.id)}>
            <Trash2 />
          </button>
        </span>
      </div>
      <strong className="note-question">{a.question}</strong>
      {a.quote && <p className="sr-note-quote note-quote-small">{quoteText(a.quote)}</p>}
      <div className="note-answer" data-clamped={long && !open ? true : undefined}>
        <Answer text={a.answer} onJump={(i) => onJump(i)} />
      </div>
      {long && (
        <button className="note-add" onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </article>
  );
}
