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

/** Reads a PDF from disk through the Rust side, which checks that it is a PDF. */
export async function readPdfPath(path: string): Promise<PickedFile> {
  const buffer = await invoke<ArrayBuffer>("read_pdf", { path });
  return { name: baseName(path), data: new Uint8Array(buffer), path };
}

/** Shows the system's open dialog (or a file input outside Tauri). Resolves null if cancelled. */
export async function pickPdf(): Promise<PickedFile | null> {
  if (inTauri()) {
    const path = await open({
      multiple: false,
      directory: false,
      filters: [{ name: "PDF documents", extensions: ["pdf", "PDF"] }],
    });
    if (typeof path !== "string") return null;
    return readPdfPath(path);
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/pdf,.pdf";
    input.onchange = async () => {
      const file = input.files?.[0];
      resolve(file ? { name: file.name, data: new Uint8Array(await file.arrayBuffer()) } : null);
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}
