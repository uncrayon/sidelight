# Smart Reader

A desktop app for reading research papers with an AI beside you, in the style of Ubuntu's Document Viewer. Built with Tauri 2, React and pdf.js; runs on Ubuntu, macOS and Windows.

## What works now

- Open a PDF (Ctrl+O, the button, or drop it on the window).
- Continuous pages with selectable text, fit-to-width and zoom (Ctrl+= / Ctrl+− / Ctrl+0, or Ctrl+scroll).
- Sidebar with page thumbnails and the PDF's outline (F9 shows or hides it; Ctrl+1 to Ctrl+4 switch views).
- Chat panel (Ctrl+J): ask about the paper and get answers that cite its pages, with Markdown and LaTeX. Page citations jump to the page; web and paper sources open in your browser.
- Select text in the paper and press **Ask** to ask about that passage.
- Settings (Ctrl+, or the main menu) to connect models.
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

## Models

Smart Reader adds no cost of its own. In Settings → Models, connect any of:

- **Claude** with your Claude plan, through [Claude Code](https://claude.com/product/claude-code) on this computer. Sign in once with `claude auth login`.
- **Codex** with your ChatGPT plan, through the [Codex CLI](https://developers.openai.com/codex/cli). Sign in once with `codex login`.
- **API keys** for Google AI Studio, OpenRouter or DeepSeek, or any OpenAI-compatible endpoint, a local model server too. Keys are kept in the system keychain (GNOME Keyring / KWallet, macOS Keychain, Windows Credential Manager), never in a file.

Each question runs `claude -p` or `codex exec` in an empty temporary folder, with no shell, no file tools and no access to your settings or plugins: only the model, and web search when it's on. The paper's text is sent with the question; a paper longer than the model takes is cut to the pages around the one you are reading.

To check a model from the terminal, this opens a paper in the real app, asks it a question, prints the answer and closes:

```bash
VITE_ASK=/dev-files/your.pdf VITE_ASK_PROVIDER=codex npm run tauri dev
```

`VITE_ASK_Q` sets the question. In a plain browser, `?mockai` stands in a pretend model so the chat and settings screens can be looked at.

## Design

The look comes from the Smart Reader design system. `design/tokens.json` is its token file; after changing it, run `npm run tokens` to regenerate `src/styles/tokens.css`. Component styles (`sr-` classes) live in `src/styles/components.css`.

## Layout

- `src-tauri/` — the Rust side: window setup, the `read_pdf` command, which only reads PDF files, and `src/ai/`, which runs the models (Claude and Codex command-line tools, OpenAI-compatible APIs), keeps settings and keys, and streams answers.
- `src/lib/` — pdf.js loading, file opening, platform detection, the model commands (`ai.ts`) and the paper's text (`paperText.ts`).
- `src/components/` — header bar, sidebar, viewer, chat panel, answers (`Answer.tsx`), the selection toolbar and settings.

## License

GNU General Public License v3.0 or later. See [LICENSE](LICENSE).
