import { cpSync, createReadStream, statSync } from "node:fs";
import { extname, join, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const host = process.env.TAURI_DEV_HOST;

/**
 * pdf.js loads some files at runtime: WebAssembly image decoders (JBIG2 scans, JPEG 2000,
 * colour profiles), CJK character maps and the 14 standard fonts. This serves them at
 * /pdfjs/ in development and copies them into the build. QuickJS is left out: it runs
 * scripts embedded in PDFs, which the reader never enables.
 */
function pdfjsAssets(): Plugin {
  const root = fileURLToPath(new URL("./node_modules/pdfjs-dist/", import.meta.url));
  const dirs = ["wasm", "cmaps", "standard_fonts", "iccs"];
  const wanted = (path: string) => !path.includes("quickjs");
  const types: Record<string, string> = { ".wasm": "application/wasm", ".js": "text/javascript" };
  let outDir = "dist";

  return {
    name: "pdfjs-assets",
    configResolved(config) {
      outDir = join(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use("/pdfjs", (req, res, next) => {
        const [dir, ...rest] = decodeURIComponent((req.url ?? "").split("?")[0]).split("/").filter(Boolean);
        if (!dirs.includes(dir)) return next();
        const file = join(root, dir, ...rest);
        if (!file.startsWith(join(root, dir) + sep) || !wanted(file)) return next();
        try {
          if (!statSync(file).isFile()) return next();
        } catch {
          return next();
        }
        res.setHeader("Content-Type", types[extname(file)] ?? "application/octet-stream");
        createReadStream(file).pipe(res);
      });
    },
    writeBundle() {
      for (const dir of dirs) {
        cpSync(join(root, dir), join(outDir, "pdfjs", dir), { recursive: true, filter: wanted });
      }
    },
  };
}

/**
 * Safari before 16.4 can't parse a regex lookbehind, and one anywhere in the bundle stops every
 * script, leaving an empty window on older Macs. GFM's autolink literals use four. This moves each
 * into its callback: mdast-util-find-and-replace resumes one character later when a callback
 * returns false, just as the regex would after a failed lookbehind. The build then fails if any
 * lookbehind is left, so a dependency that adds one is caught here rather than on someone's Mac.
 */
function noLookbehind(): Plugin {
  // Each regex's start as written in the module, the same without the lookbehind, and the text
  // before a match that the lookbehind ruled out.
  const rules: { from: string; to: string; before: RegExp; callback: string }[] = [
    { from: String.raw`/(?<![\da-z])(https?`, to: "/(https?", before: /[\da-z]$/i, callback: "findUrl" },
    { from: String.raw`/(?<![\w+\-.@])xmpp:`, to: "/xmpp:", before: /[\w+\-.@]$/, callback: "findXmpp" },
    { from: String.raw`/(?<![\w+\-.@])mailto:`, to: "/mailto:", before: /[\w+\-.@]$/, callback: "findMailto" },
    {
      from: String.raw`/(?<![\w+\-.]|(?:^|[^\d@A-Za-z])(?:mailto|xmpp):)(`,
      to: "/(",
      before: /[\w+\-.]$|(?:^|[^\d@A-Za-z])(?:mailto|xmpp):$/,
      callback: "findEmail",
    },
  ];
  return {
    name: "no-lookbehind",
    apply: "build",
    transform(code, id) {
      if (!id.replaceAll("\\", "/").includes("/mdast-util-gfm-autolink-literal/lib/index.js")) return;
      for (const { from, to, before, callback } of rules) {
        const use = new RegExp(String.raw`,\s*${callback}\s*\]`);
        if (code.split(from).length !== 2 || !use.test(code))
          this.error(`mdast-util-gfm-autolink-literal changed: update noLookbehind for ${callback}`);
        code = code.replace(from, () => to).replace(use, () => `, notAfter(${before}, ${callback})]`);
      }
      return `${code}
function notAfter(before, find) {
  return (...args) => {
    const match = args[args.length - 1];
    return before.test(match.input.slice(0, match.index)) ? false : find(...args);
  };
}
`;
    },
    generateBundle(_, bundle) {
      for (const file of Object.values(bundle))
        if (file.type === "chunk" && /\(\?<[=!]/.test(file.code))
          this.error(`${file.fileName} has a regex lookbehind, which stops the app on Safari before 16.4`);
    },
  };
}

/**
 * Two changes to textglide, so that it tells a page's columns apart in every engine:
 *
 * - It measures a line with the browser's stand-in font, whose line height adds 11% in Chrome and up
 *   to 43% in WebKitGTK, and its limits grow with it. The span around the text is one font size
 *   tall everywhere.
 * - It takes the space between two columns for one only from about 10.4pt on, and LaTeX's article
 *   class leaves 10pt on Letter paper. The limit becomes about 8pt, still well over the space
 *   between words.
 *
 * Without them such pages were read straight across, both columns mixed.
 */
function textglideColumns(): Plugin {
  const limit = "Math.max(medianEm * 1.05, 0.012)";
  const changes: Record<string, [from: string, to: string][]> = {
    "domMeasure.js": [
      ["const box = rangeBox.width > 0 && rangeBox.height > 0 ?", "const box = data !== element.textContent && rangeBox.width > 0 && rangeBox.height > 0 ?"],
    ],
    "layout.js": [
      ["Math.max(medianEm * 1.35, 0.016)", limit],
      ["Math.max(medianEm * 1.4, 0.016)", limit],
      // Letters this far apart have a space between them: as before, now that lines measure less.
      ["Math.max(medianEm * 0.1, em * 0.11)", "Math.max(medianEm * 0.112, em * 0.125)"],
    ],
  };
  return {
    name: "textglide-columns",
    transform(code, id) {
      const file = /\/textglide\/dist\/(\w+\.js)/.exec(id.replaceAll("\\", "/"))?.[1];
      for (const [from, to] of changes[file ?? ""] ?? []) {
        if (code.split(from).length !== 2) this.error(`textglide's ${file} changed: see if it still needs textglideColumns`);
        code = code.replace(from, to);
      }
      return code;
    },
  };
}

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), pdfjsAssets(), noLookbehind(), textglideColumns()],
  // Not bundled ahead in development, so that textglideColumns sees its files.
  optimizeDeps: { exclude: ["textglide"] },
  build: {
    // Macs show the app in the system's WebKit, as old as the macOS (Safari 15 on Catalina).
    target: ["safari15", "chrome111", "firefox114"],
    // A desktop app loads its files from disk, so large chunks (pdf.js) cost little.
    chunkSizeWarningLimit: 1500,
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    // The dev probes (src/dev) report through console.warn; show it in the terminal.
    forwardConsole: { unhandledErrors: true, logLevels: ["warn", "error"] },
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
