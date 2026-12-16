/**
 * Page drawing goes through one queue: pdf.js parses every page on the same worker, so
 * starting many renders at once only delays the page the reader is looking at.
 * Priority 0 is a page on screen, 1 a page near it, 2 a sidebar thumbnail.
 */

export interface Ticket {
  cancel(): void;
  setPriority(priority: number): void;
}

interface Job {
  priority: number;
  order: number;
  run: () => Promise<void>;
  state: "queued" | "started" | "cancelled";
}

/** Two at a time, so one page is drawn while the worker parses the next. */
const PARALLEL = 2;
const queue: Job[] = [];
let running = 0;
let order = 0;

function pump() {
  while (running < PARALLEL && queue.length) {
    queue.sort((a, b) => a.priority - b.priority || a.order - b.order);
    const job = queue.shift()!;
    if (job.state !== "queued") continue;
    job.state = "started";
    running++;
    job
      .run()
      .catch(() => {})
      .finally(() => {
        running--;
        pump();
      });
  }
}

export function schedule(priority: number, run: () => Promise<void>): Ticket {
  const job: Job = { priority, order: order++, run, state: "queued" };
  queue.push(job);
  queueMicrotask(pump);
  return {
    cancel() {
      if (job.state === "queued") job.state = "cancelled";
    },
    setPriority(p) {
      job.priority = p;
    },
  };
}

/**
 * Drawn pages are kept so scrolling back costs nothing, up to a memory budget. Past it,
 * the least recently drawn pages that are far from the view give their canvas back.
 */
const BUDGET = 64e6; // canvas pixels, about 256 MB
const drawn = new Map<object, { pixels: number; isNear: () => boolean; evict: () => void }>();
let total = 0;

export function keepDrawn(key: object, pixels: number, isNear: () => boolean, evict: () => void) {
  forgetDrawn(key);
  drawn.set(key, { pixels, isNear, evict });
  total += pixels;
  for (const [k, entry] of drawn) {
    if (total <= BUDGET) break;
    if (entry.isNear()) continue;
    forgetDrawn(k);
    entry.evict();
  }
}

export function forgetDrawn(key: object) {
  const entry = drawn.get(key);
  if (!entry) return;
  total -= entry.pixels;
  drawn.delete(key);
}
