import { memo, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { EpubPaper, LoadedPaper } from "../lib/document";
import { onOcr } from "../lib/ocrText";
import { isMac } from "../lib/platform";
import { NO_LINES, knownLines, lineSpacing, measureLines, pageLines, rulerStyle, stripAt, stripOf, useRuler, type PageLines, type Strip } from "../lib/ruler";

export const RULER_KEYS = isMac ? "⇧⌘L" : "Ctrl+Shift+L";

interface Props {
  viewer: HTMLElement;
  paper: LoadedPaper;
  /** Where each page starts, down the scrolling column. */
  tops: number[];
  scale: number;
  /** The viewer's width: pages are centred in it. */
  width: number;
  /** The arrow keys move the ruler: this paper is in front, with nothing over it. */
  keys: boolean;
}

interface Place {
  page: number;
  /** The middle of the clear lines, as a fraction of the page. */
  y: number;
  /** Where the pointer is across the page; it picks the column. */
  x: number;
  /** Set by the keys: the column they're in. The pointer's is looked up. */
  strip: Strip | null;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** Fields and lists keep their own arrow keys. */
const OWN_KEYS = "input, textarea, select, [contenteditable], [role=menu], [role=listbox], [role=separator]";

/**
 * Two bars over the paper with a few clear lines between them, to keep the reader's place. They
 * follow the pointer, or go line by line with the arrow keys, and stay where they are when the
 * pointer leaves the paper. They keep one size through the whole document. They never take a click: text, links and highlights work under them.
 *
 * There are two sets of bars, one shown at a time. While the pointer leads, the ones in
 * `.ruler-view` hold still on the screen as the pages scroll under them; otherwise the ones in
 * `.ruler-pages` scroll with the text. Moving one set to undo the scroll would make it shake.
 */
export const ReadingRuler = memo(function ReadingRuler({ viewer, paper, tops, scale, width, keys }: Props) {
  const prefs = useRuler();
  const view = useRef<HTMLDivElement>(null);
  const pages = useRef<HTMLDivElement>(null);
  const place = useRef<Place | null>(null);
  /** Who moved it last. */
  const led = useRef<"pointer" | "page">("page");
  /** The pointer over the viewer, on the screen; null when it's elsewhere. */
  const pointer = useRef<{ x: number; y: number } | null>(null);
  /** Where the pointer was at the last key press: a nudge doesn't take the ruler back. */
  const parked = useRef<{ x: number; y: number } | null>(null);
  const strip = useRef<{ page: number; col: number; at: number }>({ page: -1, col: 0, at: 0 });
  /** The first clear line's first letter, kept while only the text size changes: the line it's in changes. */
  const carried = useRef<{ at: Place; first: ReturnType<EpubPaper["book"]["charAt"]> } | null>(null);
  /** How far the viewer was scrolled, before a text size changed how long it is. */
  const scrolled = useRef(viewer.scrollTop);

  const api = useMemo(() => {
    let frame = 0;
    /** The document whose lines were measured, whether or not it had any. */
    let measured: LoadedPaper | null = null;
    const now = { paper, tops, scale, prefs };

    const pageBox = (i: number) => {
      const s = now.paper.sizes[i];
      const w = s.width * now.scale;
      const across = (viewer.querySelector(".viewer-pages") as HTMLElement).offsetWidth;
      return { left: (across - w) / 2, top: now.tops[i], w, h: s.height * now.scale };
    };

    /** The page at a height in the scrolling column; between two pages, the nearer one. */
    const pageAt = (y: number) => {
      let i = 0;
      while (i + 1 < now.tops.length && now.tops[i + 1] <= y) i++;
      if (i + 1 < now.tops.length && now.tops[i + 1] - y < y - (now.tops[i] + now.paper.sizes[i].height * now.scale)) i++;
      return i;
    };

    const linesOf = (page: number): PageLines => {
      const known = knownLines(now.paper, page);
      if (known) return known;
      const wanted = now.paper;
      pageLines(wanted, page, viewer).then(
        (l) => l !== NO_LINES && wanted === now.paper && schedule(),
        () => {},
      );
      return NO_LINES;
    };

    /** A line of the document's ordinary text, as a fraction of a page's height. */
    const lineOn = (page: number) => {
      const { height } = now.paper.sizes[page];
      return (lineSpacing(now.paper) ?? NO_LINES.pitch * height) / height;
    };

    /** Puts the ruler where the pointer is. False when that isn't on a page. */
    const follow = (): boolean => {
      const p = pointer.current;
      if (!p) return false;
      const r = viewer.getBoundingClientRect();
      const vx = p.x - r.left;
      const vy = p.y - r.top;
      if (vx < 0 || vy < 0 || vx > viewer.clientWidth || vy > viewer.clientHeight) return false;
      const y = vy + viewer.scrollTop;
      const page = pageAt(y);
      const b = pageBox(page);
      const x = (vx + viewer.scrollLeft - b.left) / b.w;
      if (x < 0 || x > 1) return false;
      place.current = { page, x, y: clamp((y - b.top) / b.h, 0, 1), strip: null };
      return true;
    };

    const draw = () => {
      frame = 0;
      const [still, moving] = [view.current, pages.current];
      if (!still || !moving) return;
      if (led.current === "pointer" && !follow()) led.current = "page";
      const at = place.current;
      if (!now.prefs.on || !at || at.page >= now.paper.sizes.length) {
        still.hidden = moving.hidden = true;
        return;
      }
      if (!lineSpacing(now.paper)) {
        // The size comes first, so the bars show up at the one they keep. A scan has none until
        // some of its text is recognized.
        const wanted = now.paper;
        const first = measured !== wanted;
        const done = () => {
          measured = wanted;
          if (first || lineSpacing(wanted)) schedule();
        };
        measureLines(wanted, at.page, viewer).then(done, done);
        if (first) {
          still.hidden = moving.hidden = true;
          return;
        }
      }
      const lines = linesOf(at.page);
      if (now.paper.kind === "pdf") for (const near of [at.page + 1, at.page - 1]) if (now.paper.sizes[near]) linesOf(near);
      const s = at.strip ?? stripAt(lines, at.x, at.y);
      const b = pageBox(at.page);
      const line = lineOn(at.page) * b.h;
      const clear = line * now.prefs.lines;

      const onView = led.current === "pointer";
      const host = onView ? still : moving;
      still.hidden = !onView;
      moving.hidden = onView;

      // The bars are cut at the page's edges, and on the screen at the viewer's.
      let left = b.left + s.x * b.w;
      let right = left + s.w * b.w;
      let top = b.top;
      let bottom = top + b.h;
      if (onView) {
        left = Math.max(0, left - viewer.scrollLeft);
        right = Math.min(viewer.clientWidth, right - viewer.scrollLeft);
        top = Math.max(0, top - viewer.scrollTop);
        bottom = Math.min(viewer.clientHeight, bottom - viewer.scrollTop);
      }
      const middle = b.top + at.y * b.h - (onView ? viewer.scrollTop : 0) - top;

      // Going to another column of the same page is the only move that glides.
      const was = strip.current;
      if (was.page !== at.page) strip.current = { page: at.page, col: s.col, at: 0 };
      else if (was.col !== s.col) strip.current = { page: at.page, col: s.col, at: performance.now() };
      host.toggleAttribute("data-glide", performance.now() - strip.current.at < 160);

      host.style.left = `${left}px`;
      host.style.width = `${Math.max(0, right - left)}px`;
      host.style.top = `${top}px`;
      host.style.height = `${Math.max(0, bottom - top)}px`;
      host.style.setProperty("--ruler-line", `${line}px`);
      host.style.setProperty("--ruler-clear", `${clear}px`);
      (host.firstElementChild as HTMLElement).style.transform = `translate3d(0, ${middle - clear / 2 - line}px, 0)`;
    };

    const schedule = () => {
      if (now.prefs.on || !view.current?.hidden || !pages.current?.hidden) frame ||= requestAnimationFrame(draw);
    };

    /** Puts line `i` of a page at the top of the clear part. */
    const toLine = (page: number, lines: PageLines, i: number) => {
      const l = lines.lines[i];
      const line = lineOn(page);
      const top = l.y - Math.max(0, line - l.h) / 2;
      place.current = { page, x: l.x, y: top + (line * now.prefs.lines) / 2, strip: stripOf(lines, l.col) };
    };

    const inView = (scrollTop = viewer.scrollTop) => {
      const at = place.current;
      if (!at) return false;
      const b = pageBox(at.page);
      const y = b.top + at.y * b.h - scrollTop;
      return y > 0 && y < viewer.clientHeight;
    };

    /** Starts at a line in the upper part of what's on screen. */
    const settle = async () => {
      const y = viewer.scrollTop + viewer.clientHeight * 0.25;
      const page = pageAt(y);
      const b = pageBox(page);
      const f = clamp((y - b.top) / b.h, 0, 1);
      const lines = await pageLines(now.paper, page, viewer).catch(() => NO_LINES);
      await measureLines(now.paper, page, viewer).catch(() => {});
      const i = lines.lines.findIndex((l) => l.y >= f);
      led.current = "page";
      if (i >= 0) toLine(page, lines, i);
      else place.current = { page, x: 0, y: f, strip: null };
    };

    /** Scrolls just enough to keep the ruler in the middle of the view. */
    const reveal = () => {
      const at = place.current;
      if (!at) return;
      const b = pageBox(at.page);
      const y = b.top + at.y * b.h - viewer.scrollTop;
      const lo = viewer.clientHeight * 0.25;
      const hi = viewer.clientHeight * 0.6;
      if (y < lo) viewer.scrollTop += y - lo;
      else if (y > hi) viewer.scrollTop += y - hi;
      const s = at.strip;
      if (!s) return;
      const left = b.left + s.x * b.w;
      const right = left + s.w * b.w;
      if (left < viewer.scrollLeft || right - left > viewer.clientWidth) viewer.scrollLeft = left;
      else if (right > viewer.scrollLeft + viewer.clientWidth) viewer.scrollLeft = right - viewer.clientWidth;
    };

    // One press at a time, so a held key never overtakes a page that's still being read.
    let stepping: Promise<void> = Promise.resolve();
    let waiting = 0;
    const step = (d: 1 | -1) => {
      if (waiting > 3) return;
      waiting++;
      stepping = stepping.then(() => move(d)).finally(() => void waiting--);
    };

    const move = async (d: 1 | -1) => {
      parked.current = pointer.current;
      if (!inView()) {
        await settle();
        return schedule();
      }
      const at = place.current!;
      const lines = await pageLines(now.paper, at.page, viewer).catch(() => NO_LINES);
      led.current = "page";
      const s = at.strip ?? stripAt(lines, at.x, at.y);
      const pitch = lineOn(at.page);
      const top = at.y - (pitch * now.prefs.lines) / 2;
      // The line at the top of the clear part, among those of the column being read.
      let i = -1;
      lines.lines.forEach((l, k) => {
        if (l.col !== s.col && lines.columns.length && l.col >= 0 && s.col >= 0) return;
        if (i < 0 || Math.abs(l.y - top) < Math.abs(lines.lines[i].y - top)) i = k;
      });
      if (i >= 0) {
        // Between two lines, as the pointer leaves it: first go to the next one.
        const off = lines.lines[i].y - top;
        if (d > 0 ? off <= pitch * 0.5 : off >= -pitch * 0.2) i += d;
      }
      if (i >= 0 && i < lines.lines.length) toLine(at.page, lines, i);
      else {
        const page = at.page + d;
        const next = now.paper.sizes[page] ? await pageLines(now.paper, page, viewer).catch(() => NO_LINES) : null;
        const y = at.y + d * pitch;
        // A scan that isn't recognized is read line by line all the same; one picture among
        // pages of text is passed over.
        const picture = now.paper.kind === "epub" || !!next?.lines.length;
        if (!lines.lines.length && y > 0 && y < 1 && !(next && picture)) place.current = { ...at, y, strip: s };
        else if (!next) return;
        else if (next.lines.length) toLine(page, next, d > 0 ? 0 : next.lines.length - 1);
        else place.current = { page, x: at.x, y: d > 0 ? lineOn(page) * 4 : 1 - lineOn(page) * 4, strip: null };
      }
      reveal();
      schedule();
    };

    return {
      now,
      lineOn,
      schedule,
      step,
      settle,
      inView,
      reveal,
      follow,
      stop: () => {
        cancelAnimationFrame(frame);
        frame = 0;
      },
    };
    // The rest is read through `now`, kept up to date below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer]);

  useLayoutEffect(() => {
    const at = place.current;
    const was = api.now.paper;
    const lines = api.now.prefs.lines;
    if (at && was !== paper && was.kind === "epub" && paper.kind === "epub" && was.book !== paper.book) {
      // The book's text changed size: go to where the first clear line is now.
      const half = (p: EpubPaper) => (p.book.pitch * lines) / 2 / p.sizes[0].height;
      const first = carried.current?.at === at ? carried.current.first : was.book.charAt(at.page, at.y - half(was) + was.book.pitch / 2 / was.sizes[0].height);
      const spot = first ? paper.book.spotOf(first) : { index: 0, y: 0 };
      const seen = led.current === "page" && api.inView(scrolled.current);
      place.current = { page: spot.index, x: 0.5, y: spot.y + half(paper), strip: at.strip };
      carried.current = { at: place.current, first };
      // The viewer goes to its own place after this; the ruler's line stays in view all the same.
      if (seen)
        queueMicrotask(() => {
          api.reveal();
          api.schedule();
        });
    }
    Object.assign(api.now, { paper, tops, scale, prefs });
    // Another number of lines keeps the first one where it was.
    if (place.current?.strip) place.current.y += (api.lineOn(place.current.page) * (prefs.lines - lines)) / 2;
    api.schedule();
  }, [api, paper, tops, scale, width, prefs]);

  // Turned on: under the pointer when it's on the paper, or else at a line near the top.
  useEffect(() => {
    if (!prefs.on) return;
    if (pointer.current && api.follow()) led.current = "pointer";
    else if (!api.inView()) void api.settle().then(api.schedule);
    api.schedule();
  }, [api, prefs.on]);

  useEffect(() => {
    if (!prefs.on || paper.kind !== "pdf") return;
    return onOcr((doc) => doc === paper.doc && api.schedule());
  }, [api, paper, prefs.on]);

  useEffect(() => {
    const move = (e: PointerEvent) => {
      const was = pointer.current;
      // Pages that scroll under a still pointer send moves too.
      if (was && was.x === e.clientX && was.y === e.clientY) return;
      pointer.current = { x: e.clientX, y: e.clientY };
      const p = parked.current;
      if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) < 6) return;
      parked.current = null;
      led.current = "pointer";
      api.schedule();
    };
    const leave = () => {
      // Draws once more from where the pointer was, then stays with the page.
      if (led.current === "pointer") api.follow();
      pointer.current = null;
      led.current = "page";
      api.schedule();
    };
    const scroll = () => {
      scrolled.current = viewer.scrollTop;
      if (led.current === "pointer") api.schedule();
    };
    viewer.addEventListener("pointermove", move, { passive: true });
    viewer.addEventListener("pointerdown", move, { passive: true });
    viewer.addEventListener("pointerleave", leave);
    viewer.addEventListener("scroll", scroll, { passive: true });
    return () => {
      viewer.removeEventListener("pointermove", move);
      viewer.removeEventListener("pointerdown", move);
      viewer.removeEventListener("pointerleave", leave);
      viewer.removeEventListener("scroll", scroll);
      api.stop();
    };
  }, [viewer, api]);

  useEffect(() => {
    if (!keys || !prefs.on) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.defaultPrevented) return;
      const t = e.target as HTMLElement;
      if (t.closest(OWN_KEYS) || (t !== document.body && !viewer.contains(t) && !t.closest(".sr-headerbar"))) return;
      e.preventDefault();
      api.step(e.key === "ArrowDown" ? 1 : -1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewer, api, keys, prefs.on]);

  const bars = (
    <div className="ruler-window">
      <div className="sr-ruler-bar" />
      <div className="ruler-clear" />
      <div className="sr-ruler-bar" />
    </div>
  );
  const style = rulerStyle(prefs);
  return (
    <>
      <div className="ruler-view" aria-hidden>
        <div ref={view} className="ruler" data-color={prefs.color} style={style} hidden>
          {bars}
        </div>
      </div>
      <div ref={pages} className="ruler ruler-pages" data-color={prefs.color} style={style} aria-hidden hidden>
        {bars}
      </div>
    </>
  );
});
