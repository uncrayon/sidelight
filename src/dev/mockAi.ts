// Development only, in a plain browser (no Tauri): a stand-in backend so the chat and settings
// screens can be looked at. Enabled with ?mockai in the address.
import type { ChatEvent, Overview } from "../lib/ai";

const overview: Overview = {
  defaultProvider: "codex",
  web: true,
  providers: [
    { id: "claude", name: "Claude", kind: "claude", baseUrl: null, keyUrl: null, needsKey: false, custom: false, maxPaperChars: 600000, state: "signedOut", version: "2.1.348", model: null, effort: null, keyHint: null },
    { id: "codex", name: "Codex", kind: "codex", baseUrl: null, keyUrl: null, needsKey: false, custom: false, maxPaperChars: 600000, state: "ready", version: "0.177.4", model: null, effort: null, keyHint: null },
    { id: "aistudio", name: "Google AI Studio", kind: "api", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyUrl: "https://aistudio.google.com/apikey", needsKey: true, custom: false, maxPaperChars: 600000, state: "noKey", version: null, model: null, effort: null, keyHint: null },
    { id: "openrouter", name: "OpenRouter", kind: "api", baseUrl: "https://openrouter.ai/api/v1", keyUrl: "https://openrouter.ai/settings/keys", needsKey: true, custom: false, maxPaperChars: 200000, state: "ready", version: null, model: "deepseek/deepseek-r1", effort: null, keyHint: "…f3a9" },
    { id: "deepseek", name: "DeepSeek", kind: "api", baseUrl: "https://api.deepseek.com", keyUrl: "https://platform.deepseek.com/api_keys", needsKey: true, custom: false, maxPaperChars: 200000, state: "noKey", version: null, model: null, effort: null, keyHint: null },
  ],
};

const ANSWER = `The paper proves that the Songling system has **exactly four** limit cycles [p. 2].

1. Shi Songling (1980) showed there are *at least* four [p. 2], a counterexample to the conjecture that quadratic systems have at most three [knowledge].
2. Galias and Tucker close the gap with interval arithmetic [pp. 4–5], bounding the cycles of
$$\\dot x = \\lambda x - y - 10x^2 + (5+\\delta)xy + y^2,\\qquad \\dot y = x + x^2 + (-25 + 8\\varepsilon - 9\\delta)xy$$
for small $\\varepsilon$ [p. 3].

Later work cites it as settling the case [web: Wikipedia](https://en.wikipedia.org/wiki/Hilbert%27s_sixteenth_problem) and builds on it [lit: Galias 2023](https://doi.org/10.1016/j.amc.2021.126691).

Math the way models write it: the operator
\\[
M_b = \\frac{|0\\rangle\\langle 0| + (-1)^b |0\\rangle\\langle 1|}{\\sqrt{2}},
\\]
so \\(M_0^\\dagger M_0 + M_1^\\dagger M_1 = I\\) [p. 5].

| Outcome | Resulting state |
|---|---|
| $b=0\\ (+)$ | $\\displaystyle\\sum_x\\alpha_x|x\\rangle$ |
| $b=1\\ (-)$ | $\\displaystyle\\sum_x(-1)^{f(x)}\\alpha_x|x\\rangle$ |`;

const CODEX_MODELS = [
  { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", description: "Latest frontier model", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium", isDefault: true },
  { id: "gpt-6-luna", label: "GPT-6-Luna", description: "Faster and lighter", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: false },
];

export function mockCall(cmd: string, args?: Record<string, unknown>): unknown {
  if (cmd === "ai_overview") return structuredClone(overview);
  if (cmd === "ai_choices" && args?.provider === "codex") return CODEX_MODELS;
  if (cmd === "ai_choices") return ["deepseek/deepseek-r1", "google/gemini-2.5-flash", "meta-llama/llama-4-maverick:free"].map((id) => ({ id, label: id, description: "", efforts: [], defaultEffort: null, isDefault: false }));
  if (cmd === "ai_models") return ["deepseek/deepseek-r1", "google/gemini-2.5-flash", "meta-llama/llama-4-maverick:free"];
  return null;
}

const CARDS = `[
  {"front": "How many limit cycles does the Songling system have?", "back": "Exactly four, as Galias and Tucker prove with interval arithmetic.", "page": 2},
  {"front": "What does the Songling system disprove?", "back": "The conjecture that a quadratic system has at most three limit cycles.", "page": 2},
  {"front": "Which equation governs $\\dot x$ in the Songling system?", "back": "$\\dot x = \\lambda x - y - 10x^2 + (5+\\delta)xy + y^2$", "page": 3}
]`;

const stopped = new Set<string>();
export function mockCancel(id: string) {
  stopped.add(id);
}

export async function mockAsk(onEvent: (e: ChatEvent) => void, mode: "chat" | "cards" = "chat", id = "") {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  if (mode === "cards") {
    await wait(900);
    if (stopped.has(id)) return;
    onEvent({ type: "delta", text: CARDS });
    onEvent({ type: "done" });
    return;
  }
  onEvent({ type: "status", text: "Searching the web: Songling limit cycles" });
  await wait(700);
  for (let i = 0; i < ANSWER.length; i += 24) {
    onEvent({ type: "delta", text: ANSWER.slice(i, i + 24) });
    await wait(30);
  }
  onEvent({ type: "done" });
}
