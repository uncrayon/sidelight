import { useEffect, useState } from "react";
import { AlertTriangle, Check, ChevronLeft, Copy, Download, KeyRound, LoaderCircle, Mic, Plus, RefreshCw, Ruler, ScanText, Server, Terminal, Trash2 } from "lucide-react";
import { ai, errorText, type Overview, type Provider } from "../lib/ai";
import type { Platform } from "../lib/platform";
import { openExternal } from "./Answer";
import { WindowControls } from "./WindowControls";
import { appVersion, canUpdate, findUpdate, type Update } from "../lib/updates";
import { cancelSpeechDownload, dictation, downloadSpeech, MB, refreshSpeech, removeSpeech, useSpeech } from "../lib/dictation";
import { DICTATE_KEYS } from "./Dictation";
import { MAX_RULER_LINES, MIN_RULER_STRENGTH, RULER_COLORS, rulerStyle, setRuler, useRuler } from "../lib/ruler";
import { RULER_KEYS } from "./ReadingRuler";
import { cancelOcrDownload, downloadOcr, MB as ocrMB, ocr, refreshOcr, removeOcr, useOcrModel } from "../lib/ocr";

interface Props {
  platform: Platform;
  overview: Overview | null;
  /** Re-reads every provider's state; resolves when done. */
  onChanged: () => Promise<void>;
  onBack: () => void;
  onUpdate: (update: Update) => void;
}

const CLI = {
  claude: {
    app: "Claude Code",
    plan: "your Claude plan",
    signIn: "claude auth login",
    install: "https://claude.com/product/claude-code",
  },
  codex: {
    app: "Codex CLI",
    plan: "your ChatGPT plan",
    signIn: "codex login",
    install: "https://developers.openai.com/codex/cli",
  },
} as const;

const API_NOTES: Record<string, string> = {
  aistudio: "On the free tier, Google may use what you send to improve its products.",
  openrouter: "One key for many models, some of them free.",
  deepseek: "DeepSeek models through their own API.",
};

export function SettingsView({ platform, overview, onChanged, onBack, onUpdate }: Props) {
  const [checking, setChecking] = useState(false);
  const recheck = async () => {
    setChecking(true);
    await onChanged();
    setChecking(false);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target as HTMLElement).closest("input, select, textarea")) onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onBack]);

  const subs = overview?.providers.filter((p) => p.kind !== "api") ?? [];
  const apis = overview?.providers.filter((p) => p.kind === "api") ?? [];
  const ready = overview?.providers.filter((p) => p.state === "ready") ?? [];

  return (
    <>
      <header className="sr-headerbar" data-tauri-drag-region>
        <div className="sr-headerbar-start" data-tauri-drag-region>
          <button className="sr-btn sr-btn-flat" onClick={onBack} title="Back to the paper (Esc)">
            <ChevronLeft />
            Back
          </button>
        </div>
        <div className="sr-headerbar-title" data-tauri-drag-region>
          <span className="sr-title">Settings</span>
        </div>
        <div className="sr-headerbar-end" data-tauri-drag-region>
          <WindowControls platform={platform} />
        </div>
      </header>
      <div className="app-body settings">
        <main className="settings-page">
          <h1>Models</h1>
          <p className="sr-dim">
            Choose how Sidelight reaches a model. Subscriptions run through the provider's own app on this computer, at no
            extra cost. API keys are billed by the provider, and some have free tiers.
          </p>

          {!overview ? (
            <p className="settings-loading">
              <LoaderCircle className="spin" /> Checking Claude and Codex on this computer…
            </p>
          ) : (
            <>
              <div className="settings-group-head">
                <span className="sr-group-label">Subscriptions</span>
                <button className="sr-btn sr-btn-flat sr-btn-small" onClick={recheck} disabled={checking}>
                  <RefreshCw className={checking ? "spin" : undefined} />
                  Check again
                </button>
              </div>
              <ul className="sr-list">
                {subs.map((p) => (
                  <CliRow key={p.id} p={p} onChanged={onChanged} />
                ))}
              </ul>
              <p className="sr-caption sr-dim settings-note">
                For your own use on this computer. Each question runs <code>claude -p</code> or <code>codex exec</code> in an
                empty folder, with no access to your files and no tools but web search and Sidelight's own search of your
                papers' text.
              </p>

              <span className="sr-group-label">API keys</span>
              <ul className="sr-list">
                {apis.map((p) => (
                  <ApiRow key={p.id} p={p} onChanged={onChanged} />
                ))}
                <AddProvider onChanged={onChanged} />
              </ul>

              <span className="sr-group-label">Answers</span>
              <ul className="sr-list">
                <li className="sr-row">
                  <span className="sr-row-text">
                    <label htmlFor="default-model">Default model</label>
                    <span className="sr-row-subtitle">Used for new chats</span>
                  </span>
                  <select
                    id="default-model"
                    className="sr-btn settings-select"
                    value={overview.defaultProvider ?? ""}
                    onChange={async (e) => {
                      await ai.setDefault(e.target.value || null);
                      await onChanged();
                    }}
                  >
                    <option value="">The first one that's ready</option>
                    {ready.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </li>
                <li className="sr-row">
                  <span className="sr-row-text">
                    <label htmlFor="sw-library">Look in your library when the paper isn't enough</label>
                    <span className="sr-row-subtitle">
                      With Claude and Codex. The search runs on this computer; only the pages it finds go to the model. API models
                      are billed for them, so there you turn it on in each chat.
                    </span>
                  </span>
                  <input
                    id="sw-library"
                    className="sr-switch"
                    type="checkbox"
                    role="switch"
                    checked={overview.library}
                    onChange={async (e) => {
                      await ai.setLibrary(e.target.checked);
                      await onChanged();
                    }}
                  />
                </li>
                <li className="sr-row">
                  <span className="sr-row-text">
                    <label htmlFor="sw-web">Search the web when that isn't enough either</label>
                    <span className="sr-row-subtitle">Claude and Codex only. You can switch both for each chat.</span>
                  </span>
                  <input
                    id="sw-web"
                    className="sr-switch"
                    type="checkbox"
                    role="switch"
                    checked={overview.web}
                    onChange={async (e) => {
                      await ai.setWeb(e.target.checked);
                      await onChanged();
                    }}
                  />
                </li>
              </ul>
            </>
          )}

          <span className="sr-group-label">Reading ruler</span>
          <RulerSettings />

          {dictation.available() && (
            <>
              <span className="sr-group-label">Dictation</span>
              <ul className="sr-list">
                <SpeechRow />
              </ul>
            </>
          )}

          {ocr.available() && (
            <>
              <span className="sr-group-label">Scanned pages</span>
              <ul className="sr-list">
                <RecognizerRow />
              </ul>
            </>
          )}

          <span className="sr-group-label">About</span>
          <ul className="sr-list">
            <AboutRow onUpdate={onUpdate} />
          </ul>
        </main>
      </div>
    </>
  );
}

function Status({ p }: { p: Provider }) {
  if (p.state === "ready")
    return (
      <span className="sr-status sr-status-ok">
        <Check className="sr-icon" />
        {p.kind === "api" ? (p.keyHint ? "Key set" : "Ready") : "Connected"}
      </span>
    );
  if (p.state === "signedOut")
    return (
      <span className="sr-status sr-status-warn">
        <AlertTriangle className="sr-icon" />
        Signed out
      </span>
    );
  return <span className="sr-status sr-status-off">{p.state === "missing" ? "Not installed" : "Not set"}</span>;
}

function CliRow({ p, onChanged }: { p: Provider; onChanged: () => Promise<void> }) {
  const info = CLI[p.kind as "claude" | "codex"];
  const [copied, setCopied] = useState(false);
  return (
    <>
      <li className="sr-row">
        <span className="sr-row-icon">
          <Terminal />
        </span>
        <span className="sr-row-text">
          <span>{p.name}</span>
          <span className="sr-row-subtitle">
            {p.state === "missing" ? `${info.app} isn't installed on this computer` : `${info.app} ${p.version ?? ""} · uses ${info.plan}`}
          </span>
        </span>
        <Status p={p} />
        {p.state === "ready" && <ModelPicker p={p} onChanged={onChanged} />}
        {p.state === "missing" && (
          <button className="sr-btn" onClick={() => openExternal(info.install)}>
            How to install
          </button>
        )}
      </li>
      {p.state === "signedOut" && (
        <li className="settings-detail">
          <span className="sr-caption">
            Run this in a terminal, sign in in the browser it opens, then press <strong>Check again</strong>:
          </span>
          <span className="settings-command">
            <code>{info.signIn}</code>
            <button
              className="sr-btn sr-btn-flat sr-btn-small"
              onClick={() =>
                navigator.clipboard.writeText(info.signIn).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                })
              }
            >
              {copied ? <Check /> : <Copy />}
              {copied ? "Copied" : "Copy"}
            </button>
          </span>
        </li>
      )}
    </>
  );
}

function ApiRow({ p, onChanged }: { p: Provider; onChanged: () => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await f();
      await onChanged();
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const subtitle = p.custom
    ? p.baseUrl
    : p.keyHint
      ? `Key ${p.keyHint}${p.id === "aistudio" ? ` · ${API_NOTES.aistudio}` : ""}`
      : API_NOTES[p.id];

  return (
    <>
      <li className="sr-row">
        <span className="sr-row-icon">{p.custom ? <Server /> : <KeyRound />}</span>
        <span className="sr-row-text">
          <span>{p.name}</span>
          <span className="sr-row-subtitle">{subtitle}</span>
        </span>
        <Status p={p} />
        {p.state === "ready" && <ModelPicker p={p} onChanged={onChanged} />}
        {p.state === "noKey" && !editing && (
          <button className="sr-btn" onClick={() => setEditing(true)}>
            Add key
          </button>
        )}
        {(p.keyHint || p.custom) && (
          <button
            className="sr-btn sr-btn-flat sr-btn-icon"
            title={p.custom ? "Remove this provider" : "Remove the key"}
            aria-label={p.custom ? `Remove ${p.name}` : `Remove the ${p.name} key`}
            disabled={busy}
            onClick={() => run(() => (p.custom ? ai.removeCustom(p.id) : ai.removeKey(p.id)))}
          >
            <Trash2 />
          </button>
        )}
      </li>
      {editing && (
        <li className="settings-detail">
          <label htmlFor={`key-${p.id}`} className="sr-caption" style={{ fontWeight: 700 }}>
            API key
          </label>
          <span className="sr-entry">
            <KeyRound className="sr-icon" />
            <input
              id={`key-${p.id}`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={`Paste your ${p.name} key`}
              value={key}
              autoFocus
              onChange={(e) => setKey(e.target.value)}
              onKeyDown={async (e) => {
                if (e.key === "Enter" && key.trim() && (await run(() => ai.setKey(p.id, key)))) {
                  setKey("");
                  setEditing(false);
                }
                if (e.key === "Escape") setEditing(false);
              }}
            />
          </span>
          <span className="sr-caption sr-dim">
            Saved in your system keychain, never in a file.{" "}
            {p.keyUrl && (
              <a href={p.keyUrl} onClick={(e) => (e.preventDefault(), openExternal(p.keyUrl!))}>
                Get a key
              </a>
            )}
          </span>
          {error && <span className="sr-caption settings-error">{error}</span>}
          <span className="settings-actions">
            <button className="sr-btn" onClick={() => (setEditing(false), setKey(""), setError(null))}>
              Cancel
            </button>
            <button
              className="sr-btn sr-btn-suggested"
              disabled={!key.trim() || busy}
              onClick={async () => {
                if (await run(() => ai.setKey(p.id, key))) {
                  setKey("");
                  setEditing(false);
                }
              }}
            >
              Save key
            </button>
          </span>
        </li>
      )}
      {!editing && error && (
        <li className="settings-detail">
          <span className="sr-caption settings-error">{error}</span>
        </li>
      )}
    </>
  );
}

/** Claude takes an alias, Codex any model name, and APIs list what they offer. */
function ModelPicker({ p, onChanged }: { p: Provider; onChanged: () => Promise<void> }) {
  const [models, setModels] = useState<string[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [text, setText] = useState(p.model ?? "");

  useEffect(() => {
    if (p.kind === "codex") return;
    let live = true;
    ai.models(p.id)
      .then((m) => live && setModels(m))
      .catch((e) => live && setFailed(errorText(e)));
    return () => {
      live = false;
    };
  }, [p.id, p.kind]);

  const save = async (model: string | null) => {
    await ai.setModel(p.id, model);
    await onChanged();
  };

  if (p.kind === "codex" || failed) {
    return (
      <span className="sr-entry settings-model-entry" title={failed ?? "Any model Codex accepts; empty for its default"}>
        <input
          aria-label={`${p.name} model`}
          placeholder={p.kind === "codex" ? "Default model" : "Model name"}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => text !== (p.model ?? "") && save(text || null)}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
      </span>
    );
  }
  if (!models) return <LoaderCircle className="spin settings-model-loading" aria-label="Loading models" />;
  const options = p.model && !models.includes(p.model) ? [p.model, ...models] : models;
  return (
    <select
      className="sr-btn settings-select"
      aria-label={`${p.name} model`}
      value={p.model ?? ""}
      onChange={(e) => save(e.target.value || null)}
    >
      <option value="">{p.kind === "claude" ? "Default model" : "Choose a model"}</option>
      {options.map((m) => (
        <option key={m} value={m}>
          {m}
        </option>
      ))}
    </select>
  );
}

function AddProvider({ onChanged }: { onChanged: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!open) {
    return (
      <li>
        <button className="sr-row settings-add" onClick={() => setOpen(true)}>
          <span className="sr-row-icon">
            <Plus />
          </span>
          <span className="sr-row-text">
            <span>Add another provider</span>
            <span className="sr-row-subtitle">Any OpenAI-compatible endpoint, a local model too</span>
          </span>
        </button>
      </li>
    );
  }
  return (
    <li className="settings-detail settings-add-form">
      <label className="sr-caption" htmlFor="cp-name" style={{ fontWeight: 700 }}>
        Name
      </label>
      <span className="sr-entry">
        <input id="cp-name" placeholder="Ollama on this computer" value={name} autoFocus onChange={(e) => setName(e.target.value)} />
      </span>
      <label className="sr-caption" htmlFor="cp-url" style={{ fontWeight: 700 }}>
        Address
      </label>
      <span className="sr-entry">
        <input id="cp-url" placeholder="http://localhost:11434/v1" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)} />
      </span>
      <label className="sr-caption" htmlFor="cp-key" style={{ fontWeight: 700 }}>
        API key, if it needs one
      </label>
      <span className="sr-entry">
        <input id="cp-key" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
      </span>
      {error && <span className="sr-caption settings-error">{error}</span>}
      <span className="settings-actions">
        <button className="sr-btn" onClick={() => (setOpen(false), setError(null))}>
          Cancel
        </button>
        <button
          className="sr-btn sr-btn-suggested"
          disabled={!name.trim() || !url.trim() || busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await ai.addCustom(name, url, key || null);
              await onChanged();
              setOpen(false);
              setName("");
              setUrl("");
              setKey("");
            } catch (e) {
              setError(errorText(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          Add provider
        </button>
      </span>
    </li>
  );
}

const SAMPLE = [
  "Two bars follow you down the page, with a few",
  "clear lines between them, so your eyes find the",
  "next line without losing their place. On a paper",
  "with two columns, the bars are as wide as the",
  "column you are reading. The words under them can",
  "still be selected, highlighted and followed when",
  "they are links, and the bars stay on the paper.",
];
const SAMPLE_LINE = 20;

/** How the reading ruler looks, tried out on a few lines of text. */
function RulerSettings() {
  const ruler = useRuler();
  const above = Math.floor((SAMPLE.length - ruler.lines) / 2) - 1;
  const clear = Math.round((1 - ruler.strength) * 100);
  const clearest = Math.round((1 - MIN_RULER_STRENGTH) * 100);
  return (
    <ul className="sr-list">
      <li className="sr-row">
        <span className="sr-row-icon">
          <Ruler />
        </span>
        <span className="sr-row-text">
          <label htmlFor="sw-ruler">Show the reading ruler</label>
          <span className="sr-row-subtitle">
            Two bars that keep your place. They follow the mouse over the paper; ↑ and ↓ move them line by line. {RULER_KEYS} turns
            them on and off.
          </span>
        </span>
        <input id="sw-ruler" className="sr-switch" type="checkbox" role="switch" checked={ruler.on} onChange={(e) => setRuler({ on: e.target.checked })} />
      </li>
      <li className="sr-row">
        <span className="sr-row-text">
          <span id="ruler-color">Color</span>
        </span>
        <span className="ruler-colors" role="group" aria-labelledby="ruler-color">
          {RULER_COLORS.map((c) => (
            <button
              key={c}
              className="sr-swatch sr-ruler-swatch"
              data-color={c}
              title={c[0].toUpperCase() + c.slice(1)}
              aria-label={c[0].toUpperCase() + c.slice(1)}
              aria-pressed={ruler.color === c}
              onClick={() => setRuler({ color: c })}
            />
          ))}
          <input
            type="color"
            className="sr-swatch sr-swatch-custom"
            title="Your own color"
            aria-label="Your own color"
            data-on={ruler.color === "custom" || undefined}
            value={ruler.custom}
            onClick={() => setRuler({ color: "custom" })}
            onChange={(e) => setRuler({ color: "custom", custom: e.target.value })}
          />
        </span>
      </li>
      <li className="sr-row">
        <span className="sr-row-text">
          <label htmlFor="ruler-clear">Transparency</label>
          <span className="sr-row-subtitle">How much the text shows through the bars</span>
        </span>
        <input
          id="ruler-clear"
          className="sr-slider"
          type="range"
          min={0}
          max={clearest}
          step={5}
          value={clear}
          aria-valuetext={`${clear}%`}
          style={{ "--fill": clear / clearest } as React.CSSProperties}
          onChange={(e) => setRuler({ strength: (100 - Number(e.target.value)) / 100 })}
        />
        <span className="sr-slider-value sr-num" aria-hidden>
          {clear}%
        </span>
      </li>
      <li className="sr-row">
        <span className="sr-row-text">
          <label htmlFor="ruler-lines">Clear lines</label>
          <span className="sr-row-subtitle">Between the bars</span>
        </span>
        <select id="ruler-lines" className="sr-btn settings-select" value={ruler.lines} onChange={(e) => setRuler({ lines: Number(e.target.value) })}>
          {Array.from({ length: MAX_RULER_LINES }, (_, i) => (
            <option key={i} value={i + 1}>
              {i + 1}
            </option>
          ))}
        </select>
      </li>
      <li className="settings-detail">
        <p
          className="sr-ruler-sample"
          data-color={ruler.color}
          style={{ ...rulerStyle(ruler), "--ruler-line": `${SAMPLE_LINE}px` } as React.CSSProperties}
        >
          {SAMPLE.map((line) => (
            <span key={line}>
              {line}
              <br />
            </span>
          ))}
          {[above, above + 1 + ruler.lines].map((n) => (
            <span key={n < above + 1 ? "top" : "bottom"} className="sr-ruler-bar" style={{ top: 12 + n * SAMPLE_LINE }} aria-hidden />
          ))}
        </p>
      </li>
    </ul>
  );
}

/** The speech model behind the mic: where it stands, and a way to free its space. */
function SpeechRow() {
  const { status, error } = useSpeech();
  useEffect(() => {
    void refreshSpeech();
  }, []);
  if (!status) return null;
  const credit = (
    <>
      <a href="https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3" onClick={(e) => (e.preventDefault(), openExternal("https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3"))}>
        Parakeet TDT 0.6B v3
      </a>{" "}
      by NVIDIA,{" "}
      <a href="https://creativecommons.org/licenses/by/4.0/" onClick={(e) => (e.preventDefault(), openExternal("https://creativecommons.org/licenses/by/4.0/"))}>
        CC BY 4.0
      </a>
    </>
  );
  let subtitle;
  let action = null;
  if (status.problem) subtitle = status.problem;
  else if (status.downloading !== null) {
    subtitle = `Downloading, ${MB(status.downloading)} of ${MB(status.size)} MB…`;
    action = (
      <button className="sr-btn" onClick={() => void cancelSpeechDownload()}>
        Cancel
      </button>
    );
  } else if (status.installed) {
    subtitle = (
      <>
        {credit} · {MB(status.size)} MB on this computer. Press the mic in the chat box or {DICTATE_KEYS}.
      </>
    );
    action = (
      <button className="sr-btn" onClick={() => void removeSpeech()}>
        <Trash2 />
        Remove
      </button>
    );
  } else {
    subtitle = (
      <>
        {credit} · {MB(status.size)} MB, downloaded once. Speech is turned into text on this computer and never sent.
      </>
    );
    action = (
      <button className="sr-btn" onClick={() => void downloadSpeech()}>
        <Download />
        {status.partial > 0 ? "Carry on" : "Download"}
      </button>
    );
  }
  return (
    <li className="sr-row">
      <span className="sr-row-icon">
        <Mic />
      </span>
      <span className="sr-row-text">
        <span>Speech model</span>
        <span className="sr-row-subtitle">{subtitle}</span>
        {error && <span className="sr-row-subtitle settings-error">{error}</span>}
      </span>
      {action}
    </li>
  );
}

/** The text recognizer for scanned PDFs: where it stands, and a way to free its space. */
function RecognizerRow() {
  const { status, error } = useOcrModel();
  useEffect(() => {
    void refreshOcr();
  }, []);
  if (!status) return null;
  const link = (url: string, text: string) => (
    <a href={url} onClick={(e) => (e.preventDefault(), openExternal(url))}>
      {text}
    </a>
  );
  const credit = (
    <>
      {link("https://huggingface.co/PaddlePaddle/latin_PP-OCRv5_mobile_rec_onnx", "PP-OCRv5")} by PaddleOCR,{" "}
      {link("https://www.apache.org/licenses/LICENSE-2.0", "Apache 2.0")}
    </>
  );
  let subtitle;
  let action = null;
  if (status.downloading !== null) {
    subtitle = `Downloading, ${ocrMB(status.downloading)} of ${ocrMB(status.size)} MB…`;
    action = (
      <button className="sr-btn" onClick={() => void cancelOcrDownload()}>
        Cancel
      </button>
    );
  } else if (status.installed) {
    subtitle = (
      <>
        {credit} · {ocrMB(status.size)} MB on this computer. Scanned PDFs are read as they're opened, so they can be searched,
        selected and copied. Latin-alphabet languages only.
      </>
    );
    action = (
      <button className="sr-btn" onClick={() => void removeOcr()}>
        <Trash2 />
        Remove
      </button>
    );
  } else {
    subtitle = (
      <>
        {credit} · {ocrMB(status.size)} MB, downloaded once. Reads the text of scanned PDFs on this computer, in English and
        other Latin-alphabet languages.
      </>
    );
    action = (
      <button className="sr-btn" onClick={() => void downloadOcr()}>
        <Download />
        {status.partial > 0 ? "Carry on" : "Download"}
      </button>
    );
  }
  return (
    <li className="sr-row">
      <span className="sr-row-icon">
        <ScanText />
      </span>
      <span className="sr-row-text">
        <span>Text recognizer</span>
        <span className="sr-row-subtitle">{subtitle}</span>
        {error && <span className="sr-row-subtitle settings-error">{error}</span>}
      </span>
      {action}
    </li>
  );
}

function AboutRow({ onUpdate }: { onUpdate: (update: Update) => void }) {
  const [version, setVersion] = useState("");
  const [state, setState] = useState<"idle" | "checking" | "latest" | "found" | "failed">("idle");
  useEffect(() => {
    appVersion().then(setVersion, () => {});
  }, []);

  const checkNow = async () => {
    setState("checking");
    try {
      const update = await findUpdate();
      if (update) onUpdate(update);
      setState(update ? "found" : "latest");
    } catch {
      setState("failed");
    }
  };

  const note = {
    idle: "Checks for a new version each time it starts.",
    checking: "Checking…",
    latest: "You have the latest version.",
    found: "A new version is ready. Restart from the notice below.",
    failed: "Couldn't reach the update server. Check your connection.",
  }[state];

  return (
    <li className="sr-row">
      <span className="sr-row-text">
        <span>Sidelight {version}</span>
        <span className="sr-row-subtitle">{canUpdate() ? note : "Updates are checked only in the installed app."}</span>
      </span>
      {canUpdate() && (
        <button className="sr-btn" onClick={checkNow} disabled={state === "checking"}>
          <RefreshCw className={state === "checking" ? "spin" : undefined} />
          Check for updates
        </button>
      )}
    </li>
  );
}
