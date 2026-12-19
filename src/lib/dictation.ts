// Dictation: the mic in the chat box. Speech becomes text on this computer, by a model the
// reader downloads once (src-tauri/src/dictation).
import { Channel, invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { errorText } from "./ai";
import { inTauri } from "./platform";

export interface DictationStatus {
  installed: boolean;
  /** Bytes so far, while the model downloads. */
  downloading: number | null;
  /** Bytes of an interrupted download that can be carried on. */
  partial: number;
  size: number;
  /** Why dictation can't work on this computer, if it can't. */
  problem: string | null;
  listening: boolean;
}

export type Heard = { kind: "level"; value: number } | { kind: "ended"; error: string | null };

/** Development only: ?mockai in a plain browser answers from src/dev/mockAi.ts. */
const mocked = () => import.meta.env.DEV && !inTauri() && new URLSearchParams(location.search).has("mockai");
const mock = () => import("../dev/mockAi").then((m) => m.mockDictation);

export const dictation = {
  available: () => inTauri() || mocked(),
  status: (): Promise<DictationStatus> => (mocked() ? mock().then((m) => m.status()) : invoke("dictation_status")),
  install(onProgress: (bytes: number) => void): Promise<void> {
    if (mocked()) return mock().then((m) => m.install(onProgress));
    const channel = new Channel<number>();
    channel.onmessage = onProgress;
    return invoke("dictation_install", { onProgress: channel });
  },
  cancelInstall: (): Promise<void> => (mocked() ? mock().then((m) => m.cancelInstall()) : invoke("dictation_cancel_install")),
  remove: (): Promise<void> => (mocked() ? mock().then((m) => m.remove()) : invoke("dictation_remove")),
  start(onHeard: (h: Heard) => void): Promise<void> {
    if (mocked()) return mock().then((m) => m.start(onHeard));
    const channel = new Channel<Heard>();
    channel.onmessage = onHeard;
    return invoke("dictation_start", { onHeard: channel });
  },
  stop: (): Promise<string> => (mocked() ? mock().then((m) => m.stop()) : invoke("dictation_stop")),
  cancel: (): Promise<void> => (mocked() ? mock().then((m) => m.cancel()) : invoke("dictation_cancel")),
};

export const MB = (bytes: number) => Math.round(bytes / 1e6);

// The model's state, shared by every chat box and Settings, so a download keeps showing
// wherever it is looked at.
interface Speech {
  status: DictationStatus | null;
  error: string | null;
}
let speech: Speech = { status: null, error: null };
const listeners = new Set<() => void>();
const update = (change: Partial<Speech>) => {
  speech = { ...speech, ...change };
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

export const useSpeech = () => useSyncExternalStore(subscribe, () => speech);

export async function refreshSpeech(): Promise<DictationStatus | null> {
  if (!dictation.available()) return null;
  const status = await dictation.status().catch(() => null);
  if (status) update({ status });
  return status;
}

export async function downloadSpeech() {
  const status = speech.status ?? (await refreshSpeech());
  if (!status || status.downloading !== null) return;
  update({ error: null, status: { ...status, downloading: status.partial } });
  try {
    await dictation.install((bytes) => speech.status && update({ status: { ...speech.status, downloading: bytes } }));
  } catch (e) {
    const message = errorText(e);
    if (message !== "cancelled") update({ error: message });
  }
  await refreshSpeech();
}

export const cancelSpeechDownload = () => dictation.cancelInstall().catch(() => {});

export async function removeSpeech() {
  try {
    await dictation.remove();
    update({ error: null });
  } catch (e) {
    update({ error: errorText(e) });
  }
  await refreshSpeech();
}

export const dismissSpeechError = () => update({ error: null });
