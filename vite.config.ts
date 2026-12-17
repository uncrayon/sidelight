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

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), pdfjsAssets()],
  // A desktop app loads its files from disk, so large chunks (pdf.js) cost little.
  build: { chunkSizeWarningLimit: 1500 },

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
