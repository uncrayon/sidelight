# Sidelight

A desktop app for reading research papers with an AI beside you, in the style of Ubuntu's Document Viewer. Built with Tauri 2, React and pdf.js; runs on Ubuntu, macOS and Windows.

## What works now

- Open a PDF (Ctrl+O, the button, or drop it on the window), or paste an arXiv link or number, a DOI or a PDF's address on the start page. Sidelight downloads the paper: from arXiv, or a free copy it finds through the DOI (OpenAlex, the publisher's page, OpenReview). When there's no free copy, it offers the publisher's page instead.
- A library on the start page (Ctrl+T): recent papers with covers and how far you've read, opened where you left off.
- Several papers at once, in tabs (Ctrl+Tab or Ctrl+PageDown / Ctrl+PageUp to switch, Ctrl+W to close).
- Continuous pages with selectable text, fit-to-width and zoom (Ctrl+= / Ctrl+− / Ctrl+0, or Ctrl+scroll).
- Find in the paper (Ctrl+F; Enter and Shift+Enter, or Ctrl+G, step through the matches). Accents, case and line-end hyphens don't get in the way.
- Hover a citation or a link to an equation or figure to see what it points to; click to go there, and **Back to page N** (Alt+←) to return. Links to arXiv or DOIs can open in Sidelight.
- Select text to highlight it in five colours, add a note, ask about it, copy it or make flashcards from it. Click a highlight to change it.
- Sidebar (F9) with page thumbnails, the outline, your notes and your flashcards (Ctrl+1 to Ctrl+4).
- Chat panel (Ctrl+J): ask about the paper and get answers that cite its pages, with Markdown and LaTeX. Page citations jump to the page; web and paper sources open in your browser. Each paper keeps its chat and earlier chats.
- Keep an answer in your notes, or turn it into flashcards. The model writes the cards; you check and edit them before they're saved.
- Review flashcards with spaced repetition (Again, Hard, Good, Easy; Space and 1–4 on the keyboard), for one paper or all of them.
- Export a paper's highlights, notes, saved answers and cards as Markdown, and cards as a file Anki imports (File › Import), with math kept.
- Settings (Ctrl+, or the main menu) to connect models.
- Light, dark or system style from the main menu (F10).
- One header bar on every platform: GNOME-style window buttons on Linux, the system's traffic lights on macOS, caption buttons on Windows.

### Where your work is kept

Everything stays on your computer, as JSON files in Sidelight's data folder:

- Linux: `~/.local/share/io.github.uncrayon.sidelight/`
- macOS: `~/Library/Application Support/io.github.uncrayon.sidelight/`
- Windows: `%APPDATA%\io.github.uncrayon.sidelight\`

`library/` holds the list of papers (`library.json`), all flashcards (`cards.json`) and one file per paper with its highlights, notes, saved answers and chats. Papers are known by their content, so a PDF that is moved or renamed keeps its notes. `papers/` holds the PDFs Sidelight downloaded. Removing a paper from the library deletes its notes and cards, and the downloaded copy; a PDF you opened from your own folders is never touched.

## Install

Download the file for your system from the [latest release](https://github.com/uncrayon/smart-reader/releases/latest): a `.dmg` for macOS, the `-setup.exe` for Windows, or a `.deb`, `.rpm` or `.AppImage` for Linux. Sidelight checks for new versions when it starts and offers to restart into them.

The Windows installer isn't signed yet, so Windows may say it protected your PC: choose **More info**, then **Run anyway**.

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

Sidelight adds no cost of its own. In Settings → Models, connect any of:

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

The look comes from the Sidelight design system. `design/tokens.json` is its token file; after changing it, run `npm run tokens` to regenerate `src/styles/tokens.css`. Component styles (`sr-` classes) live in `src/styles/components.css`.

The logo is `design/logo.svg`. After changing it, regenerate the app icons and drop the mobile sets, which this app doesn't use:

```bash
npx tauri icon design/logo.svg && rm -rf src-tauri/icons/android src-tauri/icons/ios src-tauri/icons/64x64.png
```

## Releases

`.github/workflows/release.yml` builds for Apple silicon and Intel Macs, Windows and Linux, signs and notarizes the Mac app when the Apple secrets are set, signs the update files, and puts it all in a draft release. On a public repository GitHub's runners cost nothing.

### Once

1. Make an update key. Choose a password when asked. The private key never leaves your computer and GitHub's secrets:

   ```bash
   npx tauri signer generate -w ~/.tauri/sidelight.key
   ```

   Put the contents of `~/.tauri/sidelight.key.pub` in `src-tauri/tauri.conf.json` under `plugins > updater > pubkey`. Keep a backup of the private key: without it, installed copies can't be updated.

2. Add the secrets. Each `gh secret set` without a file asks for the value, so it never lands in your shell history:

   ```bash
   gh secret set TAURI_SIGNING_PRIVATE_KEY < ~/.tauri/sidelight.key
   gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD
   ```

   For macOS, five more secrets have Apple sign and notarize the app. Set all five or none: without them the Mac app gets an ad-hoc signature and macOS warns before opening it. You need a **Developer ID Application** certificate exported from Keychain Access as a `.p12` file with a password, and an App Store Connect API key with Developer access (App Store Connect > Users and Access > Integrations > Team Keys; Apple lets you download its `.p8` file only once). Both belong to your developer account, not to one app, so the ones from another app work here too.

   ```bash
   base64 < DeveloperID.p12 | gh secret set APPLE_CERTIFICATE
   gh secret set APPLE_CERTIFICATE_PASSWORD
   gh secret set APPLE_API_ISSUER   # the Issuer ID above the keys table
   gh secret set APPLE_API_KEY      # the key's Key ID
   gh secret set APPLE_API_KEY_P8 < AuthKey_KEYID.p8
   ```

3. Installed apps download updates from this repository's releases, so the repository has to be public before the first release that people install.

### Each release

```bash
npm version 0.2.0 --no-git-tag-version
# also set version = "0.2.0" in src-tauri/Cargo.toml
git commit -am "Sidelight 0.2.0"
git tag v0.2.0
git push origin main v0.2.0
```

The version lives in `package.json`; `tauri.conf.json` reads it from there. When the workflow finishes, open the draft release on GitHub, try the downloads, and publish it. Installed apps offer the update on their next start.

## Layout

- `src-tauri/` — the Rust side: window setup, the `read_pdf` command, which only reads PDF files, and `src/ai/`, which runs the models (Claude and Codex command-line tools, OpenAI-compatible APIs), keeps settings and keys, and streams answers.
- `src-tauri/src/library.rs` — saving documents, downloading papers from arXiv, DOIs and web addresses, and saving exports.
- `src/lib/` — pdf.js loading, file opening, platform detection, the model commands (`ai.ts`) and the paper's text (`paperText.ts`).
- `src/lib/docs.ts`, `library.ts`, `paperData.ts`, `cards.ts` — what's saved: the library, each paper's notes and chats, and flashcards with their schedule.
- `src/lib/geometry.ts`, `links.ts` — where text sits on the page: highlights, search matches and what links point to.
- `src/lib/exporting.ts` — Markdown and Anki exports.
- `src/lib/updates.ts` — checking for, downloading and installing new versions.
- `src/components/` — header bar, tabs, library, one `Reader` per open paper (sidebar, viewer, chat), notes, flashcards, review, answers (`Answer.tsx`), the selection toolbar, settings and the update notice.
- `.github/workflows/release.yml` — release builds for every platform.

## License

GNU General Public License v3.0 or later. See [LICENSE](LICENSE).
