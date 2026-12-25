// Development only, in a plain browser (no Tauri): a stand-in backend so the chat and settings
// screens can be looked at. Enabled with ?mockai in the address.
import type { ChatEvent, Overview, ShelfPaper } from "../lib/ai";
import type { Cited, Got } from "../lib/cited";
import { library } from "../lib/library";

const overview: Overview = {
  defaultProvider: "codex",
  web: true,
  library: true,
  providers: [
    { id: "claude", name: "Claude", kind: "claude", baseUrl: null, keyUrl: null, needsKey: false, custom: false, maxPaperChars: 600000, state: "signedOut", version: "2.1.348", model: null, effort: null, keyHint: null, pictures: true },
    { id: "codex", name: "Codex", kind: "codex", baseUrl: null, keyUrl: null, needsKey: false, custom: false, maxPaperChars: 600000, state: "ready", version: "0.177.4", model: null, effort: null, keyHint: null, pictures: true },
    { id: "aistudio", name: "Google AI Studio", kind: "api", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyUrl: "https://aistudio.google.com/apikey", needsKey: true, custom: false, maxPaperChars: 600000, state: "noKey", version: null, model: null, effort: null, keyHint: null, pictures: null },
    { id: "openrouter", name: "OpenRouter", kind: "api", baseUrl: "https://openrouter.ai/api/v1", keyUrl: "https://openrouter.ai/settings/keys", needsKey: true, custom: false, maxPaperChars: 200000, state: "ready", version: null, model: "deepseek/deepseek-r1", effort: null, keyHint: "…f3a9", pictures: false },
    { id: "deepseek", name: "DeepSeek", kind: "api", baseUrl: "https://api.deepseek.com", keyUrl: "https://platform.deepseek.com/api_keys", needsKey: true, custom: false, maxPaperChars: 200000, state: "noKey", version: null, model: null, effort: null, keyHint: null, pictures: null },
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
  { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", description: "Latest frontier model", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium", isDefault: true, pictures: true },
  { id: "gpt-6-luna", label: "GPT-6-Luna", description: "Faster and lighter", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: false, pictures: true },
];

export function mockCall(cmd: string, args?: Record<string, unknown>): unknown {
  if (cmd === "ai_overview") return structuredClone(overview);
  if (cmd === "ai_choices" && args?.provider === "codex") return CODEX_MODELS;
  if (cmd === "ai_choices") return ["deepseek/deepseek-r1", "google/gemini-2.5-flash", "meta-llama/llama-4-maverick:free"].map((id) => ({ id, label: id, description: "", efforts: [], defaultEffort: null, isDefault: false, pictures: !id.startsWith("deepseek") }));
  if (cmd === "ai_models") return ["deepseek/deepseek-r1", "google/gemini-2.5-flash", "meta-llama/llama-4-maverick:free"];
  return null;
}

const GUIDE = `## In short
The paper asks how many limit cycles one famous quadratic system has, and proves with a computer that the answer is **exactly four** [p. 2].

## Before you read
- **Limit cycle**: a closed loop that nearby paths of a system wind towards or away from.
- **Quadratic system**: two rates of change, $\\dot x$ and $\\dot y$, each a polynomial of degree two.
- **Interval arithmetic**: computing with ranges instead of rounded numbers, so a result is a proof [knowledge].

## Key ideas
- At least four cycles were known since 1980; whether there are more was open [p. 2].
- The plane is cut into regions, each shown to hold one cycle or none [pp. 4-5].
- Near the origin the cycles are too small for a direct computation, so a change of variables blows them up [p. 3].

## Reading order
1. The introduction, for the question [p. 1].
2. The main theorem and its figure [p. 2].
3. Section 3, slowly: the change of variables is the heart of it [p. 3].
4. Skim the tables of intervals the first time [pp. 5-6].

## Check yourself
- Why isn't a numerical picture of four cycles a proof? [p. 2]
- What does the change of variables make possible? [p. 3]`;

const CARDS = `[
  {"front": "How many limit cycles does the Songling system have?", "back": "Exactly four, as Galias and Tucker prove with interval arithmetic.", "page": 2},
  {"front": "What does the Songling system disprove?", "back": "The conjecture that a quadratic system has at most three limit cycles.", "page": 2},
  {"front": "Which equation governs $\\dot x$ in the Songling system?", "back": "$\\dot x = \\lambda x - y - 10x^2 + (5+\\delta)xy + y^2$", "page": 3}
]`;

const stopped = new Set<string>();
export function mockCancel(id: string) {
  stopped.add(id);
}

const LATEX = "Here it is:\n\n```latex\n\\mathcal{Z}_{\\kappa}(t) = \\int_{0}^{\\infty} \\frac{e^{-\\lambda s}\\sin(\\omega s)}{1+s^{2}}\\,ds\n```\n\nRendered:\n\n$$\\mathcal{Z}_{\\kappa}(t) = \\int_{0}^{\\infty} \\frac{e^{-\\lambda s}\\sin(\\omega s)}{1+s^{2}}\\,ds$$";

export async function mockAsk(onEvent: (e: ChatEvent) => void, mode: "chat" | "cards" | "guide" = "chat", id = "", request?: unknown) {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // For checks from the browser's console: what the last question sent.
  (window as unknown as { lastAsk: unknown }).lastAsk = request;
  const { messages, library: shelf } = (request ?? {}) as { messages?: { content: string }[]; library?: { papers: ShelfPaper[]; focus?: string } | null };
  const last = messages?.at(-1)?.content ?? "";
  if (/latex code block/i.test(last)) {
    onEvent({ type: "delta", text: LATEX });
    onEvent({ type: "done" });
    return;
  }
  if (mode === "cards") {
    await wait(900);
    if (stopped.has(id)) return;
    onEvent({ type: "delta", text: CARDS });
    onEvent({ type: "done" });
    return;
  }
  // With the library on it cites one of its papers; asked to read a cited paper, it does.
  const other = shelf?.papers.find((p) => p.id === shelf.focus) ?? shelf?.papers[0];
  const lib = (page: number) => (other ? ` [lib: ${other.title.split(" ").slice(0, 2).join(" ")}, p. ${page}](#lib-${other.id.slice(0, 8)}-${page})` : "");
  const abstract = /here is only its abstract/.test(last);
  const text =
    mode === "guide"
      ? GUIDE
      : shelf?.focus
        ? `With the full text, the bound is sharper${lib(1)}: the two results agree on four cycles${lib(2)} [p. 2].`
        : abstract
          ? "Its abstract says only that the system has **at least four** limit cycles [lit: Shi 1980](https://doi.org/10.1360/ya1980-23-2-153). How it handles the smallest cycles would need the full paper."
          : `${other ? `Your other papers treat the same question${lib(1)}, with a different method${lib(2)}.\n\n` : ""}${ANSWER}\n\n[read: Shi 1980 | A concrete example of the existence of four limit cycles for plane quadratic systems](#)\n[read: Quill 1999 | On the zorblax constant and its many uses](#)`;
  onEvent({ type: "status", text: shelf ? "Searching your library: limit cycles" : "Searching the web: Songling limit cycles" });
  await wait(700);
  if (stopped.has(id)) return;
  for (let i = 0; i < text.length; i += 24) {
    onEvent({ type: "delta", text: text.slice(i, i + 24) });
    await wait(mode === "guide" ? 15 : 30);
  }
  onEvent({ type: "done" });
}

// Dictation, pretended: ?mockai&speech=ready starts with the model here, &mic=denied fails to
// listen, &mic=silent hears nothing. The download takes a few seconds.
const speechFlags = () => new URLSearchParams(location.search);
const SPEECH_SIZE = 485_425_504;
const speech = { installed: speechFlags().get("speech") === "ready", downloading: null as number | null, cancel: false, listening: false, partial: 0 };
let meter: ReturnType<typeof setInterval> | null = null;

export const mockDictation = {
  status: () => ({ installed: speech.installed, downloading: speech.downloading, partial: speech.partial, size: SPEECH_SIZE, problem: null, listening: speech.listening }),
  install(onProgress: (bytes: number) => void): Promise<void> {
    speech.cancel = false;
    speech.downloading = speech.partial;
    return new Promise((resolve, reject) => {
      const t = setInterval(() => {
        if (speech.cancel) {
          clearInterval(t);
          speech.partial = speech.downloading ?? 0;
          speech.downloading = null;
          return reject("cancelled");
        }
        speech.downloading = Math.min(SPEECH_SIZE, (speech.downloading ?? 0) + 24_000_000);
        onProgress(speech.downloading);
        if (speech.downloading >= SPEECH_SIZE) {
          clearInterval(t);
          speech.downloading = null;
          speech.partial = 0;
          speech.installed = true;
          resolve();
        }
      }, 200);
    });
  },
  cancelInstall: async () => {
    speech.cancel = true;
  },
  remove: async () => {
    speech.installed = false;
    speech.partial = 0;
  },
  async start(onHeard: (h: { kind: "level"; value: number } | { kind: "ended"; error: string | null }) => void) {
    if (speechFlags().get("mic") === "denied")
      throw "Sidelight isn't allowed to use the microphone. Turn it on in System Settings › Privacy & Security › Microphone, then try again.";
    speech.listening = true;
    let i = 0;
    const silent = speechFlags().get("mic") === "silent";
    meter = setInterval(() => {
      i++;
      onHeard({ kind: "level", value: silent ? 0 : Math.max(0, 0.45 + 0.35 * Math.sin(i / 3) * Math.sin(i / 11) + 0.1 * Math.random()) });
    }, 60);
  },
  async stop(): Promise<string> {
    if (meter) clearInterval(meter);
    speech.listening = false;
    if (speechFlags().get("mic") === "silent") throw "Nothing was heard. Check that the right microphone is on and not muted.";
    await new Promise((r) => setTimeout(r, 1200));
    return "What does the logarithm in the first integral change about the proof?";
  },
  async cancel() {
    if (meter) clearInterval(meter);
    speech.listening = false;
  },
};

// Text recognition: ?mockai&ocr=installed starts with the models here. Pages are "read" as
// made-up lines of text laid out like a page.
const OCR_SIZE = 12_868_541;
const ocrState = { installed: new URLSearchParams(location.search).get("ocr") === "installed", downloading: null as number | null, partial: 0, cancel: false };
const WORDS =
  "The method we describe runs entirely on the reader's own computer. It finds the lines of text first, then reads each line, and keeps the position of every word so that search and selection work as they do in a document that was typeset digitally.".split(
    " ",
  );

function fakeLines(page: number) {
  const lines = [];
  for (let k = 0; k < 22; k++) {
    const y = 0.1 + k * 0.036;
    const words = Array.from({ length: 11 }, (_, i) => WORDS[(page * 7 + k * 11 + i) % WORDS.length]);
    const total = words.reduce((n, w) => n + w.length + 1, -1);
    let x = 0.12;
    const boxes: number[] = [];
    for (const w of words) {
      const width = (w.length / total) * 0.76;
      boxes.push(+x.toFixed(4), +y.toFixed(4), +width.toFixed(4), 0.018);
      x += width + 0.76 / total;
    }
    lines.push({ t: words.join(" "), c: 0.97, b: [0.12, y, 0.76, 0.018] as [number, number, number, number], w: boxes });
  }
  return lines;
}

export const mockOcr = {
  status: () => ({ installed: ocrState.installed, downloading: ocrState.downloading, partial: ocrState.partial, size: OCR_SIZE }),
  install(onProgress: (bytes: number) => void): Promise<void> {
    ocrState.cancel = false;
    ocrState.downloading = ocrState.partial;
    return new Promise((resolve, reject) => {
      const t = setInterval(() => {
        if (ocrState.cancel) {
          clearInterval(t);
          ocrState.partial = ocrState.downloading ?? 0;
          ocrState.downloading = null;
          return reject("cancelled");
        }
        ocrState.downloading = Math.min(OCR_SIZE, (ocrState.downloading ?? 0) + 1_200_000);
        onProgress(ocrState.downloading);
        if (ocrState.downloading >= OCR_SIZE) {
          clearInterval(t);
          ocrState.downloading = null;
          ocrState.partial = 0;
          ocrState.installed = true;
          resolve();
        }
      }, 150);
    });
  },
  cancelInstall: async () => {
    ocrState.cancel = true;
  },
  remove: async () => {
    ocrState.installed = false;
    ocrState.partial = 0;
  },
  page: (page: number) => new Promise<ReturnType<typeof fakeLines>>((resolve) => setTimeout(() => resolve(fakeLines(page)), 900)),
  saved: async () => [] as { page: number; lines: ReturnType<typeof fakeLines> }[],
};

/** Cited papers: one has only its abstract, one can't be found, any other "arrives" as a paper already here. */
export async function mockCited(c: Cited): Promise<Got> {
  await new Promise((r) => setTimeout(r, 900));
  if (/zorblax/.test(c.title)) return { status: "notFound", message: "Couldn't find a free PDF of this paper. Its publisher's page may let you download it.", page: "https://doi.org/10.1000/zorblax" };
  const entry = new URLSearchParams(location.search).has("free") && library.get().value.papers.at(-1);
  if (entry) return { status: "ready", entry };
  return {
    status: "abstract",
    title: c.title,
    byline: "Songling Shi (1980)",
    text: "This paper gives a plane quadratic system with at least four limit cycles, one more than was thought possible.",
    page: c.link || "https://doi.org/10.1360/ya1980-23-2-153",
  };
}
