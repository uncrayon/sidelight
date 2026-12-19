/**
 * Reads files out of a ZIP archive, as EPUBs are. Handles stored and deflated entries, which is
 * all EPUBs use; deflate goes through the browser's own DecompressionStream, or through the Rust
 * side where the webview has none (Safari before 16.4, as on older Macs).
 */
import { invoke } from "@tauri-apps/api/core";
import { inTauri } from "./platform";

const nativeInflate = (() => {
  try {
    new DecompressionStream("deflate-raw");
    return true;
  } catch {
    return false;
  }
})();

async function inflate(raw: Uint8Array): Promise<Uint8Array> {
  if (nativeInflate) {
    const stream = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  if (inTauri()) return new Uint8Array(await invoke<ArrayBuffer>("inflate", raw));
  throw new Error("This browser can't unpack EPUBs.");
}

interface Entry {
  method: number;
  size: number;
  offset: number;
}

const decoder = new TextDecoder();

export class Zip {
  private constructor(
    private data: Uint8Array,
    private entries: Map<string, Entry>,
  ) {}

  static open(data: Uint8Array): Zip {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    // The end of central directory record is in the last 64 KiB, after an optional comment.
    let end = -1;
    for (let i = data.length - 22; i >= Math.max(0, data.length - 65_557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        end = i;
        break;
      }
    }
    if (end < 0) throw new Error("This file is damaged or isn't an EPUB.");
    const count = view.getUint16(end + 10, true);
    let at = view.getUint32(end + 16, true);
    if (count === 0xffff || at === 0xffffffff) throw new Error("This EPUB is stored in a way Sidelight can't read yet.");
    const entries = new Map<string, Entry>();
    for (let n = 0; n < count && at + 46 <= data.length; n++) {
      if (view.getUint32(at, true) !== 0x02014b50) break;
      const flags = view.getUint16(at + 8, true);
      const method = view.getUint16(at + 10, true);
      const size = view.getUint32(at + 20, true);
      const nameLen = view.getUint16(at + 28, true);
      const extraLen = view.getUint16(at + 30, true);
      const commentLen = view.getUint16(at + 32, true);
      const offset = view.getUint32(at + 42, true);
      const name = decoder.decode(data.subarray(at + 46, at + 46 + nameLen));
      if (!(flags & 1) && !name.endsWith("/")) entries.set(name, { method, size, offset });
      at += 46 + nameLen + extraLen + commentLen;
    }
    return new Zip(data, entries);
  }

  has(path: string): boolean {
    return this.entries.has(path);
  }

  paths(): string[] {
    return [...this.entries.keys()];
  }

  async bytes(path: string): Promise<Uint8Array> {
    const e = this.entries.get(path);
    if (!e) throw new Error(`The EPUB has no ${path}.`);
    const view = new DataView(this.data.buffer, this.data.byteOffset, this.data.byteLength);
    if (view.getUint32(e.offset, true) !== 0x04034b50) throw new Error(`${path} is damaged in this EPUB.`);
    const start = e.offset + 30 + view.getUint16(e.offset + 26, true) + view.getUint16(e.offset + 28, true);
    const raw = this.data.subarray(start, start + e.size);
    if (e.method === 0) return raw;
    if (e.method !== 8) throw new Error(`${path} is compressed in a way Sidelight can't read.`);
    return inflate(raw);
  }

  async text(path: string): Promise<string> {
    return decoder.decode(await this.bytes(path));
  }
}
