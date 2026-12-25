import { Channel, invoke } from "@tauri-apps/api/core";
import { inTauri } from "./platform";

export type ProviderKind = "claude" | "codex" | "api";
export type ProviderState = "ready" | "signedOut" | "missing" | "noKey";

export interface Provider {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string | null;
  keyUrl: string | null;
  needsKey: boolean;
  custom: boolean;
  maxPaperChars: number;
  state: ProviderState;
  version: string | null;
  model: string | null;
  /** How hard Claude or Codex thinks; null for the model's default. */
  effort: string | null;
  keyHint: string | null;
  /** Whether the chosen model can see pictures; null when that isn't known yet. */
  pictures: boolean | null;
}

/** A model to pick in the chat, with the effort levels it takes (none for APIs). */
export interface ModelChoice {
  id: string;
  label: string;
  description: string;
  efforts: string[];
  defaultEffort: string | null;
  isDefault: boolean;
  /** Whether it can see pictures; null when its provider doesn't say. */
  pictures: boolean | null;
}

export interface Overview {
  providers: Provider[];
  defaultProvider: string | null;
  web: boolean;
  /** Whether answers from Claude and Codex may look in the rest of the library. */
  library: boolean;
}

/** One of the library's papers, as the search and the models get it. */
export interface ShelfPaper {
  id: string;
  title: string;
  source: string;
  preprint: boolean;
}

export type ChatEvent =
  | { type: "status"; text: string }
  | { type: "delta"; text: string }
  | { type: "replace"; text: string }
  | { type: "done" }
  | { type: "error"; message: string; kind: "signIn" | "key" | "pictures" | "other" };

export interface PaperContext {
  title: string;
  text: string;
  pages: number;
  partial: boolean;
  /** A book is talked about as one. */
  kind?: "paper" | "book";
  /** A long document whose whole text the app keeps for the model to search: its id. */
  book?: string | null;
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
  /** Pictures as data URLs; "" for one sent earlier and no longer sent. */
  images?: string[];
}

/** The provider used when none is chosen: the default if it's ready, else the first ready one. */
export function pickProvider(o: Overview | null, preferred?: string | null): Provider | null {
  if (!o) return null;
  const ready = o.providers.filter((p) => p.state === "ready");
  return (
    ready.find((p) => p.id === preferred) ?? ready.find((p) => p.id === o.defaultProvider) ?? ready[0] ?? null
  );
}

/** Claude and Codex, through their apps: they look things up themselves, on the person's plan. */
export const usesTools = (p: Provider | null) => p?.kind === "claude" || p?.kind === "codex";

/** The composer's short label: "Codex", "Claude · opus · high", "OpenRouter · deepseek/deepseek-r1" */
export function pickerLabel(p: Provider): string {
  const name = p.kind === "claude" ? "Claude" : p.kind === "codex" ? "Codex" : p.name;
  return [name, p.model ?? (p.kind === "api" ? "choose a model" : null), p.effort].filter(Boolean).join(" · ");
}

/** "Claude · your plan", "OpenRouter · deepseek/deepseek-r1" */
export function providerLabel(p: Provider): string {
  if (p.kind === "claude") return `Claude${p.model ? ` ${p.model}` : ""} · your plan`;
  if (p.kind === "codex") return `Codex${p.model ? ` ${p.model}` : ""} · your plan`;
  return p.model ? `${p.name} · ${p.model}` : p.name;
}

/** A model known not to see pictures: it gets only the text of an area or page. */
export const textOnly = (p: Provider | null) => p?.pictures === false;

/** The model's own name for notes about it: "deepseek-chat", "Claude". */
export const modelName = (p: Provider) => p.model ?? (p.kind === "claude" ? "Claude" : p.kind === "codex" ? "Codex" : p.name);

/** Development only: ?mockai in a plain browser answers from src/dev/mockAi.ts. */
const mocked = () => !inTauri() && new URLSearchParams(location.search).has("mockai");

const call = <T>(cmd: string, args?: Record<string, unknown>) => {
  if (import.meta.env.DEV && mocked()) return import("../dev/mockAi").then((m) => m.mockCall(cmd, args) as T);
  if (!inTauri()) return Promise.reject(new Error("Models are available in the desktop app."));
  return invoke<T>(cmd, args);
};

const choiceCache = new Map<string, Promise<ModelChoice[]>>();

export const ai = {
  overview: () => call<Overview>("ai_overview"),
  setDefault: (provider: string | null) => call<void>("ai_set_default", { provider }),
  setModel: (provider: string, model: string | null) => call<void>("ai_set_model", { provider, model }),
  setWeb: (web: boolean) => call<void>("ai_set_web", { web }),
  setLibrary: (library: boolean) => call<void>("ai_set_library", { library }),
  setKey: (provider: string, key: string) => call<string>("ai_set_key", { provider, key }),
  removeKey: (provider: string) => call<void>("ai_remove_key", { provider }),
  addCustom: (name: string, baseUrl: string, key: string | null) => call<string>("ai_add_custom", { name, baseUrl, key }),
  removeCustom: (provider: string) => call<void>("ai_remove_custom", { provider }),
  models: (provider: string) => call<string[]>("ai_models", { provider }),
  setEffort: (provider: string, effort: string | null) => call<void>("ai_set_effort", { provider, effort }),
  /** The chat picker's models. Listing Codex's starts its app, so each provider is asked once. */
  choices: (provider: string) => {
    let got = choiceCache.get(provider);
    if (!got) {
      got = call<ModelChoice[]>("ai_choices", { provider }).then((c) => c ?? []);
      got.catch(() => choiceCache.delete(provider));
      choiceCache.set(provider, got);
    }
    return got;
  },
  /** Closes the chat's open Claude or Codex process, when the reader leaves that chat. */
  endChat: (chat: string) => call<void>("ai_end_chat", { chat }),
  cancel: (id: string) => {
    if (import.meta.env.DEV && mocked()) return import("../dev/mockAi").then((m) => m.mockCancel(id));
    return call<void>("ai_cancel", { id });
  },

  /** Streams the answer through onEvent; resolves when it ends or is stopped. */
  ask(
    request: {
      id: string;
      provider: string;
      web: boolean;
      paper: PaperContext;
      messages: ChatTurn[];
      mode?: "chat" | "cards" | "guide";
      /** The chat this belongs to: Claude and Codex keep it open between questions. */
      chat?: string;
      /** The library's other papers the answer may use; `focus` is one to read closely. */
      library?: { papers: ShelfPaper[]; focus?: string } | null;
    },
    onEvent: (e: ChatEvent) => void,
  ): Promise<void> {
    if (import.meta.env.DEV && mocked()) return import("../dev/mockAi").then((m) => m.mockAsk(onEvent, request.mode ?? "chat", request.id, request));
    if (!inTauri()) {
      onEvent({ type: "error", message: "Models are available in the desktop app.", kind: "other" });
      return Promise.resolve();
    }
    const channel = new Channel<ChatEvent>();
    channel.onmessage = onEvent;
    return invoke<void>("ai_ask", { request, onEvent: channel });
  },
};

export const errorText = (e: unknown) => (typeof e === "string" ? e : (e as Error)?.message ?? "Something went wrong.");
