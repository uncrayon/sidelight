import { Zip } from "./zip";
import type { OutlineEntry } from "./document";
import type { Box } from "./geometry";

/**
 * EPUB books, laid out as pages of a fixed size, so everything made for PDF pages works for
 * them too: page numbers, highlights, search, the chat's citations. Each chapter flows into
 * CSS columns one page wide; a page shows one column. The layout only depends on the book and
 * the fonts on this computer, so a page keeps its number between visits.
 *
 * The book's XHTML is cleaned before it touches the page: no scripts, forms, frames, outside
 * resources or event handlers, and its CSS only reaches its own pages.
 */

/** A page at scale 1, in CSS pixels, and its margins. */
export const PAGE = { width: 560, height: 800, left: 56, top: 60, right: 56, bottom: 68 };
const CW = PAGE.width - PAGE.left - PAGE.right;
const CH = PAGE.height - PAGE.top - PAGE.bottom;
const GAP = 48;
const STEP = CW + GAP;

interface Section {
  /** The XHTML file's path in the EPUB. */
  path: string;
  content: DocumentFragment;
  firstPage: number;
  pages: number;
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

export interface EpubBook {
  title: string | null;
  author: string | null;
  pages: number;
  texts: string[];
  toc: OutlineEntry[];
  cover: Blob | null;
  /** Puts page `index` into `flow`, an element made by `pageElement`. */
  fill(flow: HTMLElement, index: number): void;
  /** Where an internal link goes. `href` is the link's `data-link`. */
  target(href: string): Target | null;
  /** The text a link points at, such as a footnote, for its preview. */
  textAt(href: string): string;
  /** Boxes, as fractions of the page, around page text from `start` to `end` (in `texts[page]`). */
  boxes(page: number, start: number, end: number): Box[];
  dispose(): void;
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

/** Px for viewport units, against the page, so a window's size can't change the layout. */
function fixUnits(css: string): string {
  return css
    .replace(/(-?\d*\.?\d+)(d|s|l)?(vh|vw|vmin|vmax)\b/g, (_, n: string, _k, unit: string) => {
      const base = unit === "vh" ? CH : unit === "vw" ? CW : unit === "vmin" ? Math.min(CW, CH) : Math.max(CW, CH);
      return `${((Number(n) * base) / 100).toFixed(2)}px`;
    })
    .replace(/position\s*:\s*(fixed|sticky)/gi, "position: static");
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

/** Renames classes and ids in a selector, outside attribute brackets and strings. */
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
    else if (c === "[") depth++;
    else if (c === "]") depth--;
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
  const style = body.getAttribute("style");
  if (style) wrap.setAttribute("style", cleanStyle(style, ctx));
  const lang = body.getAttribute("lang") ?? body.getAttribute("xml:lang") ?? doc.documentElement.getAttribute("lang") ?? doc.documentElement.getAttribute("xml:lang");
  if (lang) wrap.setAttribute("lang", lang);
  for (const n of Array.from(body.childNodes)) wrap.appendChild(document.importNode(n, true));
  return frag;
}

// --- Laying out pages ------------------------------------------------------------------------

/** A page's structure: a sheet the size of the page, a clip the size of its text, and the chapter flowing in columns behind it. */
export function pageElement(): { sheet: HTMLElement; flow: HTMLElement } {
  const sheet = document.createElement("div");
  sheet.className = "ep-sheet";
  sheet.style.width = `${PAGE.width}px`;
  sheet.style.height = `${PAGE.height}px`;
  const clip = document.createElement("div");
  clip.className = "ep-clip";
  Object.assign(clip.style, { left: `${PAGE.left}px`, top: `${PAGE.top}px`, width: `${CW}px`, height: `${CH}px` });
  const flow = document.createElement("div");
  flow.className = "ep-flow ep-root epub-text";
  Object.assign(flow.style, { width: `${CW}px`, height: `${CH}px`, columnWidth: `${CW}px`, columnGap: `${GAP}px` });
  clip.appendChild(flow);
  sheet.appendChild(clip);
  return { sheet, flow };
}

const columnOf = (left: number, flowLeft: number) => Math.max(0, Math.floor((left - flowLeft + GAP / 2) / STEP));

/** Text nodes of a laid-out chapter, in order. */
function textNodes(root: Node): Text[] {
  const out: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n as Text);
  return out;
}

/** The column of each character boundary in a text node, as runs [start, end, column]. */
function splitByColumn(node: Text, flowLeft: number, range: Range): [number, number, number][] {
  const len = node.length;
  range.selectNodeContents(node);
  const rects = range.getClientRects();
  if (!rects.length) return [];
  const first = columnOf(rects[0].left, flowLeft);
  const last = columnOf(rects[rects.length - 1].left, flowLeft);
  if (first === last) return [[0, len, first]];
  const colAt = (k: number, fallback: number) => {
    range.setStart(node, k);
    range.setEnd(node, k + 1);
    const r = range.getBoundingClientRect();
    return r.width || r.height ? columnOf(r.left, flowLeft) : fallback;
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

/** Lays out one chapter in `flow` and returns its pages' runs, and where its ids land. */
async function layOut(flow: HTMLElement, content: DocumentFragment) {
  flow.replaceChildren(content.cloneNode(true));
  const imgs = Array.from(flow.querySelectorAll("img"));
  await Promise.all(imgs.map((img) => img.decode().catch(() => {})));
  // Laying out starts loading the book's fonts; measure once they're in.
  void flow.offsetHeight;
  await document.fonts.ready;
  const flowBox = flow.getBoundingClientRect();
  // As many pages as columns with something in them: text, or a picture or rule.
  let lastCol = 0;
  for (const el of Array.from(flow.querySelectorAll("img,svg,math,hr,table"))) {
    const r = el.getBoundingClientRect();
    if (r.width || r.height) lastCol = Math.max(lastCol, columnOf(r.left, flowBox.left));
  }

  const nodes = textNodes(flow);
  const runs: Run[][] = [];
  const range = document.createRange();
  let lastBlock: Element | null = null;
  nodes.forEach((node, i) => {
    const block = node.parentElement?.closest(BLOCK) ?? null;
    const br = block !== lastBlock || node.previousSibling?.nodeName.toLowerCase() === "br";
    lastBlock = block;
    splitByColumn(node, flowBox.left, range).forEach(([start, endAt, col], j) => {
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
    ids.set(el.id, { col: Math.min(pages - 1, columnOf(r.left, flowBox.left)), y: (r.top - flowBox.top + PAGE.top) / PAGE.height });
  }
  return { pages, nodes, runs, ids };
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
    sections.push({ path: item.path, content, firstPage: 0, pages: 1 });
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

  // Lay out every chapter once, off screen, to count its pages and read their text.
  const measure = pageElement();
  measure.sheet.classList.add("ep-measure");
  document.body.appendChild(measure.sheet);
  const texts: string[] = [];
  const pageRuns: Run[][] = [];
  const pageSection: number[] = [];
  const anchors = new Map<string, Target>();
  let page = 0;
  try {
    for (const [si, s] of sections.entries()) {
      const laid = await layOut(measure.flow, s.content);
      s.firstPage = page;
      s.pages = laid.pages;
      anchors.set(`${s.path}#`, { page, x: null, y: null });
      for (const [id, at] of laid.ids) {
        anchors.set(`${s.path}#${id.slice(scope.length + 1)}`, { page: page + at.col, x: null, y: Math.max(0, at.y) });
      }
      for (let k = 0; k < laid.pages; k++) {
        texts.push(runsText(laid.nodes, laid.runs[k]));
        pageRuns.push(laid.runs[k]);
        pageSection.push(si);
      }
      page += laid.pages;
      onProgress?.((si + 1) / sections.length);
    }
  } finally {
    measure.flow.replaceChildren();
  }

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

  // Search boxes need the chapter laid out again; the last one is kept.
  let laidSection = -1;
  let laidNodes: Text[] = [];
  let laidPage = -1;
  let laidMap: [number, number][] = [];
  const holder = pageElement();
  holder.sheet.classList.add("ep-measure");

  return {
    title,
    author,
    pages: page,
    texts,
    toc,
    cover,
    fill(flow, index) {
      const s = sections[pageSection[index]];
      if (!s) return;
      flow.replaceChildren(s.content.cloneNode(true));
      flow.style.transform = `translateX(${-(index - s.firstPage) * STEP}px)`;
    },
    target,
    textAt(href) {
      const [path, frag = ""] = href.split(/#(.*)/s);
      const s = sections.find((x) => x.path === path);
      if (!s || !frag) return "";
      const el = s.content.querySelector(`[id="${CSS.escape(`${scope}-${frag}`)}"]`);
      const block = el?.closest(BLOCK.replace(",body", "")) ?? el;
      const text = (block?.textContent ?? "").replace(/\s+/g, " ").trim();
      return text.length > 700 ? `${text.slice(0, 697)}…` : text;
    },
    boxes(index, start, end) {
      const si = pageSection[index];
      const s = sections[si];
      if (!s) return [];
      if (laidSection !== si) {
        if (!holder.sheet.isConnected) document.body.appendChild(holder.sheet);
        holder.flow.replaceChildren(s.content.cloneNode(true));
        laidSection = si;
        laidNodes = textNodes(holder.flow);
        laidPage = -1;
      }
      // A page with many matches maps its text once.
      if (laidPage !== index) {
        laidMap = [];
        runsText(laidNodes, pageRuns[index], laidMap);
        laidPage = index;
      }
      const map = laidMap;
      const flowBox = holder.flow.getBoundingClientRect();
      const col = index - s.firstPage;
      const range = document.createRange();
      const out: Box[] = [];
      // Chars of one node form one range; a match across nodes gets one range per node.
      let k = start;
      while (k < end) {
        while (k < end && map[k]?.[0] === -1) k++;
        if (k >= end || !map[k]) break;
        const [node, from] = map[k];
        let last = k;
        while (last + 1 < end && map[last + 1]?.[0] === node) last++;
        range.setStart(laidNodes[node], from);
        range.setEnd(laidNodes[node], map[last][1] + 1);
        for (const r of Array.from(range.getClientRects())) {
          if (r.width < 0.5 || r.height < 0.5) continue;
          out.push({
            x: (r.left - flowBox.left - col * STEP + PAGE.left) / PAGE.width,
            y: (r.top - flowBox.top + PAGE.top) / PAGE.height,
            w: r.width / PAGE.width,
            h: r.height / PAGE.height,
          });
        }
        k = last + 1;
      }
      return out;
    },
    dispose() {
      style.remove();
      measure.sheet.remove();
      holder.sheet.remove();
      for (const u of urls.values()) URL.revokeObjectURL(u);
    },
  };
}

/** Is this an EPUB (a ZIP that says so), rather than a PDF? */
export function looksLikeEpub(data: Uint8Array): boolean {
  if (data[0] !== 0x50 || data[1] !== 0x4b) return false;
  const head = new TextDecoder().decode(data.subarray(0, 200));
  return head.includes("mimetypeapplication/epub+zip") || !head.includes("%PDF");
}
