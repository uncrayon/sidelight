import { Zip } from "./zip";
import type { OutlineEntry } from "./document";
import { mergeLines, type Box } from "./geometry";
import type { Rect } from "./paperData";

/**
 * EPUB books, laid out as pages of a fixed size, so everything made for PDF pages works for
 * them too: page numbers, highlights, search, the chat's citations. Each chapter flows into
 * CSS columns one page wide; a page shows one column. The layout only depends on the book and
 * the fonts on this computer, so a page keeps its number between visits.
 *
 * At another text size the book is laid out again, in more pages or fewer. The pages at the
 * book's own size still number it: what's saved, cited and sent to a model speaks of those, and
 * only what's drawn on the screen is carried over to the pages shown (`EpubBook.resize`).
 *
 * The book's XHTML is cleaned before it touches the page: no scripts, forms, frames, outside
 * resources or event handlers, and its CSS only reaches its own pages.
 */

/** A page at scale 1, in CSS pixels, and its margins. */
export const PAGE = { width: 560, height: 800, left: 56, top: 60, right: 56, bottom: 68 };
const CW = PAGE.width - PAGE.left - PAGE.right;
const CH = PAGE.height - PAGE.top - PAGE.bottom;
const GAP = 48;

/**
 * The text area at a text size. Larger text is a narrower, shorter area drawn enlarged, so it
 * works whatever units the book sets its text in.
 */
interface Frame {
  w: number;
  h: number;
  /** From one column to the next. */
  step: number;
  /** How much it's enlarged: the text size, but for rounding the width to whole pixels. */
  scale: number;
}

function frameOf(size: number): Frame {
  const w = Math.round(CW / size);
  const scale = CW / w;
  return { w, h: Math.floor(CH / scale), step: w + GAP, scale };
}

interface Section {
  /** The XHTML file's path in the EPUB. */
  path: string;
  content: DocumentFragment;
}

/** Where a page's text sits in its chapter: runs of text nodes, by their order in it. */
interface Run {
  node: number;
  start: number;
  end: number;
  /** A line break before it in the page's text. */
  br: boolean;
}

export interface Target {
  page: number;
  x: number | null;
  y: number | null;
}

/** The whole book laid out at one text size. */
interface Laid {
  size: number;
  frame: Frame;
  /** Each page's section and text. */
  section: number[];
  runs: Run[][];
  /** Each section's first page. */
  first: number[];
  /** What makes each section's wide tables and formulas fit. */
  fits: Fit[][];
  /** From one line's top to the next in most of the text, in pixels at scale 1. */
  pitch: number;
  /** Where each numbered page starts among these; null when these are the numbered ones. */
  starts: Spot[] | null;
}

/** A table or formula too wide for the page, by its order in the chapter: its text is made smaller. */
interface Fit {
  i: number;
  px: number;
  /** Smaller wasn't enough: its long words break, too. */
  tight: boolean;
}

/** A place on a shown page: `y` is a fraction of its height. */
export interface Spot {
  index: number;
  y: number;
}

/** A character of the book, wherever a text size puts it. */
interface Char {
  section: number;
  node: number;
  k: number;
}

/** A stretch of a chapter's text, both ends included. */
interface Span {
  section: number;
  first: { node: number; k: number };
  last: { node: number; k: number };
}

export interface EpubBook {
  title: string | null;
  author: string | null;
  /** The numbered pages' text; the same at every text size. */
  texts: string[];
  toc: OutlineEntry[];
  cover: Blob | null;
  /** Where an internal link goes, on the numbered pages. `href` is the link's `data-link`. */
  target(href: string): Target | null;
  /** The text a link points at, such as a footnote, for its preview. */
  textAt(href: string): string;
  /** This book at another text size; null when `cancelled` says so first. */
  resize(size: number, cancelled?: () => boolean): Promise<EpubBook | null>;
  dispose(): void;
  /** Names how the numbered pages break: it changes with this computer's fonts and with how Sidelight lays books out. */
  layout: string;
  /** Boxes for text that was boxed on other page breaks, in a book of `pagesThen` pages. Null when they still fit, or it's gone. */
  relocate(text: string, rects: Rect[], pagesThen: number): Rect[] | null;

  /** The text size its pages are laid out at: 1 is the book's own, whose pages number it. */
  size: number;
  /** How many pages are shown at this size. */
  pages: number;
  /** From one line's top to the next in most of the text, in pixels at scale 1. */
  pitch: number;
  /** Puts shown page `index` into `flow`, an element made by `pageElement` for this size. */
  fill(flow: HTMLElement, index: number): void;
  /** The shown page and boxes of a numbered page's text, from `start` to `end` in `texts[page]`. */
  find(page: number, start: number, end: number): { page: number; boxes: Box[] };
  /** Where a place on a numbered page is shown: the page's start, without `y`. */
  show(page: number, y?: number | null): Spot;
  /** The numbered page that a place on a shown page belongs to. */
  numberOf(index: number, y: number): number;
  /** Boxes on the numbered pages, such as a highlight's, on the shown ones, and back. */
  toShown(rects: Rect[]): Rect[];
  toNumbered(rects: Rect[]): Rect[];
  /** The text at a height on a shown page, or the first after it; and where some text is shown. */
  charAt(index: number, y: number): Char | null;
  spotOf(char: Char): Spot;
}

const XHTML = "http://www.w3.org/1999/xhtml";
const SVG = "http://www.w3.org/2000/svg";
const MATHML = "http://www.w3.org/1998/Math/MathML";
const OPS = "http://www.idpf.org/2007/ops";
const XLINK = "http://www.w3.org/1999/xlink";

const HTML_TAGS = new Set(
  (
    "a abbr address article aside b bdi bdo big blockquote br caption center cite code col colgroup dd del details dfn div dl dt em " +
    "figcaption figure font footer h1 h2 h3 h4 h5 h6 header hgroup hr i img ins kbd li main mark nav ol p pre q rp rt ruby s samp " +
    "section small span strike strong sub summary sup table tbody td tfoot th thead time tr tt u ul var wbr"
  ).split(" "),
);
/** Removed with what's inside them. */
const DROP_TAGS = new Set(
  (
    "script style link meta base title head iframe frame frameset object embed applet form input button select option optgroup " +
    "textarea audio video source track canvas noscript template param dialog slot portal foreignobject use"
  ).split(" "),
);
const HTML_ATTRS = new Set("lang dir title alt width height colspan rowspan span align valign start reversed type value datetime abbr scope headers role".split(" "));
const BLOCK = "p,div,h1,h2,h3,h4,h5,h6,li,dt,dd,blockquote,pre,tr,caption,figcaption,figure,section,article,aside,header,footer,nav,table,ul,ol,dl,hr,address,center,main,details,summary,body";

let books = 0;

const MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
  css: "text/css",
};

/** A path inside the EPUB, from a link in the file at `base`. */
function resolve(base: string, href: string): string {
  try {
    const u = new URL(href, `http://epub/${base}`);
    if (u.host !== "epub") return "";
    return decodeURIComponent(u.pathname.slice(1));
  } catch {
    return "";
  }
}

function fragmentOf(href: string): string {
  const i = href.indexOf("#");
  return i < 0 ? "" : decodeURIComponent(href.slice(i + 1));
}

const isExternal = (href: string) => /^(https?|mailto):/i.test(href.trim());

function parseXml(text: string, type: DOMParserSupportedType = "application/xml"): Document {
  const doc = new DOMParser().parseFromString(text, type);
  if (type !== "text/html" && doc.getElementsByTagName("parsererror").length) {
    // Plenty of EPUBs have XHTML that isn't quite XML: read it as HTML instead.
    return new DOMParser().parseFromString(text, "text/html");
  }
  return doc;
}

const byTag = (root: Document | Element, name: string) => Array.from(root.getElementsByTagNameNS("*", name));
const textOf = (el: Element | undefined | null) => el?.textContent?.replace(/\s+/g, " ").trim() || null;

// --- CSS -------------------------------------------------------------------------------------

/**
 * Viewport units become shares of the text area (`pageElement`), so a window's size can't change
 * the layout. Nothing scrolls on a page: a box that would, such as a long table, isn't split over
 * pages, and what's past the first one's end would be lost.
 */
function fixUnits(css: string): string {
  return css
    .replace(/(-?\d*\.?\d+)(d|s|l)?(vh|vw|vmin|vmax)\b/g, (_, n: string, _k, unit: string) => {
      const side = unit === "vh" || unit === "vmax" ? "--ep-h" : "--ep-w";
      return `calc(var(${side}) * ${Number(n) / 100})`;
    })
    .replace(/position\s*:\s*(fixed|sticky)/gi, "position: static")
    .replace(/(overflow(?:-[xy])?\s*:\s*)(?:auto|scroll|hidden|overlay)(?:\s+(?:auto|scroll|hidden|overlay))?/gi, "$1clip");
}

/** Does a media query hold for a page? Width and height are the page's; print and unknown types don't. */
function mediaHolds(text: string): boolean {
  const t = text.toLowerCase().trim();
  if (!t || t === "all" || t === "screen") return true;
  return t.split(",").some((clause) => {
    const c = clause.trim();
    if (/\bnot\b|\bprint\b|\bspeech\b|amzn-/.test(c)) return false;
    const type = c.replace(/\(.*?\)/g, "").replace(/\band\b|\bonly\b/g, "").trim();
    if (type && type !== "all" && type !== "screen") return false;
    for (const [, feature, value] of c.matchAll(/\(\s*([\w-]+)\s*(?::\s*([^)]+))?\)/g)) {
      const v = (value ?? "").trim();
      const px = parseFloat(v) * (/em$/.test(v) ? 16 : 1);
      const ok =
        feature === "min-width" ? CW >= px
        : feature === "max-width" ? CW <= px
        : feature === "min-height" ? CH >= px
        : feature === "max-height" ? CH <= px
        : feature === "orientation" ? v === "portrait"
        : feature === "prefers-color-scheme" ? v === "light"
        : feature === "color" ? true
        : false;
      if (!ok) return false;
    }
    return true;
  });
}

/**
 * Renames classes, ids and the attributes `cleanAttributes` renames in a selector, outside strings.
 * Many publishers style by attribute alone: `section[data-type="sect1"] h1`.
 */
function renameTokens(sel: string, scope: string): string {
  let out = "";
  let depth = 0;
  let quote = "";
  for (let i = 0; i < sel.length; i++) {
    const c = sel[i];
    if (quote) {
      if (c === quote && sel[i - 1] !== "\\") quote = "";
      out += c;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "[") {
      depth++;
      const own = /^\[\s*(?:(data-)|[\w-]+\|type(?=[\s~|^$*=\]]))/i.exec(sel.slice(i));
      if (own) {
        out += own[1] ? "[data-ec-" : "[data-epub-type";
        i += own[0].length - 1;
        continue;
      }
    } else if (c === "]") depth--;
    else if (depth === 0 && (c === "." || c === "#") && /[-_a-zA-Z -￿\\]/.test(sel[i + 1] ?? "")) {
      out += c === "." ? ".ec-" : `#${scope}-`;
      continue;
    }
    out += c;
  }
  return out;
}

/** A selector of the book's, made to reach only its own pages: under `.ep-cssN`, with html and body meaning the chapter itself. */
function scopeSelector(sel: string, sheet: string, scope: string): string {
  let s = renameTokens(sel.trim(), scope);
  s = s.replace(/^(html|:root)\b[^\s>+~]*\s*>?\s*/i, "");
  const body = /^body\b([^\s>+~]*)/i.exec(s);
  if (body) return `${sheet}${body[1]}${s.slice(body[0].length)}`;
  return s ? `${sheet} ${s}` : sheet;
}

interface CssContext {
  scope: string;
  /** Font families the book brings, renamed to its own. */
  families: Map<string, string>;
  url: (path: string) => string;
}

function renameFamilies(value: string, families: Map<string, string>): string {
  return value
    .split(",")
    .map((f) => {
      const name = f.trim().replace(/^["']|["']$/g, "");
      const own = families.get(name.toLowerCase());
      return own ? `"${own}"` : f.trim();
    })
    .join(", ");
}

function rewriteUrls(css: string, base: string, url: (path: string) => string): string {
  return css.replace(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi, (_, _q, href: string) => {
    const path = resolve(base, href);
    const blob = path ? url(path) : "";
    return blob ? `url("${blob}")` : "none";
  });
}

function scopeRules(rules: CSSRuleList, sheet: string, base: string, ctx: CssContext): string {
  let out = "";
  for (const r of Array.from(rules)) {
    if (r instanceof CSSStyleRule) {
      const family = r.style.getPropertyValue("font-family");
      if (family) r.style.setProperty("font-family", renameFamilies(family, ctx.families), r.style.getPropertyPriority("font-family"));
      const selectors = r.selectorText.split(/,(?![^(]*\))/).map((s) => scopeSelector(s, sheet, ctx.scope));
      out += `${selectors.join(",")}{${fixUnits(rewriteUrls(r.style.cssText, base, ctx.url))}}\n`;
    } else if (r instanceof CSSMediaRule) {
      if (mediaHolds(r.media.mediaText)) out += scopeRules(r.cssRules, sheet, base, ctx);
    } else if (r instanceof CSSSupportsRule) {
      if (CSS.supports(r.conditionText)) out += scopeRules(r.cssRules, sheet, base, ctx);
    } else if (r instanceof CSSFontFaceRule) {
      const name = r.style.getPropertyValue("font-family").trim().replace(/^["']|["']$/g, "");
      const own = ctx.families.get(name.toLowerCase());
      if (!own) continue;
      r.style.setProperty("font-family", `"${own}"`);
      out += `@font-face{${rewriteUrls(r.style.cssText, base, ctx.url)}}\n`;
    }
  }
  return out;
}

function parseSheet(text: string): CSSStyleSheet | null {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(text);
    return sheet;
  } catch {
    return null;
  }
}

// --- Cleaning a chapter ----------------------------------------------------------------------

interface CleanContext {
  scope: string;
  base: string;
  families: Map<string, string>;
  url: (path: string) => string;
}

function cleanStyle(style: string, ctx: CleanContext): string {
  let s = fixUnits(rewriteUrls(style, ctx.base, ctx.url));
  s = s.replace(/font-family\s*:\s*([^;]+)/gi, (_, v: string) => `font-family: ${renameFamilies(v, ctx.families)}`);
  return s.replace(/expression\s*\(|behavior\s*:|-moz-binding/gi, "");
}

/** Cleans `el`'s attributes in place. Elements of the book's own markup only. */
function cleanAttributes(el: Element, ctx: CleanContext) {
  const ns = el.namespaceURI;
  const tag = el.localName.toLowerCase();
  for (const a of Array.from(el.attributes)) {
    const name = a.name.toLowerCase();
    const local = a.localName.toLowerCase();
    const value = a.value;
    el.removeAttributeNode(a);
    if (name.startsWith("on") || local.startsWith("on")) continue;
    if (local === "id") el.setAttribute("id", `${ctx.scope}-${value}`);
    else if (local === "class") el.setAttribute("class", value.split(/\s+/).filter(Boolean).map((c) => `ec-${c}`).join(" "));
    else if (local === "style") el.setAttribute("style", cleanStyle(value, ctx));
    else if (local === "lang") el.setAttribute("lang", value);
    else if ((local === "type" && a.namespaceURI === OPS) || name === "epub:type") el.setAttribute("data-epub-type", value);
    else if (local.startsWith("data-")) el.setAttribute(`data-ec-${local.slice(5)}`, value);
    else if (ns === XHTML || ns === null) {
      if (tag === "a" && local === "href") {
        if (isExternal(value)) el.setAttribute("data-url", value.trim());
        else {
          const path = value.startsWith("#") ? ctx.base : resolve(ctx.base, value);
          if (path) el.setAttribute("data-link", `${path}#${fragmentOf(value)}`);
        }
      } else if (tag === "img" && local === "src") {
        const path = resolve(ctx.base, value);
        const url = path ? ctx.url(path) : "";
        if (url) el.setAttribute("src", url);
      } else if (HTML_ATTRS.has(local)) el.setAttribute(local, value);
    } else if (ns === SVG) {
      if (local === "href") {
        if (tag === "image") {
          const path = resolve(ctx.base, value);
          const url = path ? ctx.url(path) : "";
          if (url) el.setAttributeNS(XLINK, "xlink:href", url);
        }
      } else el.setAttribute(a.name, value);
    } else if (ns === MATHML) {
      if (local !== "href") el.setAttribute(a.name, value);
    }
  }
}

/** Resources a chapter uses: images and its style attributes' urls. */
function resourcesOf(doc: Document, base: string): string[] {
  const out = new Set<string>();
  for (const img of byTag(doc, "img")) {
    const p = resolve(base, img.getAttribute("src") ?? "");
    if (p) out.add(p);
  }
  for (const img of byTag(doc, "image")) {
    const p = resolve(base, img.getAttributeNS(XLINK, "href") ?? img.getAttribute("href") ?? "");
    if (p) out.add(p);
  }
  for (const el of Array.from(doc.querySelectorAll("[style]"))) {
    for (const [, , href] of (el.getAttribute("style") ?? "").matchAll(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi)) {
      const p = resolve(base, href);
      if (p) out.add(p);
    }
  }
  return [...out];
}

/** The chapter's body, cleaned, as nodes of this document. Runs on the parsed file, which loads nothing. */
function cleanBody(doc: Document, ctx: CleanContext, sheets: string[]): DocumentFragment {
  const body = doc.body ?? byTag(doc, "body")[0];
  const wrap = document.createElement("div");
  wrap.className = ["ep-body", ...sheets].join(" ");
  const frag = document.createDocumentFragment();
  frag.appendChild(wrap);
  if (!body) return frag;

  const walk = (el: Element) => {
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === Node.COMMENT_NODE || child.nodeType === Node.PROCESSING_INSTRUCTION_NODE) {
        child.remove();
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const c = child as Element;
      const tag = c.localName.toLowerCase();
      const ns = c.namespaceURI;
      if (DROP_TAGS.has(tag)) {
        c.remove();
        continue;
      }
      const known = ns === SVG || ns === MATHML || ((ns === XHTML || ns === null) && HTML_TAGS.has(tag));
      walk(c);
      if (!known) {
        // Unknown elements go, and what they hold stays.
        c.replaceWith(...Array.from(c.childNodes));
        continue;
      }
      cleanAttributes(c, ctx);
      // A picture from outside the book isn't loaded, so it isn't shown either.
      if (tag === "img" && !c.getAttribute("src")) c.remove();
    }
  };
  walk(body);
  // The body's own classes and style belong to the chapter.
  const bodyClasses = (body.getAttribute("class") ?? "").split(/\s+/).filter(Boolean).map((c) => `ec-${c}`);
  wrap.classList.add(...bodyClasses);
  for (const a of Array.from(body.attributes)) {
    if (a.localName === "type" && a.namespaceURI === OPS) wrap.setAttribute("data-epub-type", a.value);
    else if (a.localName.startsWith("data-")) wrap.setAttribute(`data-ec-${a.localName.slice(5)}`, a.value);
  }
  const style = body.getAttribute("style");
  if (style) wrap.setAttribute("style", cleanStyle(style, ctx));
  const lang = body.getAttribute("lang") ?? body.getAttribute("xml:lang") ?? doc.documentElement.getAttribute("lang") ?? doc.documentElement.getAttribute("xml:lang");
  if (lang) wrap.setAttribute("lang", lang);
  for (const n of Array.from(body.childNodes)) wrap.appendChild(document.importNode(n, true));
  return frag;
}

// --- Laying out pages ------------------------------------------------------------------------

/**
 * A page's structure: a sheet the size of the page, a clip the size of its text, and the chapter
 * flowing in columns behind it. `size` is the book's text size.
 */
export function pageElement(size = 1): { sheet: HTMLElement; flow: HTMLElement } {
  const { w, h } = frameOf(size);
  const sheet = document.createElement("div");
  sheet.className = "ep-sheet";
  sheet.style.width = `${PAGE.width}px`;
  sheet.style.height = `${PAGE.height}px`;
  const clip = document.createElement("div");
  clip.className = "ep-clip";
  // A raised number or a caption can stick out of its column a little: into the margin, not cut.
  Object.assign(clip.style, { left: `${PAGE.left}px`, top: `${PAGE.top - 8}px`, width: `${CW}px`, height: `${CH}px`, padding: "8px 0" });
  const flow = document.createElement("div");
  flow.className = "ep-flow ep-root epub-text";
  Object.assign(flow.style, { width: `${w}px`, height: `${h}px`, columnWidth: `${w}px`, columnGap: `${GAP}px` });
  flow.style.setProperty("--ep-w", `${w}px`);
  flow.style.setProperty("--ep-h", `${h}px`);
  clip.appendChild(flow);
  sheet.appendChild(clip);
  return { sheet, flow };
}

const columnOf = (left: number, flowLeft: number, step: number) => Math.max(0, Math.floor((left - flowLeft + GAP / 2) / step));

/** Text nodes of a laid-out chapter, in order. */
function textNodes(root: Node): Text[] {
  const out: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n as Text);
  return out;
}

/** The column of each character boundary in a text node, as runs [start, end, column]. `rects` are its lines'. */
function splitByColumn(node: Text, rects: DOMRectList, flowLeft: number, step: number, range: Range): [number, number, number][] {
  const len = node.length;
  if (!rects.length) return [];
  const first = columnOf(rects[0].left, flowLeft, step);
  const last = columnOf(rects[rects.length - 1].left, flowLeft, step);
  if (first === last) return [[0, len, first]];
  const colAt = (k: number, fallback: number) => {
    range.setStart(node, k);
    range.setEnd(node, k + 1);
    const r = range.getBoundingClientRect();
    return r.width || r.height ? columnOf(r.left, flowLeft, step) : fallback;
  };
  const out: [number, number, number][] = [];
  let start = 0;
  let col = colAt(0, first);
  while (start < len) {
    let lo = start;
    let hi = len - 1;
    if (colAt(hi, col) === col) {
      out.push([start, len, col]);
      break;
    }
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (colAt(mid, col) === col) lo = mid;
      else hi = mid;
    }
    out.push([start, hi, col]);
    start = hi;
    col = colAt(hi, col + 1);
  }
  return out;
}

/** Page text from runs, as the chat and search read it: whitespace collapsed, lines between blocks. */
function runsText(nodes: Text[], runs: Run[], map?: [number, number][]): string {
  let text = "";
  for (const r of runs) {
    const node = nodes[r.node];
    const pre = !!node.parentElement?.closest("pre");
    if (r.br && text && !text.endsWith("\n")) {
      text = text.replace(/ +$/, "");
      text += "\n";
      map?.push([-1, -1]);
    }
    const s = node.data;
    for (let k = r.start; k < r.end; k++) {
      let c = s[k];
      if (!pre && /\s/.test(c)) {
        if (!text || text.endsWith(" ") || text.endsWith("\n")) continue;
        c = " ";
      }
      text += c;
      map?.push([r.node, k]);
    }
  }
  return text.replace(/\s+$/, "");
}

/**
 * WebKit splits a table over pages differently when it lays it out again, and a new theme makes it
 * do that. Pages are filled again then, so they stay as they were measured.
 */
export const themeNow = () => document.documentElement.dataset.theme;
export function onTheme(f: () => void) {
  const seen = new MutationObserver(f);
  seen.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  return () => seen.disconnect();
}

const WIDE = "table,math";
/** How small the text of a wide table may get, for its size, and of a formula, which can't break. */
const SMALLEST = { table: 0.6, math: 0.4 };

function applyFit(el: HTMLElement | MathMLElement, fit: Fit) {
  el.style.setProperty("font-size", `${fit.px}px`, "important");
  el.classList.add("ep-fit");
  if (fit.tight) el.classList.add("ep-tight");
}

/** Makes what's wider than the page fit: past the page's edge it would be cut off. */
function fitWide(flow: HTMLElement, { w, step }: Frame): Fit[] {
  const start = flow.getBoundingClientRect().left;
  const range = document.createRange();
  /** The width it takes, over the width it has. */
  const over = (el: Element) => {
    let box = el.querySelector("tr")?.getClientRects()[0];
    if (el.localName === "math") {
      range.selectNodeContents(el);
      box = range.getBoundingClientRect();
    }
    if (!box?.width) return 0;
    return box.width / Math.max(1, start + columnOf(box.left, start, step) * step + w - box.left);
  };
  const wide = Array.from(flow.querySelectorAll<HTMLElement | MathMLElement>(WIDE))
    .map((el, i) => ({ el, i, by: over(el) }))
    .filter(({ el, by }) => by > 1.003 && !el.parentElement?.closest(WIDE));
  return wide.map(({ el, i, by }) => {
    const own = parseFloat(getComputedStyle(el).fontSize);
    const least = own * SMALLEST[el.localName === "math" ? "math" : "table"];
    const fit: Fit = { i, px: own, tight: false };
    // Without the least widths the book may ask of its columns, some already fit.
    applyFit(el, fit);
    by = over(el);
    // A table's padding doesn't shrink with its text, so it can take a few steps.
    for (let n = 0; n < 4 && by > 1.003 && fit.px > least; n++) {
      fit.px = Math.max(least, Math.floor((fit.px / by) * 10) / 10);
      applyFit(el, fit);
      by = over(el);
    }
    if (by > 1.003 && el.localName === "table") {
      fit.tight = true;
      applyFit(el, fit);
    }
    return fit;
  });
}

/**
 * Lays out one chapter in `flow` and returns its pages' runs, and where its ids land. `gaps`
 * collects the distances between lines of the same text, which paragraph spacing isn't part of.
 */
async function layOut(flow: HTMLElement, content: DocumentFragment, frame: Frame, gaps: number[]) {
  const { step, scale } = frame;
  flow.replaceChildren(content.cloneNode(true));
  const imgs = Array.from(flow.querySelectorAll("img"));
  await Promise.all(imgs.map((img) => img.decode().catch(() => {})));
  // Laying out starts loading the book's fonts; measure once they're in.
  void flow.offsetHeight;
  await document.fonts.ready;
  const fits = fitWide(flow, frame);
  const flowBox = flow.getBoundingClientRect();
  // As many pages as columns with something in them: text, or a picture or rule.
  let lastCol = 0;
  for (const el of Array.from(flow.querySelectorAll("img,svg,math,hr,table"))) {
    const r = el.getBoundingClientRect();
    if (r.width || r.height) lastCol = Math.max(lastCol, columnOf(r.left, flowBox.left, step));
  }

  const nodes = textNodes(flow);
  const runs: Run[][] = [];
  const range = document.createRange();
  let lastBlock: Element | null = null;
  nodes.forEach((node, i) => {
    const block = node.parentElement?.closest(BLOCK) ?? null;
    const br = block !== lastBlock || node.previousSibling?.nodeName.toLowerCase() === "br";
    lastBlock = block;
    range.selectNodeContents(node);
    const rects = range.getClientRects();
    for (let j = 1; j < rects.length; j++) {
      const d = rects[j].top - rects[j - 1].top;
      if (d > rects[j].height * 0.5) gaps.push(d);
    }
    splitByColumn(node, rects, flowBox.left, step, range).forEach(([start, endAt, col], j) => {
      // Whitespace between blocks doesn't make a page.
      if (!node.data.slice(start, endAt).trim() && !runs[col]) return;
      (runs[col] ??= []).push({ node: i, start, end: endAt, br: br && j === 0 });
      lastCol = Math.max(lastCol, col);
    });
  });
  const pages = lastCol + 1;
  for (let k = 0; k < pages; k++) runs[k] ??= [];

  const ids = new Map<string, { col: number; y: number }>();
  for (const el of Array.from(flow.querySelectorAll("[id]"))) {
    const r = el.getBoundingClientRect();
    ids.set(el.id, { col: Math.min(pages - 1, columnOf(r.left, flowBox.left, step)), y: ((r.top - flowBox.top) * scale + PAGE.top) / PAGE.height });
  }
  return { pages, nodes, runs, ids, fits };
}

/** The distance most others are close to: the text's line spacing, whatever headings and code do. */
function commonest(gaps: number[]): number {
  const bins = new Map<number, { n: number; sum: number }>();
  for (const g of gaps) {
    const key = Math.round(g);
    const bin = bins.get(key) ?? { n: 0, sum: 0 };
    bin.n++;
    bin.sum += g;
    bins.set(key, bin);
  }
  // Some engines put lines on whole pixels, which splits one spacing over two neighbours.
  let best = { n: 0, sum: 0 };
  for (const [key, bin] of bins) {
    const next = bins.get(key + 1) ?? { n: 0, sum: 0 };
    if (bin.n + next.n > best.n) best = { n: bin.n + next.n, sum: bin.sum + next.sum };
  }
  return best.n ? best.sum / best.n : 25.5;
}

// --- Reading the EPUB ------------------------------------------------------------------------

export async function loadEpub(data: Uint8Array, onProgress?: (done: number) => void): Promise<EpubBook> {
  const zip = Zip.open(data);
  const container = parseXml(await zip.text("META-INF/container.xml"));
  const opfPath = byTag(container, "rootfile")[0]?.getAttribute("full-path");
  if (!opfPath || !zip.has(opfPath)) throw new Error("This EPUB has no package file, so it can't be opened.");
  const opf = parseXml(await zip.text(opfPath));

  const scope = `epb${++books}`;
  const urls = new Map<string, string>();
  const mimes = new Map<string, string>();
  const manifest = new Map<string, { path: string; type: string; props: string }>();
  for (const item of byTag(opf, "item")) {
    const id = item.getAttribute("id");
    const href = item.getAttribute("href");
    if (!id || !href) continue;
    const path = resolve(opfPath, href);
    const type = item.getAttribute("media-type") ?? "";
    manifest.set(id, { path, type, props: item.getAttribute("properties") ?? "" });
    mimes.set(path, type);
  }

  // Resources the pages use, as blob URLs, read from the EPUB before a chapter is cleaned.
  const loading = new Map<string, Promise<void>>();
  const preload = (paths: string[]) =>
    Promise.all(
      paths.map((p) => {
        let got = loading.get(p);
        if (!got) {
          got = zip.has(p)
            ? zip.bytes(p).then(
                (bytes) => {
                  const ext = p.split(".").pop()?.toLowerCase() ?? "";
                  urls.set(p, URL.createObjectURL(new Blob([bytes as BlobPart], { type: mimes.get(p) || MIME[ext] || "application/octet-stream" })));
                },
                () => {},
              )
            : Promise.resolve();
          loading.set(p, got);
        }
        return got;
      }),
    );
  const url = (p: string) => urls.get(p) ?? "";

  const meta = byTag(opf, "metadata")[0] ?? opf.documentElement;
  const title = textOf(byTag(meta, "title")[0]);
  const author = byTag(meta, "creator").map(textOf).filter(Boolean).join(", ") || null;

  const spine = byTag(opf, "itemref")
    .map((r) => manifest.get(r.getAttribute("idref") ?? ""))
    .filter((m): m is { path: string; type: string; props: string } => !!m && zip.has(m.path) && /html|xml/.test(m.type || "xhtml"));
  if (!spine.length) throw new Error("This EPUB has no chapters to show.");

  // The book's stylesheets: each becomes `.ep-cssN`, reaching only chapters that use it.
  const style = document.createElement("style");
  style.dataset.epub = scope;
  document.head.appendChild(style);
  const families = new Map<string, string>();
  const sheets = new Map<string, string>();
  let cssText = "";
  let sheetCount = 0;
  const addSheet = async (key: string, text: string, base: string): Promise<string> => {
    const known = sheets.get(key);
    if (known) return known;
    const cls = `ep-css${books}-${++sheetCount}`;
    sheets.set(key, cls);
    const parsed = parseSheet(text);
    if (!parsed) return cls;
    const needs = new Set<string>();
    for (const [, , href] of text.matchAll(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi)) {
      const p = resolve(base, href);
      if (p) needs.add(p);
    }
    await preload([...needs]);
    for (const r of Array.from(parsed.cssRules)) {
      if (r instanceof CSSFontFaceRule) {
        const name = r.style.getPropertyValue("font-family").trim().replace(/^["']|["']$/g, "");
        if (name && !families.has(name.toLowerCase())) families.set(name.toLowerCase(), `${scope}-font-${families.size + 1}`);
      }
    }
    cssText += scopeRules(parsed.cssRules, `.${cls}`, base, { scope, families, url });
    return cls;
  };

  const sections: Section[] = [];
  for (const item of spine) {
    const doc = parseXml(await zip.text(item.path), item.type === "text/html" ? "text/html" : "application/xhtml+xml");
    const own: string[] = [];
    for (const link of byTag(doc, "link")) {
      if (!/stylesheet/i.test(link.getAttribute("rel") ?? "")) continue;
      const p = resolve(item.path, link.getAttribute("href") ?? "");
      if (p && zip.has(p)) own.push(await addSheet(p, await zip.text(p), p));
    }
    for (const [i, s] of byTag(doc, "style").entries()) own.push(await addSheet(`${item.path}#style${i}`, s.textContent ?? "", item.path));
    await preload(resourcesOf(doc, item.path));
    const content = cleanBody(doc, { scope, base: item.path, families, url }, own);
    sections.push({ path: item.path, content });
  }
  style.textContent = cssText;

  // Images get their size, so a page lays out the same before and after they load.
  for (const s of sections) {
    for (const img of Array.from(s.content.querySelectorAll("img"))) {
      if (img.getAttribute("width") || !img.src) continue;
      await img.decode().catch(() => {});
      if (img.naturalWidth) {
        img.setAttribute("width", String(img.naturalWidth));
        img.setAttribute("height", String(img.naturalHeight));
      }
    }
  }

  type Chapter = Awaited<ReturnType<typeof layOut>>;
  /** Lays out every chapter in turn, off screen; null when `cancelled` says so first. */
  const layBook = async (size: number, each: (si: number, chapter: Chapter, firstPage: number, flow: HTMLElement) => void, cancelled?: () => boolean): Promise<Laid | null> => {
    const frame = frameOf(size);
    const { sheet, flow } = pageElement(size);
    sheet.classList.add("ep-measure");
    document.body.appendChild(sheet);
    const laid: Laid = { size, frame, section: [], runs: [], first: [], fits: [], pitch: 0, starts: null };
    const gaps: number[] = [];
    try {
      for (const [si, s] of sections.entries()) {
        const chapter = await layOut(flow, s.content, frame, gaps);
        if (cancelled?.()) return null;
        const firstPage = laid.runs.length;
        laid.first.push(firstPage);
        laid.fits.push(chapter.fits);
        for (const runs of chapter.runs) {
          laid.runs.push(runs);
          laid.section.push(si);
        }
        each(si, chapter, firstPage, flow);
      }
    } finally {
      sheet.remove();
    }
    laid.pitch = commonest(gaps) * frame.scale;
    return laid;
  };

  // Lay out the book at its own text size, to number its pages and read their text.
  const texts: string[] = [];
  const anchors = new Map<string, Target>();
  const numbered = (await layBook(1, (si, chapter, page) => {
    const { path } = sections[si];
    anchors.set(`${path}#`, { page, x: null, y: null });
    for (const [id, at] of chapter.ids) {
      anchors.set(`${path}#${id.slice(scope.length + 1)}`, { page: page + at.col, x: null, y: Math.max(0, at.y) });
    }
    for (const runs of chapter.runs) texts.push(runsText(chapter.nodes, runs));
    onProgress?.((si + 1) / sections.length);
  }))!;

  const target = (href: string): Target | null => {
    const [path, frag = ""] = href.split(/#(.*)/s);
    return anchors.get(`${path}#${frag}`) ?? anchors.get(`${path}#`) ?? null;
  };

  // The table of contents: EPUB 3's nav document, or EPUB 2's NCX.
  const toc: OutlineEntry[] = [];
  const navItem = [...manifest.values()].find((m) => /\bnav\b/.test(m.props));
  if (navItem && zip.has(navItem.path)) {
    const nav = parseXml(await zip.text(navItem.path), "application/xhtml+xml");
    const navs = byTag(nav, "nav");
    const tocNav = navs.find((n) => (n.getAttributeNS(OPS, "type") ?? n.getAttribute("epub:type") ?? "").includes("toc")) ?? navs[0];
    const walk = (ol: Element, level: number) => {
      for (const li of Array.from(ol.children).filter((c) => c.localName === "li")) {
        const a = Array.from(li.children).find((c) => c.localName === "a" || c.localName === "span");
        const label = textOf(a);
        const href = a?.getAttribute("href");
        if (label) {
          const t = href ? target(`${resolve(navItem.path, href)}#${fragmentOf(href)}`) : null;
          toc.push({ title: label, level, pageIndex: t?.page ?? null });
        }
        const sub = Array.from(li.children).find((c) => c.localName === "ol");
        if (sub) walk(sub, level + 1);
      }
    };
    const ol = tocNav && Array.from(tocNav.children).find((c) => c.localName === "ol");
    if (ol) walk(ol, 1);
  }
  if (!toc.length) {
    const ncxId = byTag(opf, "spine")[0]?.getAttribute("toc");
    const ncx = (ncxId && manifest.get(ncxId)) || [...manifest.values()].find((m) => m.type === "application/x-dtbncx+xml");
    if (ncx && zip.has(ncx.path)) {
      const doc = parseXml(await zip.text(ncx.path));
      const walk = (parent: Element, level: number) => {
        for (const point of Array.from(parent.children).filter((c) => c.localName === "navPoint")) {
          const label = textOf(byTag(point, "text")[0]);
          const src = byTag(point, "content")[0]?.getAttribute("src");
          if (label) {
            const t = src ? target(`${resolve(ncx.path, src)}#${fragmentOf(src)}`) : null;
            toc.push({ title: label, level, pageIndex: t?.page ?? null });
          }
          walk(point, level + 1);
        }
      };
      const map = byTag(doc, "navMap")[0];
      if (map) walk(map, 1);
    }
  }

  // The cover: the image marked as one in EPUB 3, or named by EPUB 2's cover meta.
  const coverId = byTag(meta, "meta").find((m) => m.getAttribute("name") === "cover")?.getAttribute("content");
  const coverItem = [...manifest.values()].find((m) => /\bcover-image\b/.test(m.props)) ?? (coverId ? manifest.get(coverId) : undefined);
  let cover: Blob | null = null;
  if (coverItem && zip.has(coverItem.path) && coverItem.type.startsWith("image/")) {
    cover = new Blob([(await zip.bytes(coverItem.path)) as BlobPart], { type: coverItem.type });
  }

  /** A chapter's own copy, as this layout has it. */
  const chapterOf = (laid: Laid, si: number): Node => {
    const copy = sections[si].content.cloneNode(true) as DocumentFragment;
    if (laid.fits[si].length) {
      const all = copy.querySelectorAll<HTMLElement | MathMLElement>(WIDE);
      for (const f of laid.fits[si]) applyFit(all[f.i], f);
    }
    return copy;
  };

  // Finding where text sits needs its chapter laid out again. The last one is kept, for the
  // numbered pages and for the ones shown at another size.
  const holder = () => {
    let el: HTMLElement | null = null;
    let theme = themeNow();
    let of: Laid | null = null;
    let section = -1;
    let nodes: Text[] = [];
    let flow!: HTMLElement;
    return {
      put(laid: Laid, si: number) {
        if (of !== laid) {
          el?.remove();
          const made = pageElement(laid.size);
          el = made.sheet;
          flow = made.flow;
          el.classList.add("ep-measure");
          document.body.appendChild(el);
          of = laid;
          section = -1;
        }
        if (section !== si || theme !== themeNow()) {
          theme = themeNow();
          flow.replaceChildren(chapterOf(laid, si));
          nodes = textNodes(flow);
          section = si;
        }
        return { nodes, box: flow.getBoundingClientRect() };
      },
      remove: () => el?.remove(),
    };
  };
  const own = holder();
  const other = holder();
  const put = (laid: Laid, si: number) => (laid === numbered ? own : other).put(laid, si);
  const range = document.createRange();

  const pagesIn = (laid: Laid, si: number) => (laid.first[si + 1] ?? laid.runs.length) - laid.first[si];

  /** A box of a laid-out chapter, on its page. */
  const onPage = (laid: Laid, si: number, r: DOMRect, box: DOMRect): Rect => {
    const { step, scale } = laid.frame;
    const col = Math.min(pagesIn(laid, si) - 1, columnOf(r.left, box.left, step));
    return {
      p: laid.first[si] + col,
      x: ((r.left - box.left - col * step) * scale + PAGE.left) / PAGE.width,
      y: ((r.top - box.top) * scale + PAGE.top) / PAGE.height,
      w: (r.width * scale) / PAGE.width,
      h: (r.height * scale) / PAGE.height,
    };
  };
  const charBox = (node: Text, k: number) => {
    range.setStart(node, k);
    range.setEnd(node, k + 1);
    return range.getBoundingClientRect();
  };
  /** The first character of a page's text that isn't a space. */
  const firstOf = (nodes: Text[], runs: Run[]): { node: number; k: number } | null => {
    for (const r of runs) {
      const at = nodes[r.node].data.slice(r.start, r.end).search(/\S/);
      if (at >= 0) return { node: r.node, k: r.start + at };
    }
    return null;
  };

  const charAt = (laid: Laid, index: number, y: number): Char | null => {
    const section = laid.section[index];
    if (section === undefined) return null;
    const { nodes, box } = put(laid, section);
    for (const r of laid.runs[index]) {
      const node = nodes[r.node];
      range.setStart(node, r.start);
      range.setEnd(node, r.end);
      const lines = Array.from(range.getClientRects());
      if (!lines.some((l) => l.height && onPage(laid, section, l, box).y + (l.height * laid.frame.scale) / PAGE.height > y)) continue;
      for (let k = r.start; k < r.end; k++) {
        if (/\s/.test(node.data[k])) continue;
        const at = onPage(laid, section, charBox(node, k), box);
        if (at.p === index && at.y + at.h > y) return { section, node: r.node, k };
      }
    }
    // Nothing further down the page: the next one's text.
    for (let q = index + 1; laid.section[q] === section; q++) {
      const at = firstOf(nodes, laid.runs[q]);
      if (at) return { section, ...at };
    }
    return null;
  };
  const spotOf = (laid: Laid, c: Char): Spot => {
    const { nodes, box } = put(laid, c.section);
    const at = onPage(laid, c.section, charBox(nodes[c.node], c.k), box);
    return { index: at.p, y: at.y };
  };

  /** The text inside boxes: in each chapter, from the first character in them to the last. */
  const within = (from: Laid, rects: Rect[]): Span[] => {
    const out: Span[] = [];
    for (const section of new Set(rects.map((r) => from.section[r.p]))) {
      if (section === undefined) continue;
      const { nodes, box } = put(from, section);
      let first: { node: number; k: number } | null = null;
      let last: { node: number; k: number } | null = null;
      for (const page of new Set(rects.map((r) => r.p))) {
        if (from.section[page] !== section) continue;
        const on = rects.filter((r) => r.p === page);
        for (const r of from.runs[page]) {
          const node = nodes[r.node];
          range.setStart(node, r.start);
          range.setEnd(node, r.end);
          const near = Array.from(range.getClientRects()).some((l) => {
            const b = onPage(from, section, l, box);
            return on.some((o) => b.x < o.x + o.w && b.x + b.w > o.x && b.y < o.y + o.h && b.y + b.h > o.y);
          });
          if (!near) continue;
          for (let k = r.start; k < r.end; k++) {
            if (/\s/.test(node.data[k])) continue;
            const b = onPage(from, section, charBox(node, k), box);
            const [x, y] = [b.x + b.w / 2, b.y + b.h / 2];
            if (!on.some((o) => x >= o.x && x <= o.x + o.w && y >= o.y && y <= o.y + o.h)) continue;
            const at = { node: r.node, k };
            if (!first || at.node < first.node || (at.node === first.node && k < first.k)) first = at;
            if (!last || at.node > last.node || (at.node === last.node && k > last.k)) last = at;
          }
        }
      }
      if (first && last) out.push({ section, first, last });
    }
    return out;
  };

  /** The same text's boxes on another layout's pages. */
  const carry = (from: Laid, to: Laid, rects: Rect[]): Rect[] => within(from, rects).flatMap((s) => boxesBetween(to, s.section, s.first, s.last));

  /** Where a numbered page's text comes from, letter by letter, without its spaces. */
  const letters = (page: number): { text: string; at: { node: number; k: number }[] } => {
    const { nodes } = put(numbered, numbered.section[page]);
    const at: { node: number; k: number }[] = [];
    let text = "";
    for (const r of numbered.runs[page]) {
      for (let k = r.start; k < r.end; k++) {
        const c = nodes[r.node].data[k];
        if (/\s/.test(c)) continue;
        text += c;
        at.push({ node: r.node, k });
      }
    }
    return { text, at };
  };

  /** Boxes around a stretch of a chapter's text, one per line. */
  const boxesBetween = (laid: Laid, section: number, first: { node: number; k: number }, last: { node: number; k: number }): Rect[] => {
    const { nodes, box } = put(laid, section);
    const byColumn = new Map<number, DOMRect[]>();
    for (let i = first.node; i <= last.node; i++) {
      range.setStart(nodes[i], i === first.node ? first.k : 0);
      range.setEnd(nodes[i], i === last.node ? last.k + 1 : nodes[i].length);
      for (const r of Array.from(range.getClientRects())) {
        if (r.width < 0.5 || r.height < 0.5) continue;
        const col = columnOf(r.left, box.left, laid.frame.step);
        const list = byColumn.get(col) ?? [];
        list.push(r);
        byColumn.set(col, list);
      }
    }
    return [...byColumn].sort((a, b) => a[0] - b[0]).flatMap(([, rects]) => mergeLines(rects).map((r) => onPage(laid, section, r, box)));
  };

  /** The numbered pages' text without its spaces, for `relocate`. */
  const bares: string[] = [];

  // A page with many matches maps its text once.
  let mappedPage = -1;
  let map: [number, number][] = [];

  const shared = {
    title,
    author,
    texts,
    toc,
    cover,
    target,
    textAt(href: string) {
      const [path, frag = ""] = href.split(/#(.*)/s);
      const s = sections.find((x) => x.path === path);
      if (!s || !frag) return "";
      const el = s.content.querySelector(`[id="${CSS.escape(`${scope}-${frag}`)}"]`);
      const block = el?.closest(BLOCK.replace(",body", "")) ?? el;
      const text = (block?.textContent ?? "").replace(/\s+/g, " ").trim();
      return text.length > 700 ? `${text.slice(0, 697)}…` : text;
    },
    dispose() {
      style.remove();
      own.remove();
      other.remove();
      for (const u of urls.values()) URL.revokeObjectURL(u);
    },
    resize,
    layout: `${texts.length}-${texts.reduce((h, t) => (Math.imul(h, 31) + t.length) | 0, 7) >>> 0}`,
    relocate(text: string, rects: Rect[], pagesThen: number) {
      const needle = text.replace(/\s+/g, "");
      if (!needle || !rects.length) return null;
      const there = within(numbered, rects.filter((r) => r.p < texts.length));
      if (there.length === 1) {
        const { nodes } = put(numbered, there[0].section);
        const { first, last } = there[0];
        let now = "";
        for (let i = first.node; i <= last.node; i++) now += nodes[i].data.slice(i === first.node ? first.k : 0, i === last.node ? last.k + 1 : undefined);
        if (now.replace(/\s+/g, "") === needle) return null;
      }
      // The nearest place that says the same, to about where it should be by now.
      const expected = ((rects[0].p + rects[0].y) * texts.length) / (pagesThen || texts.length);
      const bare = (p: number) => (bares[p] ??= texts[p].replace(/\s+/g, ""));
      let best: { page: number; at: number; off: number } | null = null;
      for (let p = 0; p < texts.length; p++) {
        const own = bare(p);
        // It may run over the page's end, but not the chapter's.
        let all = own;
        for (let q = p + 1; numbered.section[q] === numbered.section[p] && all.length < own.length + needle.length; q++) all += bare(q);
        for (let at = all.indexOf(needle); at >= 0 && at < own.length; at = all.indexOf(needle, at + 1)) {
          const off = Math.abs(p + at / own.length - expected);
          if (!best || off < best.off) best = { page: p, at, off };
        }
      }
      if (!best) return null;
      const section = numbered.section[best.page];
      const from: { node: number; k: number }[] = [];
      for (let p = best.page; numbered.section[p] === section && from.length < best.at + needle.length; p++) from.push(...letters(p).at);
      const first = from[best.at];
      const last = from[best.at + needle.length - 1];
      return first && last ? boxesBetween(numbered, section, first, last) : null;
    },
  };

  /** The book as one of its layouts shows it. */
  const bookAt = (laid: Laid): EpubBook => {
    const { starts, frame } = laid;
    const shown = new WeakMap<Rect[], Rect[]>();
    return {
      ...shared,
      size: laid.size,
      pages: laid.runs.length,
      pitch: laid.pitch,
      fill(flow, index) {
        const si = laid.section[index];
        if (si === undefined) return;
        flow.replaceChildren(chapterOf(laid, si));
        flow.style.transformOrigin = "0 0";
        flow.style.transform = `scale(${frame.scale}) translateX(${-(index - laid.first[si]) * frame.step}px)`;
      },
      find(page, start, end) {
        const section = numbered.section[page];
        if (section === undefined) return { page: 0, boxes: [] };
        const { nodes, box } = put(laid, section);
        if (mappedPage !== page) {
          map = [];
          runsText(nodes, numbered.runs[page], map);
          mappedPage = page;
        }
        const out: Rect[] = [];
        // Chars of one node form one range; a match across nodes gets one range per node.
        let k = start;
        while (k < end) {
          while (k < end && map[k]?.[0] === -1) k++;
          if (k >= end || !map[k]) break;
          const [node, from] = map[k];
          let last = k;
          while (last + 1 < end && map[last + 1]?.[0] === node) last++;
          range.setStart(nodes[node], from);
          range.setEnd(nodes[node], map[last][1] + 1);
          for (const r of Array.from(range.getClientRects())) if (r.width >= 0.5 && r.height >= 0.5) out.push(onPage(laid, section, r, box));
          k = last + 1;
        }
        // A match over the end of a shown page is marked where it starts.
        const at = out[0]?.p ?? bookAtPage(page);
        return { page: at, boxes: out.filter((r) => r.p === at).map(({ x, y, w, h }) => ({ x, y, w, h })) };
      },
      show(page, y) {
        if (!starts) return { index: page, y: y ?? 0 };
        const c = y == null ? null : charAt(numbered, page, y);
        return c ? spotOf(laid, c) : (starts[page] ?? { index: 0, y: 0 });
      },
      numberOf(index, y) {
        if (!starts) return index;
        let lo = 0;
        let hi = starts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          const s = starts[mid];
          if (s.index < index || (s.index === index && s.y <= y)) lo = mid;
          else hi = mid - 1;
        }
        return lo;
      },
      toShown(rects) {
        if (!starts) return rects;
        let got = shown.get(rects);
        if (!got) shown.set(rects, (got = carry(numbered, laid, rects)));
        return got;
      },
      toNumbered: (rects) => (starts ? carry(laid, numbered, rects) : rects),
      charAt: (index, y) => charAt(laid, index, y),
      spotOf: (c) => spotOf(laid, c),
    };
    function bookAtPage(page: number) {
      return starts ? (starts[page]?.index ?? 0) : page;
    }
  };

  const book = bookAt(numbered);
  const sizes = new Map<number, EpubBook>([[1, book]]);

  async function resize(size: number, cancelled?: () => boolean): Promise<EpubBook | null> {
    const known = sizes.get(size);
    if (known) return known;
    const starts: Spot[] = [];
    const laid = await layBook(
      size,
      (si, chapter, firstPage, flow) => {
        const { step, scale } = frameOf(size);
        const box = flow.getBoundingClientRect();
        const spot = (r: DOMRect, y: number): Spot => ({
          index: firstPage + Math.min(chapter.pages - 1, columnOf(r.left, box.left, step)),
          y: ((y - box.top) * scale + PAGE.top) / PAGE.height,
        });
        // Where each numbered page's text starts. One with only a picture starts after the text before it.
        let end: Spot = { index: firstPage, y: 0 };
        for (let p = numbered.first[si], n = p + pagesIn(numbered, si); p < n; p++) {
          const runs = numbered.runs[p];
          const first = p === numbered.first[si] ? null : firstOf(chapter.nodes, runs);
          const top = first && charBox(chapter.nodes[first.node], first.k);
          starts.push(top ? spot(top, top.top) : end);
          const lastRun = runs[runs.length - 1];
          if (lastRun) {
            const r = charBox(chapter.nodes[lastRun.node], lastRun.end - 1);
            if (r.height) end = spot(r, r.bottom);
          }
        }
      },
      cancelled,
    );
    if (!laid) return null;
    laid.starts = starts;
    const at = bookAt(laid);
    sizes.set(size, at);
    return at;
  }

  return book;
}

/** Is this an EPUB (a ZIP that says so), rather than a PDF? */
export function looksLikeEpub(data: Uint8Array): boolean {
  if (data[0] !== 0x50 || data[1] !== 0x4b) return false;
  const head = new TextDecoder().decode(data.subarray(0, 200));
  return head.includes("mimetypeapplication/epub+zip") || !head.includes("%PDF");
}
