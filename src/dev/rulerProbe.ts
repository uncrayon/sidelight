// Development only: moves the reading ruler over a paper in the real webview with pretend
// pointer moves and key presses, logs where the bars land and how smooth they are, and closes
// the window.
//   VITE_RULER=/dev-files/your.pdf npm run tauri dev
import { getCurrentWindow } from "@tauri-apps/api/window";
import { setRuler } from "../lib/ruler";

const log = (...a: unknown[]) => console.warn("[ruler]", ...a);
const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const bars = () => {
  const el = [...document.querySelectorAll<HTMLElement>(".ruler")].find((r) => !r.hidden);
  if (!el) return null;
  const [top, bottom] = [...el.querySelectorAll(".sr-ruler-bar")].map((b) => b.getBoundingClientRect());
  const box = el.getBoundingClientRect();
  return { moves: el.classList.contains("ruler-pages") ? "with the page" : "with the pointer", left: Math.round(box.left), width: Math.round(box.width), from: +top.bottom.toFixed(1), to: +bottom.top.toFixed(1) };
};

/** The first words between the bars, and how far below the top bar they start. */
const reading = (viewer: HTMLElement) => {
  const b = bars();
  if (!b) return "no ruler";
  const line = [...viewer.querySelectorAll(".pdf-page .textLayer span")].find((s) => {
    const r = s.getBoundingClientRect();
    return s.textContent?.trim() && r.left >= b.left - 2 && r.right <= b.left + b.width + 3 && r.top >= b.from - 6 && r.bottom <= b.to + 8;
  });
  return line ? `"${line.textContent!.slice(0, 32)}" ${(line.getBoundingClientRect().top - b.from).toFixed(1)}px in` : "no line";
};

const smooth = (gaps: number[]) => {
  const s = [...gaps].sort((a, b) => a - b);
  return `median ${s[s.length >> 1].toFixed(1)} ms, 95% under ${s[Math.floor(s.length * 0.95)].toFixed(1)} ms, worst ${s[s.length - 1].toFixed(1)} ms over ${s.length} frames`;
};

export async function runRulerProbe() {
  try {
    const viewer = document.querySelector<HTMLElement>(".viewer")!;
    for (let i = 0; i < 100 && !viewer.querySelector(".textLayer span"); i++) await wait(100);
    await wait(800);
    const at = (x: number, y: number) => {
      const el = document.elementFromPoint(x, y) ?? viewer;
      el.dispatchEvent(new PointerEvent("pointermove", { clientX: x, clientY: y, bubbles: true, pointerId: 1, pointerType: "mouse" }));
    };
    const key = (k: string) => viewer.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    const settled = async () => {
      await frame();
      await frame();
      await frame();
    };

    setRuler({ on: true });
    await wait(400);
    log("turned on:", JSON.stringify(bars()), reading(viewer));
    for (let i = 0; i < 6; i++) {
      key("ArrowDown");
      await settled();
      log("down:", JSON.stringify(bars()), reading(viewer));
    }

    const v = viewer.getBoundingClientRect();
    const [left, right, mid] = [v.left + viewer.clientWidth * 0.3, v.left + viewer.clientWidth * 0.7, v.top + viewer.clientHeight * 0.6];
    for (const x of [left, right]) {
      at(x, mid);
      await wait(250);
      log("pointer:", JSON.stringify(bars()));
    }

    // The pointer going down the page, then the page going under a still pointer.
    const run = async (n: number, each: (i: number) => void) => {
      const gaps: number[] = [];
      let last = await frame();
      for (let i = 0; i < n; i++) {
        each(i);
        const t = await frame();
        gaps.push(t - last);
        last = t;
      }
      return smooth(gaps);
    };
    log("pointer moving:", await run(180, (i) => at(left, v.top + 60 + ((i * 3) % (viewer.clientHeight - 120)))));
    at(left, mid);
    await settled();
    const still = bars();
    log("scrolling, ruler on:", await run(180, () => (viewer.scrollTop += 12)));
    const after = bars();
    // The clear part may be taller or shorter after, for the lines there; its middle stays.
    const middle = (b: ReturnType<typeof bars>) => (b ? (b.from + b.to) / 2 : NaN);
    log("held still while scrolling:", Math.abs(middle(still) - middle(after)) < 0.5 ? "yes" : `no, ${middle(still)} then ${middle(after)}`);
    setRuler({ on: false });
    viewer.scrollTop = 0;
    await wait(600);
    log("scrolling, ruler off:", await run(180, () => (viewer.scrollTop += 12)));
    setRuler({ on: true });
    await wait(300);
    // Nothing moves from here on, to take a picture of the window.
    log("ready", JSON.stringify(bars()));
    await wait(4000);
  } catch (e) {
    log("FAILED", String((e as Error)?.message ?? e));
  } finally {
    log("done");
    setTimeout(() => getCurrentWindow().destroy(), 300);
  }
}
