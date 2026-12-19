import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { inTauri } from "./platform";

export interface PickedFile {
  name: string;
  data: Uint8Array;
  /** Where it is on disk; a plain browser doesn't say. */
  path?: string;
}

export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/** Files Sidelight opens: PDF papers and EPUB books. */
export const OPENABLE = /\.(pdf|epub)$/i;

/** Reads a PDF or EPUB from disk through the Rust side, which checks that it is one. */
export async function readDocumentPath(path: string): Promise<PickedFile> {
  const buffer = await invoke<ArrayBuffer>("read_document", { path });
  return { name: baseName(path), data: new Uint8Array(buffer), path };
}

/** Shows the system's open dialog (or a file input outside Tauri). Resolves null if cancelled. */
export async function pickDocument(): Promise<PickedFile | null> {
  if (inTauri()) {
    const path = await open({
      multiple: false,
      directory: false,
      filters: [{ name: "PDF papers and EPUB books", extensions: ["pdf", "PDF", "epub", "EPUB"] }],
    });
    if (typeof path !== "string") return null;
    return readDocumentPath(path);
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/pdf,.pdf,application/epub+zip,.epub";
    input.onchange = async () => {
      const file = input.files?.[0];
      resolve(file ? { name: file.name, data: new Uint8Array(await file.arrayBuffer()) } : null);
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}
