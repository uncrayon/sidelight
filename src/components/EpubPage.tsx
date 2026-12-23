import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { onTheme, pageElement, themeNow, type EpubBook } from "../lib/epub";
import type { PageLink } from "../lib/links";
import type { LinkHandlers } from "./Viewer";

interface Props {
  book: EpubBook;
  index: number;
  scale: number;
  width: number;
  height: number;
  /** The scrolling element: pages fill in when they come within a screen and a half of it. */
  root: HTMLElement | null;
  /** Pages take clicks on links and selections; thumbnails don't. */
  kind: "page" | "thumb";
  className: string;
  label: string;
  overlay?: (near: boolean) => ReactNode;
  links?: LinkHandlers;
}

const LINK = "a[data-link],a[data-url]";

const linkOf = (a: Element): PageLink => {
  const url = a.getAttribute("data-url");
  return { box: { x: 0, y: 0, w: 0, h: 0 }, ...(url ? { url } : { dest: a.getAttribute("data-link") }) };
};

/** One page of an EPUB: its chapter's text, shifted so this page's column shows, at the zoom. */
export const EpubPage = memo(function EpubPage({ book, index, scale, width, height, root, kind, className, label, overlay, links }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLElement | null>(null);
  const [near, setNear] = useState(false);
  const theme = useSyncExternalStore(onTheme, themeNow);

  useEffect(() => {
    const el = ref.current;
    if (!el || !root) return;
    const nearby = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { root, rootMargin: "150% 0px" });
    nearby.observe(el);
    return () => nearby.disconnect();
  }, [root]);

  // At another text size other pages come into view: fill those before the screen is drawn, as the
  // observer above only tells after it. The viewer has scrolled by the time this runs.
  useLayoutEffect(() => {
    if (kind !== "page") return;
    queueMicrotask(() => {
      const page = ref.current?.getBoundingClientRect();
      const view = root?.getBoundingClientRect();
      if (page && view && page.bottom > view.top && page.top < view.bottom) flushSync(() => setNear(true));
    });
  }, [book, root, kind]);

  // A page near the view holds its chapter; one far away holds nothing.
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host || !near) return;
    const page = pageElement(book.size);
    book.fill(page.flow, index);
    page.sheet.style.transform = `scale(${Number(host.dataset.scale) || 1})`;
    host.prepend(page.sheet);
    sheet.current = page.sheet;
    return () => {
      page.sheet.remove();
      sheet.current = null;
    };
  }, [near, book, index, theme]);

  useLayoutEffect(() => {
    if (ref.current) ref.current.dataset.scale = String(scale);
    if (sheet.current) sheet.current.style.transform = `scale(${scale})`;
  }, [scale]);

  // Links in the text: previews on hover, and following them on click.
  useEffect(() => {
    const host = ref.current;
    if (!host || !links || kind !== "page") return;
    let over: Element | null = null;
    const onOver = (e: PointerEvent) => {
      const a = (e.target as Element).closest?.(LINK);
      if (a === over) return;
      if (over) links.leave();
      over = a;
      if (a) links.enter(linkOf(a), index, a as HTMLElement);
    };
    const onLeave = () => {
      if (over) links.leave();
      over = null;
    };
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element).closest?.(LINK);
      if (!a || getSelection()?.toString()) return;
      e.preventDefault();
      links.activate(linkOf(a), index);
    };
    host.addEventListener("pointerover", onOver);
    host.addEventListener("pointerleave", onLeave);
    host.addEventListener("click", onClick);
    return () => {
      host.removeEventListener("pointerover", onOver);
      host.removeEventListener("pointerleave", onLeave);
      host.removeEventListener("click", onClick);
    };
  }, [links, kind, index]);

  return (
    <div ref={ref} className={`${className} epub-page`} data-kind={kind} style={{ width, height }} data-page={index + 1} aria-label={label}>
      {overlay?.(near)}
    </div>
  );
});
