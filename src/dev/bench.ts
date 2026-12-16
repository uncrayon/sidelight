/**
 * Development only. Scrolls the open paper at a steady speed and reports dropped frames and
 * how much of the visible area was still blank, so rendering changes can be measured in the
 * real webview (WebKitGTK on Linux), not just in a browser:
 *
 *   VITE_BENCH=/dev-files/paper.pdf npm run tauri dev
 *
 * Results are printed with console.warn, which Vite forwards to the terminal. The window
 * closes when the run ends.
 */
import { getCurrentWindow } from "@tauri-apps/api/window";
import { inTauri } from "../lib/platform";

const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string) => console.warn(`[bench] ${msg}`);

function blankShare(viewer: HTMLElement): number {
  const view = viewer.getBoundingClientRect();
  let seen = 0;
  let blank = 0;
  for (const page of viewer.querySelectorAll<HTMLElement>(".pdf-page")) {
    const r = page.getBoundingClientRect();
    const h = Math.min(r.bottom, view.bottom) - Math.max(r.top, view.top);
    const w = Math.min(r.right, view.right) - Math.max(r.left, view.left);
    if (h <= 0 || w <= 0) continue;
    seen += h * w;
    if (page.dataset.state !== "drawn") blank += h * w;
  }
  return seen ? blank / seen : 0;
}

async function settle(viewer: HTMLElement): Promise<number> {
  const start = performance.now();
  while (blankShare(viewer) > 0 && performance.now() - start < 10000) await frame();
  return performance.now() - start;
}

async function pass(label: string, viewer: HTMLElement, pxPerSecond: number) {
  const frames: number[] = [];
  let blank = 0;
  let last = await frame();
  const start = last;
  for (;;) {
    const now = await frame();
    const dt = now - last;
    last = now;
    frames.push(dt);
    viewer.scrollTop += (pxPerSecond * dt) / 1000;
    blank += blankShare(viewer);
    const done = pxPerSecond > 0 ? viewer.scrollTop + viewer.clientHeight >= viewer.scrollHeight - 1 : viewer.scrollTop <= 0;
    if (done) break;
  }
  const seconds = (last - start) / 1000;
  const sorted = [...frames].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  const long = frames.filter((f) => f > 50).length;
  const settleMs = await settle(viewer);
  log(
    `${label}: ${(frames.length / seconds).toFixed(0)} fps, p95 frame ${p95.toFixed(0)} ms, ` +
      `${long} frames over 50 ms, worst ${sorted[sorted.length - 1].toFixed(0)} ms, ` +
      `blank ${((blank / frames.length) * 100).toFixed(0)}% of view, settled ${settleMs.toFixed(0)} ms after stop`,
  );
}

export async function runBench(openedAt: number, setScale: (scale: number) => void) {
  let viewer: HTMLElement | null = null;
  while (!(viewer = document.querySelector<HTMLElement>(".viewer"))) await frame();
  const first = await settle(viewer);
  log(`first page drawn ${(performance.now() - openedAt).toFixed(0)} ms after open (${first.toFixed(0)} ms after the viewer appeared)`);

  setScale(1.75); // the zoom in the screencast that prompted this
  await wait(300);
  await settle(viewer);
  log(`window ${innerWidth}x${innerHeight}, device pixel ratio ${devicePixelRatio}, ${navigator.userAgent.match(/(AppleWebKit|Chrome)\/[\d.]+/)?.[0]}`);
  await wait(1000);
  await pass("scroll down at 1500 px/s", viewer, 1500);
  await wait(500);
  await pass("scroll up at 4000 px/s", viewer, -4000);
  await wait(500);
  await pass("scroll down again at 1500 px/s", viewer, 1500);
  log("done");
  if (inTauri()) await getCurrentWindow().close();
}
