import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, FileText, PartyPopper } from "lucide-react";
import { cardsStore, isDue, nextLabel, schedule, spanLabel, type Card, type Grade } from "../lib/cards";
import { useDoc } from "../lib/docs";
import type { Platform } from "../lib/platform";
import { Answer } from "./Answer";
import { WindowControls } from "./WindowControls";

interface Props {
  platform: Platform;
  /** One paper's cards, or every paper's when null. */
  paperId: string | null;
  titleOf: (paperId: string) => string;
  onClose: () => void;
  onOpenPage: (paperId: string, page: number) => void;
}

/** Cards relearned in this session come back after a few minutes, so look a little ahead. */
const AHEAD = 20 * 60_000;

const GRADES: { g: Grade; label: string; key: string }[] = [
  { g: 1, label: "Again", key: "1" },
  { g: 2, label: "Hard", key: "2" },
  { g: 3, label: "Good", key: "3" },
  { g: 4, label: "Easy", key: "4" },
];

/** Shows due cards one at a time: the question, then the answer, then how well it was remembered. */
export function Review({ platform, paperId, titleOf, onClose, onOpenPage }: Props) {
  const { value } = useDoc(cardsStore);
  const scope = useMemo(() => value.cards.filter((c) => paperId === null || c.paperId === paperId), [value, paperId]);
  // The cards this session started with, plus any that come back after being missed.
  const [session] = useState(() => new Set(scope.filter((c) => isDue(c)).map((c) => c.id)));
  const [reviewed, setReviewed] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const inSession = scope.filter((c) => session.has(c.id));
  const dueNow = inSession.filter((c) => c.due <= now).sort((a, b) => a.due - b.due);
  const soon = inSession.filter((c) => c.interval === 0 && c.due <= now + AHEAD).sort((a, b) => a.due - b.due);
  const card: Card | undefined = dueNow[0] ?? soon[0];
  const left = new Set([...dueNow, ...soon].map((c) => c.id)).size;

  const grade = useCallback(
    (g: Grade) => {
      if (!card || !revealed) return;
      const t = Date.now();
      const next = schedule(card, g, t);
      cardsStore.update((doc) => ({ ...doc, cards: doc.cards.map((c) => (c.id === card.id ? next : c)) }));
      setReviewed((n) => n + 1);
      setRevealed(false);
      setNow(t);
    },
    [card, revealed],
  );

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") return e.preventDefault(), onClose();
      if (!card) return;
      if (!revealed && (e.key === " " || e.key === "Enter")) return e.preventDefault(), setRevealed(true);
      const g = GRADES.find((x) => x.key === e.key);
      if (g && revealed) {
        e.preventDefault();
        grade(g.g);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [card, revealed, grade, onClose]);

  // A missed card waiting a few minutes: check again when it's due.
  useEffect(() => {
    if (!card || card.due <= now) return;
    const t = setTimeout(() => setNow(Date.now()), Math.min(card.due - now, AHEAD) + 50);
    return () => clearTimeout(t);
  }, [card, now]);

  const upcoming = scope.filter((c) => c.due > now).sort((a, b) => a.due - b.due)[0];
  const heading = paperId ? titleOf(paperId) : "All papers";

  return (
    <div className="settings-layer review">
      <header className="sr-headerbar" data-tauri-drag-region>
        <div className="sr-headerbar-start" data-tauri-drag-region>
          <button className="sr-btn sr-btn-flat" onClick={onClose} title="Back (Esc)">
            <ArrowLeft />
            Back
          </button>
        </div>
        <div className="sr-headerbar-title" data-tauri-drag-region>
          <span className="sr-title" data-tauri-drag-region>
            Review
          </span>
          <span className="sr-subtitle" data-tauri-drag-region>
            {heading}
          </span>
        </div>
        <div className="sr-headerbar-end" data-tauri-drag-region>
          {card && <span className="sr-caption sr-dim review-left">{left === 1 ? "1 left" : `${left} left`}</span>}
          <WindowControls platform={platform} />
        </div>
      </header>
      <div className="app-body review-body">
        {card ? (
          <main className="review-card" key={card.id}>
            <div className="review-question">
              <Answer text={card.front} onJump={(i) => onOpenPage(card.paperId, i)} />
            </div>
            {revealed ? (
              <>
                <div className="review-answer">
                  <Answer text={card.back} onJump={(i) => onOpenPage(card.paperId, i)} />
                </div>
                <button className="sr-source review-source" onClick={() => onOpenPage(card.paperId, card.page ?? 0)}>
                  <span className="sr-source-kind" style={{ color: "var(--source-paper)" }}>
                    <FileText className="sr-icon" />
                    {card.page === null ? "Open the paper" : `p. ${card.page + 1}`}
                  </span>
                  {paperId === null && <span className="sr-source-title">{titleOf(card.paperId)}</span>}
                </button>
                <div className="review-grades">
                  {GRADES.map(({ g, label, key }) => (
                    <button key={g} className={`sr-btn review-grade grade-${g}`} onClick={() => grade(g)} title={`${label} (${key})`}>
                      <span>{label}</span>
                      <span className="sr-caption">{nextLabel(card, g, now)}</span>
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <button className="sr-btn sr-btn-pill sr-btn-suggested review-show" onClick={() => setRevealed(true)}>
                Show answer
              </button>
            )}
            <span className="sr-caption sr-dim review-keys">
              {revealed ? "Keys 1–4 grade the card" : "Space shows the answer"}
            </span>
          </main>
        ) : (
          <main className="empty">
            <div className="empty-icon">
              <PartyPopper />
            </div>
            <h1>{reviewed ? "All done for now" : "Nothing to review"}</h1>
            <p>
              {reviewed ? `You reviewed ${reviewed === 1 ? "1 card" : `${reviewed} cards`}. ` : ""}
              {upcoming ? `The next card is due in ${spanLabel(upcoming.due - now)}.` : "Add cards from your notes or the chat."}
            </p>
            <button className="sr-btn sr-btn-pill sr-btn-suggested" onClick={onClose}>
              Back to reading
            </button>
          </main>
        )}
      </div>
    </div>
  );
}
