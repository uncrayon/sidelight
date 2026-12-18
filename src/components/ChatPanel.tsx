import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowUp,
  BookOpen,
  Bookmark,
  BookmarkCheck,
  Check,
  ChevronDown,
  Copy,
  FileText,
  Globe,
  History,
  Layers,
  LoaderCircle,
  MessageSquare,
  MessagesSquare,
  Plus,
  Quote as QuoteIcon,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { ai, pickerLabel, pickProvider, providerLabel, type ChatTurn, type Overview, type Provider } from "../lib/ai";
import { ModelPicker } from "./ModelPicker";
import { SideChat, type SidePlace } from "./SideChat";
import { chatSelection, type ChatPick } from "../lib/chatSelection";
import { newId as sideId } from "../lib/docs";
import type { PastChat, Quote, SavedAnswer, StoredMsg } from "../lib/paperData";
import { reduce, type Msg } from "../lib/chat";
import type { LoadedPaper } from "../lib/pdf";
import { pageTexts, paperContext } from "../lib/paperText";
import { Answer, hostOf, openExternal, sourcesOf } from "./Answer";

export type { Quote };


interface Props {
  paper: LoadedPaper;
  current: number;
  overview: Overview | null;
  quote: Quote | null;
  onQuoteChange: (q: Quote | null) => void;
  onOpenSettings: () => void;
  onRecheck: () => void;
  /** Changes the models overview right away, while the choice is saved. */
  onOverview: (change: (o: Overview) => Overview) => void;
  onJump: (index: number) => void;
  /** This chat's id: Claude and Codex keep it open between questions. */
  chatId: string;
  /** The chat as it was saved, shown when the panel opens. */
  initial: StoredMsg[];
  pastChats: PastChat[];
  onPersist: (msgs: StoredMsg[]) => void;
  onNewChat: () => void;
  onResume: (id: string) => void;
  savedIds: Set<string>;
  onToggleSave: (a: SavedAnswer) => void;
  onCards: (question: string, quote: Quote | null, answer: string) => void;
}

const SUGGESTIONS = [
  "Summarize this paper in a few sentences.",
  "What is the main result, and how is it proved?",
  "Explain the key terms for someone new to the field.",
];

let nextId = 0;
const newId = () => `${Date.now().toString(36)}-${nextId++}`;

const when = (t: number) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short" });


export function ChatPanel({
  paper,
  current,
  overview,
  quote,
  onQuoteChange,
  onOpenSettings,
  onRecheck,
  onOverview,
  onJump,
  chatId,
  initial,
  pastChats,
  onPersist,
  onNewChat,
  onResume,
  savedIds,
  onToggleSave,
  onCards,
}: Props) {
  const [msgs, setMsgs] = useState<Msg[]>(initial);
  const [history, setHistory] = useState(false);
  const [draft, setDraft] = useState("");
  const [providerId, setProviderId] = useState<string | null>(null);
  const [web, setWeb] = useState<boolean | null>(null);
  const [menu, setMenu] = useState(false);
  const running = useRef<string | null>(null);
  const thread = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLElement>(null);
  // Text selected in a message, with where its bar goes in the panel.
  const [pick, setPick] = useState<(ChatPick & { x: number; y: number; below: boolean }) | null>(null);
  const [side, setSide] = useState<{ id: string; quote: string; history: ChatTurn[]; place: SidePlace } | null>(null);

  const provider = pickProvider(overview, providerId);
  const patchProvider = (id: string, patch: Partial<Provider>) =>
    onOverview((o) => ({ ...o, providers: o.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)) }));
  const webAllowed = provider?.kind === "claude" || provider?.kind === "codex";
  const useWeb = webAllowed && (web ?? overview?.web ?? true);
  const busy = msgs.some((m) => m.streaming);

  // Save the chat whenever it settles: not while an answer is still being written.
  const persisted = useRef<Msg[]>(msgs);
  useEffect(() => {
    if (busy || msgs === persisted.current) return;
    persisted.current = msgs;
    onPersist(msgs.map(({ status: _status, streaming: _streaming, ...m }) => m));
  }, [msgs, busy, onPersist]);

  // Stop a running answer when the paper closes.
  useEffect(
    () => () => {
      if (running.current) ai.cancel(running.current).catch(() => {});
    },
    [],
  );

  useEffect(() => {
    if (quote) input.current?.focus();
  }, [quote]);

  // Selecting text in a message offers to quote it or ask about it in a side chat.
  useEffect(() => {
    const el = thread.current;
    if (!el) return;
    const read = () => {
      const p = chatSelection(el);
      const box = panel.current?.getBoundingClientRect();
      if (!p || !box) return setPick(null);
      const x = Math.min(Math.max(p.rect.left + p.rect.width / 2 - box.left, 110), box.width - 110);
      const below = p.rect.top - box.top < 96;
      setPick({ ...p, x, y: below ? p.rect.bottom - box.top + 8 : p.rect.top - box.top - 8, below });
    };
    const up = () => setTimeout(read, 0);
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPick(null);
      else if (e.shiftKey) setTimeout(read, 0);
    };
    const collapse = () => getSelection()?.isCollapsed && setPick(null);
    const hide = () => setPick(null);
    el.addEventListener("pointerup", up);
    el.addEventListener("scroll", hide, { passive: true });
    window.addEventListener("keyup", key);
    document.addEventListener("selectionchange", collapse);
    return () => {
      el.removeEventListener("pointerup", up);
      el.removeEventListener("scroll", hide);
      window.removeEventListener("keyup", key);
      document.removeEventListener("selectionchange", collapse);
    };
  }, []);

  const quotePick = () => {
    if (!pick) return;
    onQuoteChange({ text: pick.text, page: current, fromChat: true });
    getSelection()?.removeAllRanges();
    setPick(null);
  };

  const askAside = () => {
    const box = panel.current?.getBoundingClientRect();
    if (!pick || !box) return;
    // The chat up to the passage; a question's passage brings its answer along.
    let upto = msgs.findIndex((m) => m.id === pick.msgId);
    if (msgs[upto]?.role === "user" && msgs[upto + 1]?.role === "assistant") upto += 1;
    const history: ChatTurn[] = msgs
      .slice(0, upto + 1)
      .filter((m) => !m.error && m.content.trim())
      .map((m) => ({ role: m.role, content: m.prompt ?? m.content }));
    // Below the passage when there's room, else above it, filling the space on that side.
    const below = box.bottom - pick.rect.bottom - 20;
    const above = pick.rect.top - box.top - 64;
    const place: SidePlace =
      below >= 280 || below >= above
        ? { top: Math.max(pick.rect.bottom - box.top + 8, 52), maxHeight: Math.max(below, 200) }
        : { bottom: box.bottom - pick.rect.top + 8, maxHeight: Math.max(above, 200) };
    setSide({ id: `${chatId}-side-${sideId()}`, quote: pick.text, history, place });
    getSelection()?.removeAllRanges();
    setPick(null);
  };

  // Follow the answer as it grows, unless the reader scrolled up to read.
  useEffect(() => {
    const el = thread.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight;
  }, [msgs]);

  const update = useCallback((id: string, f: (m: Msg) => Msg) => setMsgs((ms) => ms.map((m) => (m.id === id ? f(m) : m))), []);

  const send = async (text: string, q: Quote | null, history: Msg[]) => {
    if (!provider || !text.trim()) return;
    const about = q?.fromChat ? "About this part of our conversation" : `About this passage on page ${(q?.page ?? 0) + 1}`;
    const prompt = q ? `${about}:\n> ${q.text.replace(/\n/g, "\n> ")}\n\n${text.trim()}` : text.trim();
    const user: Msg = { id: newId(), role: "user", content: text.trim(), prompt, quote: q };
    const answer: Msg = { id: newId(), role: "assistant", content: "", label: providerLabel(provider) + (provider.effort ? ` · ${provider.effort}` : ""), status: "Reading the paper…", streaming: true };
    setMsgs([...history, user, answer]);
    requestAnimationFrame(() => thread.current && (thread.current.scrollTop = thread.current.scrollHeight));

    const turns: ChatTurn[] = history
      .filter((m) => !m.error && m.content.trim())
      .map((m) => ({ role: m.role, content: m.prompt ?? m.content }));
    turns.push({ role: "user", content: prompt });

    try {
      const texts = await pageTexts(paper.doc);
      const context = paperContext(paper.title ?? paper.fileName, texts, provider.maxPaperChars, q?.page ?? current);
      if (!context.text.replace(/\[Page \d+\]/g, "").trim()) {
        update(answer.id, (m) =>
          reduce(m, {
            type: "error",
            kind: "other",
            message: "This PDF has no text to read: it may be a scan. Reading scanned papers comes in a later build.",
          }),
        );
        return;
      }
      update(answer.id, (m) => ({ ...m, status: `Asking ${provider.name}…` }));
      running.current = answer.id;
      await ai.ask(
        { id: answer.id, provider: provider.id, web: useWeb, paper: context, messages: turns, chat: chatId },
        (e) => update(answer.id, (m) => reduce(m, e)),
      );
    } catch (e) {
      update(answer.id, (m) => reduce(m, { type: "error", kind: "other", message: String((e as Error)?.message ?? e) }));
    } finally {
      running.current = null;
      update(answer.id, (m) => (m.streaming ? { ...m, streaming: false, stopped: true, status: undefined } : m));
    }
  };

  const submit = () => {
    if (busy || !draft.trim()) return;
    const text = draft;
    setDraft("");
    onQuoteChange(null);
    send(text, quote, msgs);
  };

  const stop = () => {
    if (running.current) ai.cancel(running.current).catch(() => {});
  };

  const retry = () => {
    const lastUser = [...msgs].reverse().find((m) => m.role === "user");
    if (!lastUser) return;
    send(lastUser.content, lastUser.quote ?? null, msgs.slice(0, msgs.lastIndexOf(lastUser)));
  };

  const leave = () => {
    stop();
    ai.endChat(chatId).catch(() => {});
  };

  const newChat = () => {
    leave();
    onNewChat();
  };

  return (
    <aside className="sr-chat" aria-label="Chat" ref={panel}>
      <div className="chat-head">
        <span>Ask about this paper</span>
        <span className="chat-history-anchor">
          <button
            className="sr-btn sr-btn-flat sr-btn-icon"
            aria-label="Earlier chats"
            title="Earlier chats"
            aria-haspopup="menu"
            aria-expanded={history}
            disabled={!pastChats.length || busy}
            onClick={() => setHistory(!history)}
          >
            <History />
          </button>
          {history && (
            <Popup className="menu chat-history" anchor=".chat-history-anchor" onDismiss={() => setHistory(false)}>
              {pastChats.map((c) => (
                <button
                  key={c.id}
                  className="menu-item chat-history-item"
                  role="menuitem"
                  onClick={() => {
                    setHistory(false);
                    leave();
                    onResume(c.id);
                  }}
                >
                  <span className="chat-history-title">{c.title}</span>
                  <span className="sr-caption sr-dim">{when(c.updatedAt)}</span>
                </button>
              ))}
            </Popup>
          )}
        </span>
        <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="New chat" title="New chat" onClick={newChat} disabled={!msgs.length}>
          <Plus />
        </button>
      </div>

      <div className="chat-body sr-thread" ref={thread}>
        {!overview ? (
          <div className="chat-empty">
            <LoaderCircle className="spin" style={{ alignSelf: "center" }} />
            <span>Checking which models you can use…</span>
          </div>
        ) : !provider ? (
          <div className="chat-empty">
            <MessageSquare style={{ alignSelf: "center", width: 32, height: 32, strokeWidth: 1.5 }} />
            <strong>Connect a model to ask about this paper</strong>
            <span>Use your Claude or ChatGPT plan through their apps on this computer, or an API key.</span>
            <button className="sr-btn sr-btn-suggested" style={{ alignSelf: "center" }} onClick={onOpenSettings}>
              Set up models…
            </button>
          </div>
        ) : msgs.length === 0 ? (
          <div className="chat-empty">
            <Sparkles style={{ alignSelf: "center", width: 28, height: 28, strokeWidth: 1.5 }} />
            <strong>Ask anything about this paper</strong>
            <span>Answers cite its pages. Select a passage in the paper to ask about it.</span>
            <div className="chat-suggestions">
              {SUGGESTIONS.map((s) => (
                <button key={s} className="sr-btn" onClick={() => send(s, null, [])}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          msgs.map((m, i) =>
            m.role === "user" ? (
              <div key={m.id} className="sr-msg-user" data-msg={m.id}>
                {m.quote && (
                  <div className="sr-quote">
                    <QuoteIcon className="sr-icon" />
                    <span>{m.quote.text}</span>
                  </div>
                )}
                <div>{m.content}</div>
              </div>
            ) : (
              <AssistantMessage
                key={m.id}
                m={m}
                asked={msgs[i - 1]?.role === "user" ? msgs[i - 1] : null}
                saved={savedIds.has(m.id)}
                onToggleSave={onToggleSave}
                onCards={onCards}
                onJump={onJump}
                onRetry={retry}
                onRecheck={onRecheck}
                onOpenSettings={onOpenSettings}
                last={m === msgs[msgs.length - 1]}
              />
            ),
          )
        )}
      </div>

      {pick && (
        <div
          className="sr-popover chat-pick"
          role="toolbar"
          aria-label="Selected text"
          style={{ left: pick.x, top: pick.y, transform: pick.below ? "translateX(-50%)" : "translate(-50%, -100%)" }}
          onPointerDown={(e) => e.preventDefault()} // keep the selection
        >
          <button className="sr-btn sr-btn-flat" onClick={askAside}>
            <MessagesSquare />
            Ask in side chat
          </button>
          <span className="sr-popover-sep" />
          <button className="sr-btn sr-btn-flat" onClick={quotePick}>
            <QuoteIcon />
            Quote
          </button>
        </div>
      )}
      {side && (
        <SideChat
          key={side.id}
          id={side.id}
          provider={provider}
          web={useWeb}
          paper={paper}
          current={current}
          history={side.history}
          quote={side.quote}
          place={side.place}
          onJump={onJump}
          onClose={() => setSide(null)}
        />
      )}

      <div className="chat-foot">
        <div className="sr-composer">
          {quote && (
            <div className="sr-quote composer-quote">
              <QuoteIcon className="sr-icon" />
              <span>{quote.text}</span>
              <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Remove passage" onClick={() => onQuoteChange(null)}>
                <X />
              </button>
            </div>
          )}
          <textarea
            ref={input}
            rows={2}
            aria-label="Ask about the paper"
            placeholder={quote ? (quote.fromChat ? "Ask about this part" : "Ask about this passage") : msgs.length ? "Ask a follow-up" : "Ask about this paper"}
            value={draft}
            disabled={!provider}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <div className="sr-composer-bar">
            <button
              className="sr-btn sr-btn-flat"
              disabled={!webAllowed}
              title={webAllowed ? "Where answers may look" : "Web search works with Claude and Codex"}
              onClick={() => setWeb(!useWeb)}
            >
              {useWeb ? <Globe /> : <FileText />}
              {useWeb ? "Paper, then web" : "Paper only"}
            </button>
            <span className="composer-menu-anchor">
              <button
                className="sr-btn sr-btn-flat composer-model"
                aria-haspopup="menu"
                aria-expanded={menu}
                disabled={!overview}
                title={provider ? `${providerLabel(provider)}${provider.effort ? ` · ${provider.effort} effort` : ""}` : undefined}
                onClick={() => setMenu(!menu)}
              >
                <span>{provider ? pickerLabel(provider) : "No model"}</span>
                <ChevronDown />
              </button>
              {menu && overview && (
                <ModelPicker
                  overview={overview}
                  provider={provider}
                  onProvider={(id) => {
                    setProviderId(id);
                    onOverview((o) => ({ ...o, defaultProvider: id }));
                    ai.setDefault(id).catch(onRecheck);
                  }}
                  onModel={(model) => {
                    if (!provider) return;
                    patchProvider(provider.id, { model });
                    ai.setModel(provider.id, model).catch(onRecheck);
                  }}
                  onEffort={(effort) => {
                    if (!provider) return;
                    patchProvider(provider.id, { effort });
                    ai.setEffort(provider.id, effort).catch(onRecheck);
                  }}
                  onSettings={() => {
                    setMenu(false);
                    onOpenSettings();
                  }}
                  onDismiss={() => setMenu(false)}
                />
              )}
            </span>
            <span style={{ flex: 1 }} />
            {busy ? (
              <button className="sr-btn sr-btn-circular" aria-label="Stop" title="Stop" onClick={stop}>
                <Square />
              </button>
            ) : (
              <button className="sr-btn sr-btn-suggested sr-btn-circular" aria-label="Send" title="Send (Enter)" disabled={!provider || !draft.trim()} onClick={submit}>
                <ArrowUp />
              </button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}

function AssistantMessage({
  m,
  asked,
  saved,
  onToggleSave,
  onCards,
  last,
  onJump,
  onRetry,
  onRecheck,
  onOpenSettings,
}: {
  m: Msg;
  asked: Msg | null;
  saved: boolean;
  onToggleSave: (a: SavedAnswer) => void;
  onCards: (question: string, quote: Quote | null, answer: string) => void;
  last: boolean;
  onJump: (i: number) => void;
  onRetry: () => void;
  onRecheck: () => void;
  onOpenSettings: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const sources = m.streaming ? [] : sourcesOf(m.content);
  return (
    <div className="sr-msg-ai" data-msg={m.id}>
      <div className="sr-msg-head">
        <Sparkles className="sr-icon" />
        <span>{m.label}</span>
      </div>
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
          <div className="sr-msg-actions">
            {m.error.kind === "signIn" && (
              <button className="sr-btn sr-btn-small" onClick={onRecheck}>
                I've signed in
              </button>
            )}
            {m.error.kind === "key" && (
              <button className="sr-btn sr-btn-small" onClick={onOpenSettings}>
                Open settings
              </button>
            )}
            {last && (
              <button className="sr-btn sr-btn-small" onClick={onRetry}>
                Try again
              </button>
            )}
          </div>
        </div>
      )}
      {sources.length > 0 && (
        <div className="sr-sources">
          {sources.map((s) =>
            s.kind === "paper" ? (
              <button key={s.href} className="sr-source" onClick={() => onJump(Number(s.href.slice(6)) - 1)}>
                <span className="sr-source-kind" style={{ color: "var(--source-paper)" }}>
                  <FileText className="sr-icon" />
                  This paper · {s.label}
                </span>
              </button>
            ) : (
              <a
                key={s.href}
                className="sr-source"
                href={s.href}
                onClick={(e) => {
                  e.preventDefault();
                  openExternal(s.href);
                }}
              >
                <span className="sr-source-kind" style={{ color: s.kind === "lit" ? "var(--source-literature)" : "var(--source-web)" }}>
                  {s.kind === "lit" ? <BookOpen className="sr-icon" /> : <Globe className="sr-icon" />}
                  {s.kind === "lit" ? "Another paper" : `Web · ${hostOf(s.href)}`}
                </span>
                <span className="sr-source-title">{s.label}</span>
              </a>
            ),
          )}
        </div>
      )}
      {!m.streaming && m.content && (
        <div className="sr-msg-actions">
          <button
            className="sr-btn sr-btn-flat sr-btn-small"
            onClick={() => {
              navigator.clipboard.writeText(m.content).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? <Check /> : <Copy />}
            {copied ? "Copied" : "Copy"}
          </button>
          {asked && !m.error && (
            <>
              <button
                className="sr-btn sr-btn-flat sr-btn-small"
                aria-pressed={saved}
                title={saved ? "In your notes. Click to remove it." : "Keep this answer in Notes"}
                onClick={() =>
                  onToggleSave({
                    id: m.id,
                    question: asked.content,
                    quote: asked.quote ?? null,
                    answer: m.content,
                    model: m.label ?? "",
                    createdAt: Date.now(),
                  })
                }
              >
                {saved ? <BookmarkCheck /> : <Bookmark />}
                {saved ? "Saved" : "Save as note"}
              </button>
              <button className="sr-btn sr-btn-flat sr-btn-small" title="Turn this answer into flashcards" onClick={() => onCards(asked.content, asked.quote ?? null, m.content)}>
                <Layers />
                Make cards
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** A menu that closes on a click elsewhere or Escape. */
function Popup({ className, anchor, onDismiss, children }: { className: string; anchor: string; onDismiss: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (!ref.current?.contains(t) && !t.closest(anchor)) dismiss.current();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && dismiss.current();
    window.addEventListener("pointerdown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("keydown", key);
    };
  }, [anchor]);
  return (
    <div className={className} role="menu" ref={ref}>
      {children}
    </div>
  );
}
