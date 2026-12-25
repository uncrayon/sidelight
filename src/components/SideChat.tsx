import { useEffect, useRef, useState } from "react";
import { ArrowUp, LoaderCircle, Square, X } from "lucide-react";
import { ai, errorText, textOnly, type Provider } from "../lib/ai";
import { reduce, type Msg } from "../lib/chat";
import { newId } from "../lib/docs";
import type { LibraryScope } from "../lib/paperData";
import { documentContext } from "../lib/paperText";
import { libraryFor } from "../lib/shelf";
import { chatTurns, nounOf, type LoadedPaper } from "../lib/document";
import { Answer } from "./Answer";
import { DictationError, DictationRow, insertDictated, MicButton, useDictation } from "./Dictation";
import { dictation } from "../lib/dictation";

/** Where the side chat sits in the chat panel: pixels from the panel's top or bottom, and how tall it may grow. */
export type SidePlace = ({ top: number } | { bottom: number }) & { maxHeight: number };

interface Props {
  /** The side chat's own id: Claude and Codex keep it open apart from the main chat. */
  id: string;
  /** Whether this paper's tab is the one showing: the dictation shortcut speaks to it. */
  active: boolean;
  provider: Provider | null;
  web: boolean;
  /** Where the main chat's answers may look in the library: the same here. */
  library: LibraryScope;
  paper: LoadedPaper;
  current: number;
  /** The main chat up to the message the passage came from, with its pictures. */
  history: Msg[];
  quote: string;
  place: SidePlace;
  onJump: (index: number) => void;
  onClose: () => void;
}

const nameOf = (p: Provider) => (p.kind === "claude" ? "Claude" : p.kind === "codex" ? "Codex" : p.name);

/**
 * A short conversation about a passage of the chat, kept out of the main chat. It knows the
 * paper and the chat up to that passage; closing it throws it away.
 */
export function SideChat({ id, active, provider, web, library, paper, current, history, quote, place, onJump, onClose }: Props) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [draft, setDraft] = useState("");
  const running = useRef<string | null>(null);
  const thread = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const busy = msgs.some((m) => m.streaming);
  const dictate = useDictation({
    active,
    disabled: !provider,
    onText: (text) => insertDictated(input.current, draft, text, setDraft),
  });
  const dictating = dictate.phase !== "idle";

  useEffect(() => {
    input.current?.focus();
  }, []);
  // Closing stops an answer still being written and ends the side chat's process.
  useEffect(
    () => () => {
      if (running.current) ai.cancel(running.current).catch(() => {});
      ai.endChat(id).catch(() => {});
    },
    [id],
  );
  useEffect(() => {
    const el = thread.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [msgs]);

  const update = (mid: string, f: (m: Msg) => Msg) => setMsgs((ms) => ms.map((m) => (m.id === mid ? f(m) : m)));

  const send = async () => {
    const text = draft.trim();
    if (!provider || !text || busy) return;
    setDraft("");
    const prompt = msgs.length ? text : `About this part of our conversation:\n> ${quote.replace(/\n/g, "\n> ")}\n\n${text}`;
    const user: Msg = { id: newId(), role: "user", content: text, prompt };
    const answer: Msg = { id: newId(), role: "assistant", content: "", status: `Reading the ${nounOf(paper)}…`, streaming: true };
    const asked = [...history, ...msgs.filter((m) => !m.error && m.content.trim()), user];
    setMsgs((ms) => [...ms, user, answer]);
    try {
      const turns = await chatTurns(paper, asked, 0, textOnly(provider));
      const { context } = await documentContext(paper, provider, current);
      running.current = answer.id;
      await ai.ask({ id: answer.id, provider: provider.id, web, library: libraryFor(library, paper.id), paper: context, messages: turns, chat: id }, (e) =>
        update(answer.id, (m) => reduce(m, e)),
      );
    } catch (e) {
      update(answer.id, (m) => reduce(m, { type: "error", kind: "other", message: errorText(e) }));
    } finally {
      running.current = null;
      update(answer.id, (m) => (m.streaming ? { ...m, streaming: false, stopped: true, status: undefined } : m));
    }
  };

  return (
    <div className="sr-popover side-chat" role="dialog" aria-label="Side chat" style={place}>
      <div className="side-chat-head">
        <div className="side-chat-quote">{quote}</div>
        <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Close side chat" title="Close (Esc)" onClick={onClose}>
          <X />
        </button>
      </div>
      {msgs.length > 0 && (
        <div className="side-chat-thread" ref={thread}>
          {msgs.map((m) =>
            m.role === "user" ? (
              <div key={m.id} className="side-chat-user">
                {m.content}
              </div>
            ) : (
              <div key={m.id} className="side-chat-answer">
                {m.content && <Answer text={m.content} onJump={onJump} />}
                {m.streaming && (
                  <span className="sr-thinking">
                    <LoaderCircle className="sr-icon spin" />
                    {m.status ?? "Writing…"}
                  </span>
                )}
                {m.stopped && <span className="sr-caption sr-dim">Stopped.</span>}
                {m.error && (
                  <div className="chat-error" role="alert">
                    <Answer text={m.error.message} onJump={onJump} />
                  </div>
                )}
              </div>
            ),
          )}
        </div>
      )}
      <DictationError d={dictate} />
      <div className={dictating ? "side-chat-input dictating" : "side-chat-input"}>
        <textarea
          ref={input}
          rows={1}
          aria-label="Ask in the side chat"
          placeholder={dictating ? "Speak; your words appear here" : provider ? `Reply to ${nameOf(provider)}` : "Connect a model first"}
          disabled={!provider}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              if (dictate.card) dictate.closeCard();
              else onClose();
            } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        {dictating ? (
          <DictationRow d={dictate} small />
        ) : (
          dictation.available() && <MicButton d={dictate} disabled={!provider} small />
        )}
        {dictating ? null : busy ? (
          <button className="sr-btn sr-btn-circular sr-btn-small" aria-label="Stop" title="Stop" onClick={() => running.current && ai.cancel(running.current)}>
            <Square />
          </button>
        ) : (
          <button className="sr-btn sr-btn-suggested sr-btn-circular sr-btn-small" aria-label="Send" title="Send (Enter)" disabled={!provider || !draft.trim()} onClick={send}>
            <ArrowUp />
          </button>
        )}
      </div>
    </div>
  );
}
