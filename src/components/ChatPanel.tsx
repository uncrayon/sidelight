import { ArrowUp, ChevronDown, FileText, MessageSquare, Plus } from "lucide-react";

/** The chat beside the paper. Models are wired in the next build, so for now it says so plainly. */
export function ChatPanel() {
  return (
    <aside className="sr-chat" aria-label="Chat">
      <div className="chat-head">
        <span>Ask about this paper</span>
        <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="New chat" title="New chat" disabled>
          <Plus />
        </button>
      </div>
      <div className="chat-body">
        <div className="chat-empty">
          <MessageSquare style={{ alignSelf: "center", width: 32, height: 32, strokeWidth: 1.5 }} />
          <strong>No model connected yet</strong>
          <span>
            The next build connects Claude and Codex through your subscriptions, or any provider with an API key.
          </span>
        </div>
      </div>
      <div className="chat-foot">
        <div className="sr-composer">
          <textarea rows={2} aria-label="Ask about the paper" placeholder="Ask about this paper" disabled />
          <div className="sr-composer-bar">
            <button className="sr-btn sr-btn-flat" disabled>
              <FileText />
              Paper first
              <ChevronDown />
            </button>
            <span style={{ flex: 1 }} />
            <button className="sr-btn sr-btn-suggested sr-btn-circular" aria-label="Send" disabled>
              <ArrowUp />
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
