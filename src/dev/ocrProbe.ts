// Development only: opens a scanned PDF served by Vite, lets the reader recognize its text with
// the real models (put them in the app's ocr-models folder first), then checks the text layer
// and search, logs what happened and closes the window.
//   VITE_OCR=/@fs/path/to/scan.pdf npm run tauri dev
// Run it twice: the second time, the saved text should be used without reading again.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ocr } from "../lib/ocr";

const log = (...a: unknown[]) => console.warn("[ocr]", ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, get: () => T | null | undefined, ms: number): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const got = get();
    if (got) return got;
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

export async function runOcrProbe(openedAt: number) {
  try {
    log("status", JSON.stringify(await ocr.status()));
    const page = await until("page 1", () => document.querySelector<HTMLElement>('.viewer [data-page="1"]'), 20000);
    log("opened", `${Math.round(performance.now() - openedAt)} ms`);

    // What the strip over the paper says, as it changes, until the text is in.
    let said = "";
    const started = performance.now();
    await until(
      "the text",
      () => {
        const bar = document.querySelector(".sr-scanbar")?.textContent ?? "";
        if (bar !== said) log(`${Math.round(performance.now() - started)} ms`, JSON.stringify((said = bar)));
        if (/stopped|Try again/.test(bar)) throw new Error(bar);
        return page.querySelectorAll(".textLayer span").length > 0 && !/Recognizing/.test(bar);
      },
      120000,
    );

    const spans = [...page.querySelectorAll<HTMLElement>(".textLayer span")];
    const box = page.getBoundingClientRect();
    const where = (s: HTMLElement) => {
      const r = s.getBoundingClientRect();
      return [r.x - box.x, r.y - box.y, r.width, r.height].map((v, i) => +(v / (i % 2 ? box.height : box.width)).toFixed(4));
    };
    log("page 1:", spans.length, "words,", page.hasAttribute("data-textless") ? "still textless" : "has text");
    for (const word of ["Introduction", "Journal", "Núñez", "photocopy"]) {
      const s = spans.find((x) => x.textContent?.trim() === word);
      log(" ", word, s ? JSON.stringify(where(s)) : "NOT FOUND");
    }

    // Find in the paper, as the reader would.
    for (const query of ["Journal scans", "¿Cuántas páginas", "detector"]) {
      document.querySelector<HTMLElement>(".viewer")?.focus();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
      const input = await until("the search box", () => document.querySelector<HTMLInputElement>(".searchbar input"), 3000);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(800);
      log("find", JSON.stringify(query), "→", document.querySelector(".searchbar")?.textContent?.replace(/\s+/g, " ").trim());
    }
  } catch (e) {
    log("FAILED", String((e as Error)?.message ?? e));
  } finally {
    log("done");
    setTimeout(() => getCurrentWindow().destroy(), 300);
  }
}
