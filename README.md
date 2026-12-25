# Sidelight

A desktop app for reading research papers and books with an AI beside you, in the style of Ubuntu's Document Viewer. Built with Tauri 2, React and pdf.js; runs on Ubuntu, macOS and Windows.

## What works now

- Open a PDF or an EPUB book (Ctrl+O, the button, or drop it on the window), or paste an arXiv or alphaXiv link, an arXiv number, a DOI or a PDF's address on the start page. Sidelight downloads the paper: from arXiv, or a free copy it finds through the DOI (OpenAlex, the publisher's page, OpenReview). When there's no free copy, it offers the publisher's page instead.
- A library on the start page (Ctrl+T): recent papers with covers and how far you've read, opened where you left off. Its search box looks through the titles and the text of every paper at once, on your computer, and opens a match at its page.
- EPUB books are laid out in pages, with their own styles, pictures and fonts, so everything below works for them too: highlights, notes, search, links and footnotes, thumbnails, the table of contents and the chat.
- Text size for books (the **Aa** button in the header, or Ctrl+Shift+> and Ctrl+Shift+<; ⇧⌘> and ⇧⌘< on a Mac): from 70% to 250% of the book's own, for every book. The text flows into new pages and you stay at the line you were reading. Page numbers are always those of the book's own size, so notes, citations and the outline keep pointing to the same place.
- Several papers at once, in tabs (Ctrl+Tab or Ctrl+PageDown / Ctrl+PageUp to switch, Ctrl+W to close).
- Continuous pages with selectable text, fit-to-width and zoom (Ctrl+= / Ctrl+− / Ctrl+0, or Ctrl+scroll).
- Find in the paper (Ctrl+F; Enter and Shift+Enter, or Ctrl+G, step through the matches). Accents, case and line-end hyphens don't get in the way.
- Hover a citation or a link to an equation or figure to see what it points to; click to go there, and **Back to page N** (Alt+←) to return. Links to arXiv, alphaXiv or DOIs can open in Sidelight.
- Select text to highlight it in five colours, add a note, ask about it, copy it or make flashcards from it. Click a highlight to change it.
- Selecting in a PDF follows the lines of its column, through equations and blank space, with one outline around the text; what you copy keeps its paragraphs and has words split at a line's end joined again. Shift+arrows extend it, and Ctrl+A takes the whole paper.
- Draw a box over an equation, a table, a figure or handwriting (the area button in the header, Ctrl+Shift+A, or Alt-drag) and the model gets a picture of it: ask about it, or have it written out as LaTeX, as a table (**Copy table** pastes into a spreadsheet) or as text. Code blocks in answers have their own **Copy** button.
- Scanned pages work too: questions about a page with no text send a picture of it, and any drag on such a page draws a box.
- Recognize the text of a scanned PDF, so it can be searched, selected, highlighted and asked about like any other, by models that can't see pictures too. A bar over the scan offers it; the recognizer ([PP-OCRv5](https://github.com/PaddlePaddle/PaddleOCR) by PaddleOCR, 12.9 MB) is downloaded once, then scans are read as they're opened, on your computer, the page you're on first. Each file is read once. It reads English, Spanish and other Latin-alphabet languages; equations and tables come out piece by piece, so those are better asked about with the page's picture (Claude or Codex). It runs in a process of its own at low priority, on up to six processor cores; a dense page took about 1.5 seconds on a fast desktop processor, and takes a few seconds on a small laptop.
- Reading ruler (the ruler button in the header, or Ctrl+Shift+L, ⇧⌘L on a Mac): two see-through bars that keep your place, with a few clear lines between them. They follow the mouse over the paper, or move line by line with ↑ and ↓, down one column and then the next, scrolling the page as they go. They keep one size through the whole paper or book, measured from its ordinary text. They cover only the paper, as wide as the column you're reading, and text under them can still be selected and links clicked. Settings has their color (six to pick from, or any other), how transparent they are, and how many lines stay clear (1 to 5).
- Sidebar (F9) with page thumbnails, the outline, your notes, your flashcards and the study guide (Ctrl+1 to Ctrl+5).
- Chat panel (Ctrl+J): ask about the paper and get answers that cite its pages, with Markdown and LaTeX. Page citations jump to the page; web and paper sources open in your browser. Each paper keeps its chat and earlier chats.
- Ask across your papers: when the paper isn't enough, answers look in your library, then on the web, and mark what comes from the model's own knowledge. Every claim shows where it's from; a library citation names the paper and page, and a click opens it there. The first button under the chat box sets where a chat may look: this paper only, some papers you pick or all of them, and the web. The library is on from the start with Claude and Codex (Settings turns it off). Models with an API key are billed for the passages sent, so there it's off until you turn it on.
- Read a paper that an answer needs: when one the paper cites would settle your question, the answer ends with a button such as **Read Quill 2014**. Nothing is downloaded before you click. Then Sidelight uses your library's copy, or finds a free one, adds it to the library and finishes the answer with it. A preprint is named as one. If there's no free copy, the answer goes on with the abstract alone and says so, and you can open the publisher's page or add a PDF you have.
- Study guide for each paper (Ctrl+5): what to know before reading, the key ideas with their pages, an order to read in, and questions to check yourself. The model you chose writes it when you ask, and it's saved with the paper.
- Long books don't go to the model whole. It gets the table of contents and the chapter you're reading, and is told your page. Claude and Codex can search the rest of the book and read any pages they need, through a small tool server built into Sidelight that can read nothing but that book's text. With an API key, the passages that best match your question are sent along instead.
- Dictate a question: press the mic in the chat box (Ctrl+Shift+D, ⇧⌘D on a Mac), speak, then press Done or Enter. Your words land in the box with punctuation, to check before you send them. Speech becomes text on your computer, never sent anywhere, by [Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), which Sidelight downloads once (485 MB) the first time you use the mic. It understands English, Spanish and 23 other European languages, and finds the language by itself. It runs on the graphics chip of Apple silicon Macs and on the processor elsewhere, in a process of its own, so a problem in it can't close the app; Linux and Windows need a 2013 or newer processor (AVX2).
- Keep an answer in your notes, or turn it into flashcards. The model writes the cards; you check and edit them before they're saved.
- Review flashcards with spaced repetition (Again, Hard, Good, Easy; Space and 1–4 on the keyboard), for one paper or all of them.
- Export a paper's study guide, highlights, notes, saved answers and cards as Markdown, and cards as a file Anki imports (File › Import), with math kept.
- Settings (Ctrl+, or the main menu) to connect models.
- Light, dark or system style from the main menu (F10).
- One header bar on every platform: GNOME-style window buttons on Linux, the system's traffic lights on macOS, caption buttons on Windows.

### Where your work is kept

Everything stays on your computer, as JSON files in Sidelight's data folder:

- Linux: `~/.local/share/io.github.uncrayon.sidelight/`
- macOS: `~/Library/Application Support/io.github.uncrayon.sidelight/`
- Windows: `%APPDATA%\io.github.uncrayon.sidelight\`

`ocr/` holds the text recognized on scanned PDFs, one file per paper; the recognizer itself is in `ocr-models/`, and Settings can remove it. `texts/` holds each paper's text, for searching the library. `library/` holds the list of papers (`library.json`), all flashcards (`cards.json`) and one file per paper with its highlights, notes, saved answers, study guide and chats. Papers are known by their content, so a PDF that is moved or renamed keeps its notes. `papers/` holds the PDFs Sidelight downloaded. Removing a paper from the library deletes its notes and cards, its saved and recognized text, and the downloaded copy; a PDF you opened from your own folders is never touched.

## Install

Download the file for your system from the [latest release](https://github.com/uncrayon/sidelight/releases/latest): a `.dmg` for macOS (12 Monterey or later, with Safari updated to 17.4 or later), the `-setup.exe` for Windows, or a `.deb`, `.rpm` or `.AppImage` for Linux. Sidelight checks for new versions when it starts and offers to restart into them.

The Windows installer isn't signed yet, so Windows may say it protected your PC: choose **More info**, then **Run anyway**.

## Run it

Needs Rust, Node.js 20+, CMake and a C++ compiler (for the speech engine) and, on Linux, the WebKitGTK libraries listed in the [Tauri prerequisites](https://tauri.app/start/prerequisites/) and the ALSA headers (`sudo apt install libasound2-dev` on Ubuntu).

```bash
npm install
npm run tauri dev
```

`npm run dev` alone serves the interface in a browser at http://localhost:1420, without window controls. In development, `?open=/dev-files/your.pdf` (or `.epub`) opens a file from the git-ignored `dev-files/` folder.

To measure scrolling in the real webview, put a PDF in `dev-files/` and run the benchmark. A window opens, scrolls the paper by itself, prints frame rates and blank-page time in the terminal, then closes:

```bash
VITE_BENCH=/dev-files/your.pdf npm run tauri dev
```

## Models

Sidelight adds no cost of its own. In Settings → Models, connect any of:

- **Claude** with your Claude plan, through [Claude Code](https://claude.com/product/claude-code) on this computer. Sign in once with `claude auth login`.
- **Codex** with your ChatGPT plan, through the [Codex CLI](https://developers.openai.com/codex/cli). Sign in once with `codex login`.
- **API keys** for Google AI Studio, OpenRouter or DeepSeek, or any OpenAI-compatible endpoint, a local model server too. Keys are kept in the system keychain (GNOME Keyring / KWallet, macOS Keychain, Windows Credential Manager), never in a file.

Each question runs `claude -p` or `codex exec` in an empty temporary folder, with no shell, no file tools and no access to your settings or plugins: only the model, Sidelight's own search of your papers' text when the library is on, and web search when that is on. The paper's text is sent with the question; a paper longer than the model takes is cut to the pages around the one you are reading. Pictures of boxed areas and scanned pages are drawn on your computer at no more than 1568 pixels across and about a megapixel, and only the newest eight in a chat are sent again. Not every API model can see pictures. Sidelight knows which can for Claude, Codex, Gemini and OpenRouter's models (the model picker marks the others **Text only**), and learns it for any other model the first time it's sent one. A model that can't see pictures gets the text of an area instead, and the box's menu, the chat box and the question all say so; on a scanned page with no text, the chat asks you to pick a model that can.

To check a model from the terminal, this opens a paper in the real app, asks it a question, prints the answer and closes:

```bash
VITE_ASK=/dev-files/your.pdf VITE_ASK_PROVIDER=codex npm run tauri dev
```

`VITE_ASK_Q` sets the question, `VITE_ASK_Q2` a follow-up in the same chat, and `VITE_ASK_AREA="x,y,w,h"` (fractions of the page) sends that area's picture with it. To check downloads, cited papers and the library's search in the real app, `VITE_LIBRARY_PROBE=1 npm run tauri dev` tries them, removes what it added and closes. In a plain browser, `?mockai` stands in a pretend model so the chat and settings screens can be looked at; it pretends to dictate too (`&speech=ready` starts with the speech model in place, `&mic=denied` or `&mic=silent` shows those problems).

To check dictation, this listens for 6 seconds in the real app (speak meanwhile), prints what it understood and closes. The speech model must be downloaded first, from Settings:

```bash
VITE_DICTATE=6 npm run tauri dev
```

To check text recognition, this opens a scanned PDF served by Vite, lets the reader recognize it, tries find and closes. Put the two models in the data folder's `ocr-models/` first (Settings downloads them). Run it twice: the second time the saved text is used. In a plain browser, `?mockai&ocr=installed` pretends to recognize pages.

```bash
VITE_OCR=/@fs/path/to/scan.pdf npm run tauri dev
```

The recognizer alone, on grey PGM pictures of pages:

```bash
cd src-tauri && SIDELIGHT_OCR_MODELS=/path/to/ocr-models SIDELIGHT_OCR_PAGES=page1.pgm,page2.pgm cargo test --release --lib reads_pages -- --ignored --nocapture
```

To check the reading ruler, this moves it over a paper in the real app, prints where the bars land and how smooth they are, and closes:

```bash
VITE_RULER=/dev-files/your.pdf npm run tauri dev
```

## Design

The look comes from the Sidelight design system. `design/tokens.json` is its token file; after changing it, run `npm run tokens` to regenerate `src/styles/tokens.css`. Component styles (`sr-` classes) live in `src/styles/components.css`.

The logo is `design/logo.svg`. After changing it, regenerate the app icons and drop the mobile sets, which this app doesn't use:

```bash
npx tauri icon design/logo.svg && rm -rf src-tauri/icons/android src-tauri/icons/ios src-tauri/icons/64x64.png
```

## Releases

`.github/workflows/release.yml` builds for Apple silicon and Intel Macs, Windows and Linux, signs and notarizes the Mac app, signs the update files, and puts it all in a draft release. On a public repository GitHub's runners cost nothing.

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

   For macOS, five more secrets have Apple sign and notarize the app. The build stops without them, because macOS refuses to open an app that isn't notarized. You need a **Developer ID Application** certificate exported from Keychain Access as a `.p12` file with a password, and an App Store Connect API key with Developer access (App Store Connect > Users and Access > Integrations > Team Keys; Apple lets you download its `.p8` file only once). Both belong to your developer account, not to one app, so the ones from another app work here too.

   ```bash
   base64 -w0 < DeveloperID.p12 | gh secret set APPLE_CERTIFICATE   # on a Mac: base64 -i DeveloperID.p12 | …
   gh secret set APPLE_CERTIFICATE_PASSWORD
   gh secret set APPLE_API_ISSUER   # the Issuer ID above the keys table
   gh secret set APPLE_API_KEY      # the key's Key ID
   gh secret set APPLE_API_KEY_P8 < AuthKey_KEYID.p8
   ```

   No Mac at hand? Make the certificate's key and request with OpenSSL, upload `devid.csr` at developer.apple.com > Certificates > + > Developer ID Application (G2 Sub-CA; only the account holder can), download the `.cer`, then pack both into the `.p12`. The `-certpbe`, `-keypbe` and `-macalg` options keep it readable by macOS's `security` tool:

   ```bash
   openssl req -new -newkey rsa:2048 -nodes -keyout devid.key -out devid.csr -subj "/CN=Your Name/C=US"
   openssl x509 -inform DER -in developerID_application.cer -out devid.pem
   openssl pkcs12 -export -inkey devid.key -in devid.pem -out DeveloperID.p12 -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1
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

Before tagging, a dry run builds, signs, notarizes and checks everything without making a release; the files stay with the run for a week, to try:

```bash
gh workflow run release.yml --ref main -f dry_run=true
```

The version lives in `package.json`; `tauri.conf.json` reads it from there. When the workflow finishes, open the draft release on GitHub, try the downloads, and publish it. Installed apps offer the update on their next start.

## Layout

- `src-tauri/` — the Rust side: window setup, the `read_document` command, which only reads PDF and EPUB files, and `src/ai/`, which runs the models (Claude and Codex command-line tools, OpenAI-compatible APIs), keeps settings and keys, and streams answers.
- `src-tauri/src/book.rs` — a long book's text, searched (BM25) for the model: `sidelight --book-server <file>` serves it to Claude and Codex as `search_book` and `read_pages` over MCP.
- `src-tauri/src/shelf.rs` — the same for the whole library: an index over every paper's saved text, for the start page's search, and `sidelight --library-server <file>`, which gives Claude and Codex `search_library`, `read_paper` and `list_library` over the papers a chat may use. API models get the best passages with the question instead.
- `src-tauri/src/dictation/` — dictation: the microphone (`record.rs`, with cpal), the speech model's download (`model.rs`) and the speech engine ([transcribe-cpp](https://crates.io/crates/transcribe-cpp)), which runs as `sidelight --dictation-worker <model>` so a crash in it can't close the app (`engine.rs`).
- `src-tauri/src/ocr/` — text recognition for scans: finding the lines and reading them (`engine.rs`, PaddleOCR's models run by [rten](https://github.com/robertknight/rten), in pure Rust), in a process of its own, `sidelight --ocr-worker` (`worker.rs`), and the download and the saved results (`mod.rs`). `src-tauri/src/download.rs` downloads and checks the models for dictation and recognition.
- `src-tauri/src/library.rs` — saving documents, downloading papers from arXiv, DOIs and web addresses, finding a cited paper by its title, and saving exports.
- `src/lib/` — pdf.js loading, file opening, platform detection, the model commands (`ai.ts`) and what the model is given to read (`paperText.ts`).
- `src/lib/document.ts`, `epub.ts`, `zip.ts` — one interface over PDFs and EPUBs; EPUBs are unzipped, cleaned (no scripts, forms or outside requests) and laid out in fixed-size pages, one CSS column per page. At another text size (`textSize.ts`) the book is laid out again for the screen only; saved places and page numbers stay with the layout at its own size.
- `src/lib/docs.ts`, `library.ts`, `paperData.ts`, `cards.ts` — what's saved: the library, each paper's notes and chats, and flashcards with their schedule.
- `src/lib/shelf.ts`, `cited.ts`, `guide.ts` — saving every paper's text and where a chat may look, fetching the papers an answer asks for, and study guides.
- `src/lib/ocr.ts`, `ocrText.ts` — recognizing a scan's pages in turn, and laying out the words found as a page's text for search, selection and the chat.
- `src/lib/geometry.ts`, `links.ts` — where text sits on the page: highlights, search matches and what links point to.
- `src/lib/pdfSelection.ts` — selecting a PDF's text, with [TextGlide](https://github.com/exezbcz/textglide); `vite.config.ts` changes a few of its limits, so its version is pinned.
- `src/lib/ruler.ts` — the reading ruler's settings, and finding a page's columns and lines for it; `src/components/ReadingRuler.tsx` draws and moves it.
- `src/lib/exporting.ts` — Markdown and Anki exports.
- `src/lib/updates.ts` — checking for, downloading and installing new versions.
- `src/components/` — header bar, tabs, library, one `Reader` per open paper (sidebar, viewer, chat), notes, flashcards, review, answers (`Answer.tsx`), the selection toolbar, settings and the update notice.
- `.github/workflows/release.yml` — release builds for every platform.

## License

GNU General Public License v3.0 or later. See [LICENSE](LICENSE).

Dictation uses NVIDIA's [Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), as converted to GGUF and quantized by [handy-computer](https://huggingface.co/handy-computer/parakeet-tdt-0.6b-v3-gguf). It is downloaded by the app, not shipped with it.

Text recognition uses PaddleOCR's [PP-OCRv5 mobile detection](https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_det_onnx) and [Latin recognition](https://huggingface.co/PaddlePaddle/latin_PP-OCRv5_mobile_rec_onnx) models, licensed under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0), downloaded by the app, not shipped with it, and run with [rten](https://github.com/robertknight/rten) (MIT or Apache 2.0).

Selecting text in PDFs uses [TextGlide](https://github.com/exezbcz/textglide) by Ondřej Pulc (MIT).
