import { useEffect, useRef, useState } from "react";
import { Check, LoaderCircle, Search, Settings } from "lucide-react";
import { ai, errorText, type ModelChoice, type Overview, type Provider } from "../lib/ai";

interface Props {
  overview: Overview;
  provider: Provider | null;
  onProvider: (id: string) => void;
  /** A model, or null for the default, with whether it can see pictures when that's known. */
  onModel: (model: string | null, pictures: boolean | null) => void;
  onEffort: (effort: string | null) => void;
  onSettings: () => void;
  onDismiss: () => void;
}

/** "Your plan", "API key …f3a9" */
const how = (p: Provider) => (p.kind === "api" ? (p.keyHint ? `API key ${p.keyHint}` : "API") : "Your plan");
const providerName = (p: Provider) => (p.kind === "claude" ? "Claude" : p.kind === "codex" ? "Codex" : p.name);

/** Long lists, such as everything an API serves, get a filter box and show this many at once. */
const SHOWN = 60;

/**
 * The chat's model picker: which provider answers, which of its models, and how hard it
 * thinks. Every choice is saved at once and stays open, so all three can be set in one go.
 */
export function ModelPicker({ overview, provider, onProvider, onModel, onEffort, onSettings, onDismiss }: Props) {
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

  const [choices, setChoices] = useState<ModelChoice[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const providerId = provider?.id;
  useEffect(() => {
    if (!providerId) return;
    let live = true;
    setChoices(null);
    setFailed(null);
    setFilter("");
    ai.choices(providerId).then(
      (c) => live && setChoices(c),
      (e) => live && setFailed(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [providerId]);

  const ready = overview.providers.filter((p) => p.state === "ready");
  const isApi = provider?.kind === "api";
  const fallback = choices?.find((c) => c.isDefault) ?? null;
  const current = provider?.model ? (choices?.find((c) => c.id === provider.model) ?? null) : fallback;
  // Claude's models all take the same levels; Codex says per model.
  const efforts = isApi ? [] : ((current ?? (provider?.kind === "claude" ? choices?.[0] : null))?.efforts ?? []);
  const q = filter.trim().toLowerCase();
  const matching = (choices ?? []).filter((c) => !q || c.id.toLowerCase().includes(q) || c.label.toLowerCase().includes(q));
  const shown = matching.slice(0, SHOWN);
  // A model typed in Settings that the list doesn't have.
  const custom = provider?.model && choices && !choices.some((c) => c.id === provider.model) ? provider.model : null;

  const pickModel = (c: ModelChoice | null) => {
    onModel(c?.id ?? null, c ? c.pictures : isApi ? null : (fallback?.pictures ?? true));
    const levels = c?.efforts ?? fallback?.efforts ?? [];
    if (provider?.effort && !levels.includes(provider.effort)) onEffort(null);
  };

  return (
    <div className="menu composer-menu model-picker" role="menu" ref={ref}>
      <div className="picker-head">Answer with</div>
      {ready.map((p) => (
        <button key={p.id} className="menu-item picker-item" role="menuitemradio" aria-checked={p.id === provider?.id} onClick={() => onProvider(p.id)}>
          <span className="picker-text">
            <span>{providerName(p)}</span>
            <small>{how(p)}</small>
          </span>
          {p.id === provider?.id && <Check />}
        </button>
      ))}

      {provider && (
        <>
          <div className="menu-sep" />
          <div className="picker-head">Model</div>
          {choices === null && !failed && (
            <div className="picker-note">
              <LoaderCircle className="spin" /> Finding {providerName(provider)}'s models…
            </div>
          )}
          {failed && <div className="picker-note">Couldn't list the models: {failed}</div>}
          {choices && choices.length > 8 && (
            <label className="picker-filter">
              <Search />
              <input autoFocus placeholder="Filter models" value={filter} onChange={(e) => setFilter(e.target.value)} />
            </label>
          )}
          {choices && (
            <div className="picker-models">
              {!isApi && !q && (
                <button className="menu-item picker-item" role="menuitemradio" aria-checked={!provider.model} onClick={() => pickModel(null)}>
                  <span className="picker-text">
                    <span>Default</span>
                    <small>{fallback ? fallback.label : `${providerName(provider)} picks`}</small>
                  </span>
                  {!provider.model && <Check />}
                </button>
              )}
              {custom && !q && (
                <button className="menu-item picker-item" role="menuitemradio" aria-checked onClick={() => onModel(custom, provider.pictures)}>
                  <span className="picker-text">
                    <span>{custom}</span>
                    <small>Set in Settings</small>
                  </span>
                  <Check />
                </button>
              )}
              {shown.map((c) => (
                <button key={c.id} className="menu-item picker-item" role="menuitemradio" aria-checked={c.id === provider.model} onClick={() => pickModel(c)}>
                  <span className="picker-text">
                    <span>{c.label}</span>
                    {c.description && <small>{c.description}</small>}
                  </span>
                  {c.pictures === false && (
                    <span className="picker-badge" title="Can't see pictures: gets only the text of areas and scanned pages">
                      Text only
                    </span>
                  )}
                  {c.id === provider.model && <Check />}
                </button>
              ))}
              {matching.length > shown.length && <div className="picker-note">{matching.length - shown.length} more: filter to find them</div>}
              {choices.length === 0 && <div className="picker-note">No models listed. Type one in Settings.</div>}
            </div>
          )}

          {efforts.length > 0 && (
            <>
              <div className="menu-sep" />
              <div className="picker-head">Effort</div>
              <div className="picker-efforts" role="group" aria-label="Effort">
                <button className="sr-btn sr-btn-small" aria-pressed={!provider.effort} onClick={() => onEffort(null)}>
                  {current?.defaultEffort ? `Default (${current.defaultEffort})` : "Default"}
                </button>
                {efforts.map((e) => (
                  <button key={e} className="sr-btn sr-btn-small" aria-pressed={provider.effort === e} onClick={() => onEffort(e)}>
                    {e}
                  </button>
                ))}
              </div>
            </>
          )}
        </>
      )}

      <div className="menu-sep" />
      <button className="menu-item" role="menuitem" onClick={onSettings}>
        <span>Set up models…</span>
        <Settings />
      </button>
    </div>
  );
}
