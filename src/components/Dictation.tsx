// The mic in the chat box: listening, writing what was said, and the one-time setup card.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Download, Languages, LoaderCircle, Lock, Mic, MicOff, X } from "lucide-react";
import { errorText } from "../lib/ai";
import { cancelSpeechDownload, dictation, dismissSpeechError, downloadSpeech, MB, refreshSpeech, useSpeech, type Heard } from "../lib/dictation";

const isMac = typeof navigator !== "undefined" && /Mac OS X|Macintosh/.test(navigator.userAgent);
export const DICTATE_KEYS = isMac ? "⇧⌘D" : "Ctrl+Shift+D";
/** Bars in the meter, newest on the right. */
const BARS = 30;

export type Phase = "idle" | "listening" | "writing";

export interface Dictation {
  phase: Phase;
  levels: number[];
  seconds: number;
  error: string | null;
  card: boolean;
  /** The mic button: listens, or opens the setup card when the model isn't here yet. */
  press: () => void;
  done: () => void;
  cancel: () => void;
  closeCard: () => void;
  clearError: () => void;
}

/** Listening in one chat box. `onText` gets what was said; `active` is whether this box is the one
 * the shortcut speaks to. */
export function useDictation({ onText, active, disabled }: { onText: (text: string) => void; active: boolean; disabled: boolean }): Dictation {
  const speech = useSpeech();
  const [phase, setPhase] = useState<Phase>("idle");
  const [levels, setLevels] = useState<number[]>([]);
  const [began, setBegan] = useState(0);
  const [now, setNow] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [card, setCard] = useState(false);
  // Bumped by Cancel, so a transcription that finishes afterwards is dropped.
  const turn = useRef(0);
  const text = useRef(onText);
  text.current = onText;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  const done = useCallback(async () => {
    if (phaseRef.current !== "listening") return;
    const mine = turn.current;
    setPhase("writing");
    try {
      const said = await dictation.stop();
      if (turn.current === mine) text.current(said);
    } catch (e) {
      if (turn.current === mine) setError(errorText(e));
    }
    if (turn.current === mine) setPhase("idle");
  }, []);

  const cancel = useCallback(() => {
    if (phaseRef.current === "idle") return;
    turn.current++;
    setPhase("idle");
    dictation.cancel().catch(() => {});
  }, []);

  const listen = useCallback(async () => {
    setError(null);
    setLevels([]);
    const mine = ++turn.current;
    const heard = (h: Heard) => {
      if (turn.current !== mine) return;
      if (h.kind === "level") setLevels((l) => [...l.slice(-(BARS - 1)), h.value]);
      else if (h.error) {
        setError(h.error);
        cancel();
      } else void done();
    };
    try {
      setPhase("listening");
      setBegan(Date.now());
      setNow(Date.now());
      await dictation.start(heard);
    } catch (e) {
      if (turn.current !== mine) return;
      setPhase("idle");
      setError(errorText(e));
    }
  }, [cancel, done]);

  const press = useCallback(async () => {
    if (disabled) return;
    if (phaseRef.current === "listening") return void done();
    if (phaseRef.current !== "idle") return;
    const status = (await refreshSpeech()) ?? speech.status;
    if (status?.installed && !status.problem) {
      setCard(false);
      void listen();
    } else setCard((c) => !c);
  }, [disabled, done, listen, speech.status]);

  // The meter's clock.
  useEffect(() => {
    if (phase !== "listening") return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [phase]);

  // The shortcut, and Esc / Enter while listening.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        e.stopPropagation();
        void press();
      } else if (phaseRef.current !== "idle" && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      } else if (phaseRef.current === "listening" && e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        void done();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, press, cancel, done]);

  // Leaving the chat stops listening.
  useEffect(() => () => void (phaseRef.current !== "idle" && dictation.cancel().catch(() => {})), []);

  return {
    phase,
    levels,
    seconds: Math.max(0, Math.floor((now - began) / 1000)),
    error,
    card,
    press: () => void press(),
    done: () => void done(),
    cancel,
    closeCard: () => setCard(false),
    clearError: () => setError(null),
  };
}

/** Puts dictated words where the cursor is in `box`, with a space between them and what's there,
 * then leaves the cursor after them. */
export function insertDictated(box: HTMLTextAreaElement | null, draft: string, text: string, setDraft: (value: string) => void) {
  const at = box ? box.selectionStart : draft.length;
  const to = box ? box.selectionEnd : draft.length;
  const before = draft.slice(0, at);
  const after = draft.slice(to);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const trail = after && !/^\s/.test(after) ? " " : "";
  setDraft(before + lead + text + trail + after);
  const caret = (before + lead + text).length;
  requestAnimationFrame(() => {
    box?.focus();
    box?.setSelectionRange(caret, caret);
  });
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

/** The composer bar while listening or writing; `small` for the side chat. */
export function DictationRow({ d, small }: { d: Dictation; small?: boolean }) {
  const bars = [...Array(Math.max(0, BARS - d.levels.length)).fill(0), ...d.levels];
  const size = small ? " sr-btn-small" : "";
  return (
    <div className={small ? "sr-composer-bar sr-dictation-small" : "sr-composer-bar"}>
      {d.phase === "listening" ? (
        <span className="sr-dictation" role="status">
          <span className="sr-rec-dot" />
          <b>Listening</b>
          <span className="sr-num">{clock(d.seconds)}</span>
          <span className="sr-meter" aria-hidden="true">
            {bars.map((v, i) => (
              <span key={i} style={{ height: `${3 + Math.round(v * (small ? 15 : 19))}px` }} />
            ))}
          </span>
        </span>
      ) : (
        <span className="sr-dictation" role="status">
          <LoaderCircle className="sr-icon spin" />
          <b>Writing what you said…</b>
        </span>
      )}
      <button className={`sr-btn sr-btn-flat sr-btn-circular dictation-cancel${size}`} aria-label="Cancel" title="Cancel (Esc)" onClick={d.cancel}>
        <X />
      </button>
      <button className={`sr-btn sr-btn-suggested sr-btn-circular${size}`} aria-label="Done" title="Done (Enter)" disabled={d.phase !== "listening"} onClick={d.done}>
        <Check />
      </button>
    </div>
  );
}

/** A problem with dictation, above the text box. */
export function DictationError({ d }: { d: Dictation }) {
  if (!d.error) return null;
  return (
    <div className="composer-note composer-error" role="alert">
      <MicOff className="sr-icon" />
      <span>{d.error}</span>
      <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Dismiss" onClick={d.clearError}>
        <X />
      </button>
    </div>
  );
}

/** The mic button, with the setup card above it the first time; `small` for the side chat. */
export function MicButton({ d, disabled, small }: { d: Dictation; disabled: boolean; small?: boolean }) {
  const speech = useSpeech();
  const downloading = speech.status?.downloading != null;
  return (
    <span className="composer-menu-anchor dictation-anchor">
      <button
        className={`sr-btn sr-btn-flat sr-btn-circular composer-mic${small ? " sr-btn-small" : ""}`}
        aria-label="Dictate"
        aria-pressed={d.card || undefined}
        aria-haspopup={speech.status?.installed ? undefined : "dialog"}
        title={downloading ? "Downloading the speech model…" : `Dictate (${DICTATE_KEYS})`}
        disabled={disabled}
        onClick={d.press}
      >
        {downloading ? <LoaderCircle className="spin" /> : <Mic />}
      </button>
      {d.card && <SetupCard d={d} />}
    </span>
  );
}

function SetupCard({ d }: { d: Dictation }) {
  const { status, error } = useSpeech();
  const ref = useRef<HTMLDivElement>(null);
  // Below its box instead, when there's no room above it in the chat.
  const [below, setBelow] = useState(false);
  const close = useRef(d.closeCard);
  close.current = d.closeCard;
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (!ref.current?.contains(t) && !t.closest(".dictation-anchor")) close.current();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("pointerdown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("keydown", key);
    };
  }, []);
  useEffect(() => {
    void refreshSpeech();
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || below) return;
    const top = el.closest(".sr-chat")?.getBoundingClientRect().top ?? 0;
    if (el.getBoundingClientRect().top < top + 4) setBelow(true);
  });

  const size = status?.size ?? 485_425_504;
  let body;
  if (!status) {
    body = <p>Checking…</p>;
  } else if (status.problem) {
    body = (
      <>
        <h3>Dictation can't run here</h3>
        <p>{status.problem}</p>
        <div className="sr-dictation-actions">
          <button className="sr-btn" onClick={d.closeCard}>
            Close
          </button>
        </div>
      </>
    );
  } else if (status.downloading !== null) {
    const pct = Math.min(100, Math.round((status.downloading / size) * 100));
    body = (
      <>
        <h3>Downloading the speech model</h3>
        <div className="sr-progress" role="progressbar" aria-label="Download" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${pct}%` }} />
        </div>
        <p className="sr-num">
          {MB(status.downloading)} of {MB(size)} MB · you can close this; it keeps going
        </p>
        <div className="sr-dictation-actions">
          <button className="sr-btn sr-btn-flat" onClick={() => void cancelSpeechDownload()}>
            Cancel download
          </button>
        </div>
      </>
    );
  } else if (status.installed) {
    body = (
      <>
        <h3>Dictation is ready</h3>
        <p>Press the mic or {DICTATE_KEYS}, speak, then press Done or Enter. Your words land in the box to check before you send them.</p>
        <div className="sr-dictation-actions">
          <button className="sr-btn sr-btn-flat" onClick={d.closeCard}>
            Not now
          </button>
          <button className="sr-btn sr-btn-suggested" onClick={d.press}>
            <Mic />
            Start dictating
          </button>
        </div>
      </>
    );
  } else {
    body = (
      <>
        <h3>Dictate your questions</h3>
        <p>Sidelight turns what you say into text on this computer. It needs a speech model first.</p>
        <ul className="sr-dictation-facts">
          <li>
            <Download className="sr-icon" />
            Parakeet v3 by NVIDIA · {MB(size)} MB, once
          </li>
          <li>
            <Languages className="sr-icon" />
            English, Spanish and 23 other European languages
          </li>
          <li>
            <Lock className="sr-icon" />
            Runs on this computer; your voice is never sent
          </li>
        </ul>
        {error && (
          <div className="composer-note composer-error" role="alert">
            <MicOff className="sr-icon" />
            <span>{error}</span>
          </div>
        )}
        <div className="sr-dictation-actions">
          <button className="sr-btn sr-btn-flat" onClick={d.closeCard}>
            Not now
          </button>
          <button
            className="sr-btn sr-btn-suggested"
            onClick={() => {
              dismissSpeechError();
              void downloadSpeech();
            }}
          >
            {status.partial > 0 ? `Carry on (${MB(status.partial)} MB here)` : error ? "Try again" : "Download"}
          </button>
        </div>
      </>
    );
  }
  return (
    <div ref={ref} className={`sr-popover sr-dictation-card dictation-card${below ? " below" : ""}`} role="dialog" aria-label="Set up dictation">
      {body}
    </div>
  );
}
