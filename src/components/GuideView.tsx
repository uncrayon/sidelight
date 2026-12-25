import { useEffect, useRef, useState } from "react";
import { BookOpenText, Check, Copy, LoaderCircle, RefreshCw, Square } from "lucide-react";
import { ai, errorText, pickerLabel, type Provider } from "../lib/ai";
import { newId, type DocStore } from "../lib/docs";
import { nounOf, type LoadedPaper } from "../lib/document";
import { writeGuide } from "../lib/guide";
import type { PaperDoc } from "../lib/paperData";
import { Answer } from "./Answer";

export interface GuideWriting {
  running: boolean;
  text: string;
  status: string | null;
  error: string | null;
  start: () => void;
  stop: () => void;
}

/** Writing a paper's study guide. Kept by the reader, so it goes on while the sidebar shows something else. */
export function useGuide(store: DocStore<PaperDoc>, paper: LoadedPaper, provider: Provider | null): GuideWriting {
  const [state, setState] = useState({ running: false, text: "", status: null as string | null, error: null as string | null });
  const running = useRef<string | null>(null);
  useEffect(
    () => () => {
      if (running.current) ai.cancel(running.current).catch(() => {});
    },
    [],
  );
  return {
    ...state,
    async start() {
      if (!provider || running.current) return;
      const id = newId();
      running.current = id;
      setState({ running: true, text: "", status: `Reading the ${nounOf(paper)}…`, error: null });
      try {
        const guide = await writeGuide({
          id,
          provider,
          paper,
          onProgress: (p) => running.current === id && setState((s) => ({ ...s, text: p.text ?? s.text, status: p.status ?? null })),
        });
        store.update((d) => ({ ...d, guide }));
        setState({ running: false, text: "", status: null, error: null });
      } catch (e) {
        const message = errorText(e);
        setState({ running: false, text: "", status: null, error: message === "Stopped." ? null : message });
      } finally {
        running.current = null;
      }
    },
    stop() {
      if (running.current) ai.cancel(running.current).catch(() => {});
    },
  };
}

interface Props {
  paper: LoadedPaper;
  doc: PaperDoc;
  writing: GuideWriting;
  provider: Provider | null;
  onJump: (index: number) => void;
  onOpenSettings: () => void;
}

/** The study guide in the sidebar: what to know first, the key ideas, and an order to read in. */
export function GuideView({ paper, doc, writing, provider, onJump, onOpenSettings }: Props) {
  const [copied, setCopied] = useState(false);
  const noun = nounOf(paper);
  const { guide } = doc;
  const error = writing.error && (
    <div className="chat-error" role="alert">
      {writing.error}
    </div>
  );

  if (writing.running) {
    return (
      <div className="sr-sidebar-scroll guide">
        <div className="side-head">
          <span className="sr-thinking">
            <LoaderCircle className="sr-icon spin" />
            {writing.status ?? "Writing…"}
          </span>
          <button className="sr-btn sr-btn-flat sr-btn-small" onClick={writing.stop}>
            <Square />
            Stop
          </button>
        </div>
        {writing.text && <Answer text={writing.text} onJump={onJump} />}
      </div>
    );
  }

  if (!guide) {
    return (
      <div className="sr-sidebar-scroll">
        <div className="sidebar-empty guide-empty">
          <BookOpenText />
          <strong>Study guide</strong>
          <span>What to know before you read this {noun}, its key ideas with their pages, and an order to read it in.</span>
          {provider ? (
            <>
              <button className="sr-btn sr-btn-suggested" onClick={writing.start}>
                Write a study guide
              </button>
              <span className="sr-caption">With {pickerLabel(provider)}</span>
            </>
          ) : (
            <button className="sr-btn sr-btn-suggested" onClick={onOpenSettings}>
              Set up models…
            </button>
          )}
          {error}
        </div>
      </div>
    );
  }

  return (
    <div className="sr-sidebar-scroll guide">
      <div className="side-head">
        <span className="sr-caption sr-dim guide-by" title={`Written by ${guide.model}`}>
          {guide.model} · {new Date(guide.createdAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}
        </span>
        <button
          className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small"
          aria-label="Copy the study guide"
          title={copied ? "Copied" : "Copy"}
          onClick={() =>
            navigator.clipboard.writeText(guide.text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? <Check /> : <Copy />}
        </button>
        <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Write it again" title={provider ? `Write it again with ${pickerLabel(provider)}` : "Set up a model first"} disabled={!provider} onClick={writing.start}>
          <RefreshCw />
        </button>
      </div>
      {error}
      <Answer text={guide.text} onJump={onJump} />
    </div>
  );
}
