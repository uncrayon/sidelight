import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Pencil, Plus, X } from "lucide-react";
import { ai, providerLabel, type Provider } from "../lib/ai";
import { addCards, updateCard, writeCards, type Card, type Draft } from "../lib/cards";
import { newId } from "../lib/docs";
import type { LoadedPaper } from "../lib/document";
import { Answer } from "./Answer";

/** What the editor is for: cards a model writes, or one card typed or changed by hand. */
export type EditorRequest = { kind: "write"; title: string; instruction: string; focus: number } | { kind: "edit"; card: Card | null; page: number | null };

interface Props {
  request: EditorRequest;
  paperId: string;
  paper: LoadedPaper;
  provider: Provider | null;
  onOpenSettings: () => void;
  onClose: () => void;
  onSaved: (count: number) => void;
}

type Row = Draft & { keep: boolean };

/** A dialog to check cards before they're saved: a model's suggestions, or a card by hand. */
export function CardEditor({ request, paperId, paper, provider, onOpenSettings, onClose, onSaved }: Props) {
  const manual = request.kind === "edit";
  const [rows, setRows] = useState<Row[]>(() =>
    manual ? [{ front: request.card?.front ?? "", back: request.card?.back ?? "", page: request.card?.page ?? request.page, keep: true }] : [],
  );
  const [status, setStatus] = useState<"writing" | "ready" | "error">(manual ? "ready" : "writing");
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<number | null>(manual ? 0 : null);
  const [attempt, setAttempt] = useState(0);
  const running = useRef<string | null>(null);

  useEffect(() => {
    if (request.kind !== "write" || !provider) return;
    const id = newId();
    running.current = id;
    let live = true;
    setStatus("writing");
    writeCards({ id, provider, paper, focus: request.focus, instruction: request.instruction })
      .then((drafts) => {
        if (!live) return;
        setRows(drafts.map((d) => ({ ...d, keep: true })));
        setStatus("ready");
      })
      .catch((e) => {
        if (!live) return;
        setError(String((e as Error)?.message ?? e));
        setStatus("error");
      })
      .finally(() => {
        running.current = null;
      });
    return () => {
      live = false;
      if (running.current === id) ai.cancel(id).catch(() => {});
    };
  }, [request, provider, paper, attempt]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);

  const keep = rows.filter((r) => r.keep && r.front.trim() && r.back.trim());
  const set = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const save = () => {
    if (!keep.length) return;
    if (request.kind === "edit" && request.card) updateCard(request.card.id, { front: keep[0].front.trim(), back: keep[0].back.trim() });
    else addCards(paperId, keep);
    onSaved(keep.length);
    onClose();
  };

  const title = request.kind === "write" ? request.title : request.card ? "Edit card" : "New card";

  return (
    <div className="modal-backdrop">
      <div className="modal card-editor" role="dialog" aria-modal="true" aria-labelledby="card-editor-title">
        <header className="modal-head">
          <div>
            <h2 id="card-editor-title">{title}</h2>
            {request.kind === "write" && provider && <span className="sr-caption sr-dim">Written by {providerLabel(provider)}. Check them before saving.</span>}
          </div>
          <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="Close" onClick={onClose}>
            <X />
          </button>
        </header>

        <div className="modal-body">
          {request.kind === "write" && !provider ? (
            <div className="modal-message">
              <strong>Connect a model to write cards</strong>
              <span className="sr-dim">Cards are written by your Claude or ChatGPT plan, or an API key.</span>
              <button className="sr-btn sr-btn-suggested" onClick={onOpenSettings}>
                Set up models…
              </button>
            </div>
          ) : status === "writing" ? (
            <div className="modal-message">
              <LoaderCircle className="spin" />
              <span className="sr-dim">Writing cards…</span>
            </div>
          ) : status === "error" ? (
            <div className="modal-message">
              <span className="settings-error">{error}</span>
              <button className="sr-btn" onClick={() => setAttempt((n) => n + 1)}>
                Try again
              </button>
            </div>
          ) : (
            <>
              {rows.map((r, i) => (
                <div key={i} className="draft" data-off={!r.keep || undefined}>
                  {editing === i ? (
                    <div className="draft-fields">
                      <label>
                        <span className="sr-caption sr-dim">Front</span>
                        <textarea rows={2} value={r.front} autoFocus placeholder="A question" onChange={(e) => set(i, { front: e.target.value })} />
                      </label>
                      <label>
                        <span className="sr-caption sr-dim">Back</span>
                        <textarea rows={3} value={r.back} placeholder="Its answer. Math in LaTeX: $x^2$" onChange={(e) => set(i, { back: e.target.value })} />
                      </label>
                    </div>
                  ) : (
                    <button className="draft-preview" onClick={() => setEditing(i)} title="Edit">
                      <span className="draft-front">
                        <Answer text={r.front} onJump={() => {}} />
                      </span>
                      <span className="draft-back">
                        <Answer text={r.back} onJump={() => {}} />
                      </span>
                    </button>
                  )}
                  <div className="draft-foot">
                    {r.page !== null && <span className="sr-caption sr-dim">p. {r.page + 1}</span>}
                    <span style={{ flex: 1 }} />
                    {editing !== i && (
                      <button className="sr-btn sr-btn-flat sr-btn-small" onClick={() => setEditing(i)}>
                        <Pencil />
                        Edit
                      </button>
                    )}
                    {!manual && (
                      <label className="draft-keep">
                        <input type="checkbox" className="sr-switch" checked={r.keep} onChange={(e) => set(i, { keep: e.target.checked })} />
                        Keep
                      </label>
                    )}
                  </div>
                </div>
              ))}
              {!manual && (
                <button
                  className="sr-btn sr-btn-flat draft-add"
                  onClick={() => {
                    setRows((rs) => [...rs, { front: "", back: "", page: null, keep: true }]);
                    setEditing(rows.length);
                  }}
                >
                  <Plus />
                  Add a card
                </button>
              )}
            </>
          )}
        </div>

        <footer className="modal-foot">
          <button className="sr-btn" onClick={onClose}>
            Cancel
          </button>
          <button className="sr-btn sr-btn-suggested" disabled={status !== "ready" || !keep.length} onClick={save}>
            {request.kind === "edit" && request.card ? "Save" : keep.length === 1 ? "Save 1 card" : `Save ${keep.length} cards`}
          </button>
        </footer>
      </div>
    </div>
  );
}
