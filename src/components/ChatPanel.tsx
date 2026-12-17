import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  Copy,
  FileText,
  Globe,
  LoaderCircle,
  MessageSquare,
  Plus,
  Quote as QuoteIcon,
  Settings,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { ai, pickProvider, providerLabel, type ChatEvent, type ChatTurn, type Overview } from "../lib/ai";
import type { LoadedPaper } from "../lib/pdf";
import { pageTexts, paperContext } from "../lib/paperText";
import { Answer, hostOf, openExternal, sourcesOf } from "./Answer";

export interface Quote {
  text: string;
  /** Page index, from 0. */
  page: number;
}

interface Msg {
  id: string;
  role: "user" | "assistant";
  /** What the person typed, or the answer so far. */
  content: string;
  /** What the model was sent for this turn, with the quoted passage. */
  prompt?: string;
  quote?: Quote | null;
  label?: string;
  status?: string;
  streaming?: boolean;
  stopped?: boolean;
  error?: { message: string; kind: "signIn" | "key" | "other" };
}

interface Props {
  paper: LoadedPaper;
  current: number;
  overview: Overview | null;
  quote: Quote | null;
  onQuoteChange: (q: Quote | null) => void;
  onOpenSettings: () => void;
  onRecheck: () => void;
  onJump: (index: number) => void;
}

const SUGGESTIONS = [
  "Summarize this paper in a few sentences.",
  "What is the main result, and how is it proved?",
  "Explain the key terms for someone new to the field.",
];

let nextId = 0;
const newId = () => `${Date.now().toString(36)}-${nextId++}`;

function reduce(m: Msg, e: ChatEvent): Msg {
  switch (e.type) {
    case "status":
      return { ...m, status: e.text };
    case "delta":
      return { ...m, content: m.content + e.text, status: undefined };
    case "replace":
      return { ...m, content: e.text, status: undefined };
    case "done":
      return { ...m, streaming: false, status: undefined };
    case "error":
      return { ...m, streaming: false, status: undefined, error: { message: e.message, kind: e.kind } };
  }
}

export function ChatPanel({ paper, current, overview, quote, onQuoteChange, onOpenSettings, onRecheck, onJump }: Props) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [draft, setDraft] = useState("");
  const [providerId, setProviderId] = useState<string | null>(null);
  const [web, setWeb] = useState<boolean | null>(null);
  const [menu, setMenu] = useState(false);
  const running = useRef<string | null>(null);
  const thread = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  const provider = pickProvider(overview, providerId);
  const webAllowed = provider?.kind === "claude" || provider?.kind === "codex";
  const useWeb = webAllowed && (web ?? overview?.web ?? true);
  const busy = msgs.some((m) => m.streaming);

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

  // Follow the answer as it grows, unless the reader scrolled up to read.
  useEffect(() => {
    const el = thread.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight;
  }, [msgs]);

  const update = useCallback((id: string, f: (m: Msg) => Msg) => setMsgs((ms) => ms.map((m) => (m.id === id ? f(m) : m))), []);

  const send = async (text: string, q: Quote | null, history: Msg[]) => {
    if (!provider || !text.trim()) return;
    const prompt = q ? `About this passage on page ${q.page + 1}:\n> ${q.text.replace(/\n/g, "\n> ")}\n\n${text.trim()}` : text.trim();
    const user: Msg = { id: newId(), role: "user", content: text.trim(), prompt, quote: q };
    const answer: Msg = { id: newId(), role: "assistant", content: "", label: providerLabel(provider), status: "Reading the paper…", streaming: true };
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
        { id: answer.id, provider: provider.id, web: useWeb, paper: context, messages: turns },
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

  const newChat = () => {
    stop();
    setMsgs([]);
  };

  return (
    <aside className="sr-chat" aria-label="Chat">
      <div className="chat-head">
        <span>Ask about this paper</span>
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
          msgs.map((m) =>
            m.role === "user" ? (
              <div key={m.id} className="sr-msg-user">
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
            placeholder={quote ? "Ask about this passage" : msgs.length ? "Ask a follow-up" : "Ask about this paper"}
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
              <button className="sr-btn sr-btn-flat" aria-haspopup="menu" aria-expanded={menu} disabled={!overview} onClick={() => setMenu(!menu)}>
                {provider ? providerLabel(provider) : "No model"}
                <ChevronDown />
              </button>
              {menu && overview && (
                <ProviderMenu
                  overview={overview}
                  selected={provider?.id ?? null}
                  onPick={(id) => {
                    setProviderId(id);
                    setMenu(false);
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
  last,
  onJump,
  onRetry,
  onRecheck,
  onOpenSettings,
}: {
  m: Msg;
  last: boolean;
  onJump: (i: number) => void;
  onRetry: () => void;
  onRecheck: () => void;
  onOpenSettings: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const sources = m.streaming ? [] : sourcesOf(m.content);
  return (
    <div className="sr-msg-ai">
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
        </div>
      )}
    </div>
  );
}

function ProviderMenu({
  overview,
  selected,
  onPick,
  onSettings,
  onDismiss,
}: {
  overview: Overview;
  selected: string | null;
  onPick: (id: string) => void;
  onSettings: () => void;
  onDismiss: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (!ref.current?.contains(t) && !t.closest(".composer-menu-anchor")) dismiss.current();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && dismiss.current();
    window.addEventListener("pointerdown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("keydown", key);
    };
  }, []);
  const ready = overview.providers.filter((p) => p.state === "ready");
  return (
    <div className="menu composer-menu" role="menu" ref={ref}>
      {ready.map((p) => (
        <button key={p.id} className="menu-item" role="menuitemradio" aria-checked={p.id === selected} onClick={() => onPick(p.id)}>
          <span>{providerLabel(p)}</span>
          {p.id === selected && <Check />}
        </button>
      ))}
      {ready.length > 0 && <div className="menu-sep" />}
      <button className="menu-item" role="menuitem" onClick={onSettings}>
        <span>Set up models…</span>
        <Settings />
      </button>
    </div>
  );
}
