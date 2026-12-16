# Smart Reader

A desktop app for reading research papers with an AI beside you, in the style of Ubuntu's Document Viewer. Built with Tauri 2, React and pdf.js; runs on Ubuntu, macOS and Windows.

## What works now

- Open a PDF (Ctrl+O, the button, or drop it on the window).
- Continuous pages with selectable text, fit-to-width and zoom (Ctrl+= / Ctrl+− / Ctrl+0, or Ctrl+scroll).
- Sidebar with page thumbnails and the PDF's outline (F9 shows or hides it; Ctrl+1 to Ctrl+4 switch views).
- Chat panel (Ctrl+J), not yet connected to a model.
- Light, dark or system style from the main menu (F10).
- One header bar on every platform: GNOME-style window buttons on Linux, the system's traffic lights on macOS, caption buttons on Windows.

## Run it

Needs Rust, Node.js 20+ and, on Linux, the WebKitGTK libraries listed in the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

```bash
npm install
npm run tauri dev
```

`npm run dev` alone serves the interface in a browser at http://localhost:1420, without window controls. In development, `?open=/dev-files/your.pdf` opens a PDF from the git-ignored `dev-files/` folder.

To measure scrolling in the real webview, put a PDF in `dev-files/` and run the benchmark. A window opens, scrolls the paper by itself, prints frame rates and blank-page time in the terminal, then closes:

```bash
VITE_BENCH=/dev-files/your.pdf npm run tauri dev
```

## Design

The look comes from the Smart Reader design system. `design/tokens.json` is its token file; after changing it, run `npm run tokens` to regenerate `src/styles/tokens.css`. Component styles (`sr-` classes) live in `src/styles/components.css`.

## Layout

- `src-tauri/` — the Rust side: window setup and the `read_pdf` command, which only reads PDF files.
- `src/lib/` — pdf.js loading, file opening, platform detection.
- `src/components/` — header bar, sidebar, viewer, chat panel.

## License

GNU General Public License v3.0 or later. See [LICENSE](LICENSE).
