import type { ChatEvent } from "./ai";
import type { StoredMsg } from "./paperData";

/** A message on screen: a saved one, or an answer still being written. */
export interface Msg extends StoredMsg {
  status?: string;
  streaming?: boolean;
}

/** Applies one streamed event to the answer being written. */
export function reduce(m: Msg, e: ChatEvent): Msg {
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
