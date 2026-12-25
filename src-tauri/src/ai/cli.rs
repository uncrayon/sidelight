//! Claude and Codex through their command-line tools, which use the person's own
//! subscription. Each question runs in an empty scratch folder with no tools but web search
//! and tools that read only the open book, or the papers of the library a chat may use. So text
//! in a PDF can't get a model to read other files or run commands.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use super::events::{ChatEvent, ClaudeStream, CodexStream, ErrorKind, codex_error, error};
use super::prompt::{self, Picture};
use crate::shelf;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub installed: bool,
    pub signed_in: bool,
    pub version: Option<String>,
}

/// Finds a CLI. Apps opened from the Dock, Finder or a desktop menu get a short PATH, so
/// look in the usual install folders too, and as a last resort in the login shell's PATH.
pub async fn find(name: &str) -> Option<PathBuf> {
    let exts: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ""] } else { &[""] };
    let look = |dirs: &[PathBuf]| dirs.iter().flat_map(|d| exts.iter().map(move |e| d.join(format!("{name}{e}")))).find(|p| p.is_file());
    match look(&usual_dirs()) {
        Some(p) => Some(p),
        None => look(login_path().await),
    }
}

/// PATH plus the folders that installers for Claude Code, npm, nvm and Homebrew use.
fn usual_dirs() -> Vec<PathBuf> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from);
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(h) = &home {
        for d in [".local/bin", ".claude/local", ".npm-global/bin", ".bun/bin", ".volta/bin", ".cargo/bin"] {
            dirs.push(h.join(d));
        }
        // nvm keeps a folder per Node version; try the newest first.
        if let Ok(entries) = std::fs::read_dir(h.join(".nvm/versions/node")) {
            let version = |p: &PathBuf| -> Vec<u32> {
                let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                name.trim_start_matches('v').split('.').map(|n| n.parse().unwrap_or(0)).collect()
            };
            let mut nvm: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
            nvm.sort_by_key(|p| std::cmp::Reverse(version(p)));
            dirs.extend(nvm.into_iter().map(|p| p.join("bin")));
        }
    }
    dirs.extend(["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin"].map(PathBuf::from));
    if let Some(appdata) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(appdata).join("npm"));
    }
    dirs
}

static LOGIN_PATH: tokio::sync::OnceCell<Vec<PathBuf>> = tokio::sync::OnceCell::const_new();

/// The login shell's PATH, which knows about version managers like asdf, mise or fnm.
/// Asked at most once; not on Windows, where apps already get the full PATH.
async fn login_path() -> &'static [PathBuf] {
    LOGIN_PATH.get_or_init(|| async { shell_path().await.map(|p| std::env::split_paths(&p).collect()).unwrap_or_default() }).await
}

async fn shell_path() -> Option<String> {
    if cfg!(windows) {
        return None;
    }
    const MARK: &str = "__SIDELIGHT_PATH__";
    let shell = std::env::var_os("SHELL")?;
    let fut = Command::new(shell)
        .args(["-ilc", &format!("printf '%s%s%s' {MARK} \"$PATH\" {MARK}")])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(Duration::from_secs(5), fut).await.ok()?.ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let (_, rest) = text.split_once(MARK)?;
    let (path, _) = rest.split_once(MARK)?;
    Some(path.to_string())
}

/// The PATH a CLI runs with: its own folder first, so an npm-installed CLI finds the `node`
/// installed beside it, then the folders `find` looked in.
fn child_path(bin: &Path) -> Option<std::ffi::OsString> {
    let dirs = bin.parent().map(Path::to_path_buf).into_iter().chain(usual_dirs()).chain(LOGIN_PATH.get().into_iter().flatten().cloned());
    std::env::join_paths(dirs).ok()
}

/// Variables that mark a process as running inside Claude Code. If the app was started from
/// there, passing them on would make `claude` refuse to start or skip the person's sign-in.
const NESTED_VARS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SIMPLE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_HOST_SESSION_ID",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
];

pub(super) fn command(bin: &Path) -> Command {
    let mut cmd = Command::new(bin);
    if let Some(path) = child_path(bin) {
        cmd.env("PATH", path);
    }
    for v in NESTED_VARS {
        cmd.env_remove(v);
    }
    cmd.kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashing up
    cmd
}

async fn output(bin: &Path, args: &[&str]) -> Option<std::process::Output> {
    let fut = command(bin).args(args).stdin(Stdio::null()).output();
    tokio::time::timeout(Duration::from_secs(15), fut).await.ok()?.ok()
}

pub async fn claude_status() -> CliStatus {
    let Some(bin) = find("claude").await else { return CliStatus { installed: false, signed_in: false, version: None } };
    let (version, auth) = tokio::join!(output(&bin, &["--version"]), output(&bin, &["auth", "status", "--json"]));
    let version = version.and_then(|o| String::from_utf8_lossy(&o.stdout).split_whitespace().next().map(String::from));
    let signed_in = auth
        .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok())
        .is_some_and(|v| v["loggedIn"] == true);
    CliStatus { installed: true, signed_in, version }
}

pub async fn codex_status() -> CliStatus {
    let Some(bin) = find("codex").await else { return CliStatus { installed: false, signed_in: false, version: None } };
    let (version, login) = tokio::join!(output(&bin, &["--version"]), output(&bin, &["login", "status"]));
    let version = version.and_then(|o| String::from_utf8_lossy(&o.stdout).split_whitespace().last().map(String::from));
    let signed_in = login.is_some_and(|o| {
        let text = format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
        o.status.success() && text.contains("Logged in")
    });
    CliStatus { installed: true, signed_in, version }
}

/// Files for one question, removed when dropped. The CLI runs in `work`, an empty folder;
/// anything else we hand it (the instructions) sits beside that folder, not inside it.
pub(super) struct Scratch {
    base: PathBuf,
    pub(super) work: PathBuf,
}

impl Scratch {
    pub(super) fn new() -> Result<Scratch, String> {
        static N: AtomicU64 = AtomicU64::new(0);
        let base = std::env::temp_dir()
            .join("sidelight")
            .join(format!("q-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        let work = base.join("work");
        std::fs::create_dir_all(&work).map_err(|e| format!("Could not create a scratch folder: {e}"))?;
        Ok(Scratch { base, work })
    }

    pub(super) fn file(&self, name: &str, contents: &str) -> Result<PathBuf, String> {
        self.bytes(name, contents.as_bytes())
    }

    pub(super) fn bytes(&self, name: &str, contents: &[u8]) -> Result<PathBuf, String> {
        let path = self.base.join(name);
        std::fs::write(&path, contents).map_err(|e| format!("Could not write {name}: {e}"))?;
        Ok(path)
    }

    /// Writes a picture beside the work folder, for Codex to attach; `n` keeps names apart.
    pub(super) fn picture(&self, p: &Picture, n: usize) -> Result<PathBuf, ChatEvent> {
        let bytes = p.image.bytes().ok_or_else(|| error("A picture couldn't be read.", ErrorKind::Other))?;
        self.bytes(&format!("image-{n}-{}.{}", p.number, p.image.ext()), &bytes).map_err(|e| error(e, ErrorKind::Other))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

pub struct Ask<'a> {
    pub system: &'a str,
    pub prompt: &'a str,
    pub model: Option<&'a str>,
    /// How hard the model thinks: low to max. Checked to be a plain lowercase word.
    pub effort: Option<&'a str>,
    pub web: bool,
    /// A long document's text, for the book tools.
    pub book: Option<&'a Path>,
    /// The list of the other papers the chat may use, for the library tools.
    pub library: Option<&'a Path>,
    /// Pictures that go with the prompt.
    pub images: &'a [Picture],
}

const WEB_TOOLS: &str = "WebSearch,WebFetch";

/// A tool server: this app, started to answer for one book's text, or for the papers in one
/// chat's list. Codex keeps its own list of servers, so the names there are ones the person is
/// unlikely to have used.
struct ToolServer {
    claude: &'static str,
    codex: &'static str,
    tools: &'static [&'static str],
    command: PathBuf,
    args: Vec<String>,
    /// What the server needs from this app's environment to start: an AppImage's libraries.
    env: Vec<(String, String)>,
}

/// The servers a question needs.
fn servers(book: Option<&Path>, library: Option<&Path>) -> Result<Vec<ToolServer>, ChatEvent> {
    if book.is_none() && library.is_none() {
        return Ok(vec![]);
    }
    let command = std::env::current_exe().map_err(|e| error(format!("Could not find Sidelight's own program: {e}"), ErrorKind::Other))?;
    // Tests run from a test program, which can't serve books: they point at the built app.
    #[cfg(test)]
    let command = std::env::var_os("SIDELIGHT_BOOK_SERVER").map(PathBuf::from).unwrap_or(command);
    let env = ["LD_LIBRARY_PATH"].iter().filter_map(|k| Some((k.to_string(), std::env::var(k).ok()?))).collect();
    let env: Vec<(String, String)> = env;
    let server = |claude, codex, tools, flag: &str, path: &Path| ToolServer {
        claude,
        codex,
        tools,
        command: command.clone(),
        args: vec![flag.into(), path.to_string_lossy().into_owned()],
        env: env.clone(),
    };
    let book = book.map(|p| server("book", "sidelight_book", &[crate::book::SEARCH, crate::book::READ], "--book-server", p));
    let library = library.map(|p| server("library", "sidelight_library", &[shelf::SEARCH, shelf::READ, shelf::LIST], "--library-server", p));
    Ok(book.into_iter().chain(library).collect())
}

fn claude_tools(web: bool, servers: &[ToolServer]) -> String {
    let web = web.then(|| WEB_TOOLS.to_string());
    let ours = servers.iter().flat_map(|s| s.tools.iter().map(|t| format!("mcp__{}__{t}", s.claude)));
    web.into_iter().chain(ours).collect::<Vec<_>>().join(",")
}

/// `-c` settings that give Codex the book and library tools.
pub(super) fn codex_tool_flags(book: Option<&Path>, library: Option<&Path>) -> Result<Vec<String>, ChatEvent> {
    let toml = |s: &str| serde_json::to_string(s).unwrap_or_default();
    let mut flags = vec![];
    for s in servers(book, library)? {
        let args = s.args.iter().map(|a| toml(a)).collect::<Vec<_>>().join(",");
        let mut set = |key: &str, value: String| flags.extend(["-c".to_string(), format!("mcp_servers.{}.{key}={value}", s.codex)]);
        set("command", toml(&s.command.to_string_lossy()));
        set("args", format!("[{args}]"));
        for (k, v) in &s.env {
            set(&format!("env.{k}"), toml(v));
        }
    }
    Ok(flags)
}

/// Codex features that stay off: no way to run commands, browse, use apps or start other
/// agents, only the model and web search if allowed. Web search runs through code mode, so
/// code_mode_host stays on: with the shell off it has no file or process access (checked with
/// codex-cli 0.177).
pub(super) const CODEX_OFF: &[&str] = &[
    "shell_tool",
    "unified_exec",
    "multi_agent",
    "image_generation",
    "goals",
    "plugins",
    "hooks",
    "apps",
    "browser_use",
    "browser_use_external",
    "in_app_browser",
    "computer_use",
    "view_image",
];

pub(super) async fn find_claude() -> Result<PathBuf, ChatEvent> {
    find("claude").await.ok_or_else(|| error("Claude Code isn't installed on this computer.", ErrorKind::Other))
}

/// `claude -p` with nothing from the person's own setup, run in `scratch`. With `live`, it
/// reads questions as JSON lines and keeps the conversation until its input closes.
pub(super) fn claude_command(bin: &Path, scratch: &Scratch, ask: &Ask<'_>, live: bool) -> Result<Command, ChatEvent> {
    let mut cmd = command(bin);
    cmd.args(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]);
    // Pictures can only come in as JSON messages.
    if live || !ask.images.is_empty() {
        cmd.args(["--input-format", "stream-json"]);
    }
    // No MCP servers, hooks, plugins or saved sessions.
    cmd.args(["--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence"])
        .args(["--permission-mode", "dontAsk"])
        // From a file: Windows can't pass a multi-line argument to npm's claude.cmd, and
        // cmd.exe caps a command line at 8191 characters.
        .arg("--system-prompt-file")
        .arg(scratch.file("system.md", ask.system).map_err(|e| error(e, ErrorKind::Other))?);
    cmd.args(["--tools", if ask.web { WEB_TOOLS } else { "" }]);
    let servers = servers(ask.book, ask.library)?;
    if !servers.is_empty() {
        let list: serde_json::Map<String, serde_json::Value> = servers
            .iter()
            .map(|s| {
                let env: serde_json::Map<String, serde_json::Value> = s.env.iter().map(|(k, v)| (k.clone(), v.clone().into())).collect();
                (s.claude.to_string(), serde_json::json!({ "type": "stdio", "command": s.command, "args": s.args, "env": env }))
            })
            .collect();
        let config = serde_json::json!({ "mcpServers": list });
        cmd.arg("--mcp-config").arg(scratch.file("mcp.json", &config.to_string()).map_err(|e| error(e, ErrorKind::Other))?);
    }
    let allowed = claude_tools(ask.web, &servers);
    if !allowed.is_empty() {
        cmd.args(["--allowedTools", &allowed]);
    }
    if let Some(m) = ask.model {
        cmd.args(["--model", m]);
    }
    if let Some(e) = ask.effort {
        cmd.args(["--effort", e]);
    }
    cmd.current_dir(&scratch.work);
    Ok(cmd)
}

pub async fn ask_claude(ask: Ask<'_>, emit: &mut (dyn FnMut(ChatEvent) + Send)) -> Result<(), ChatEvent> {
    let bin = find_claude().await?;
    let scratch = Scratch::new().map_err(|e| error(e, ErrorKind::Other))?;
    let cmd = claude_command(&bin, &scratch, &ask, false)?;
    let input = match ask.images {
        [] => ask.prompt.to_string(),
        pics => format!("{}\n", user_message(prompt::claude_content(ask.prompt, pics))),
    };
    let mut parser = ClaudeStream::default();
    run(cmd, &scratch.work, &input, |line| parser.feed(line), emit).await?;
    if !parser.finished {
        return Err(error("Claude stopped before finishing its answer.", ErrorKind::Other));
    }
    Ok(())
}

/// A question as Claude's streaming input takes it.
pub(super) fn user_message(content: serde_json::Value) -> serde_json::Value {
    serde_json::json!({ "type": "user", "message": { "role": "user", "content": content } })
}

pub(super) async fn find_codex() -> Result<PathBuf, ChatEvent> {
    find("codex").await.ok_or_else(|| error("Codex isn't installed on this computer.", ErrorKind::Other))
}

pub async fn ask_codex(ask: Ask<'_>, emit: &mut (dyn FnMut(ChatEvent) + Send)) -> Result<(), ChatEvent> {
    let bin = find_codex().await?;
    let scratch = Scratch::new().map_err(|e| error(e, ErrorKind::Other))?;
    let mut cmd = command(&bin);
    let dir = scratch.work.to_string_lossy().to_string();
    // --search belongs to codex itself, before the exec subcommand.
    if ask.web {
        cmd.arg("--search");
    }
    cmd.args(["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config"])
        .args(["--sandbox", "read-only", "--cd", &dir, "-c", "approval_policy=\"never\""]);
    for feature in CODEX_OFF {
        cmd.args(["--disable", feature]);
    }
    cmd.args(codex_tool_flags(ask.book, ask.library)?);
    if let Some(m) = ask.model {
        cmd.args(["--model", m]);
    }
    if let Some(e) = ask.effort {
        cmd.args(["-c", &format!("model_reasoning_effort=\"{e}\"")]);
    }
    // One flag per picture, with `=`, so the prompt's `-` isn't taken for one.
    for p in ask.images {
        let path = scratch.picture(p, 0)?;
        cmd.arg(format!("--image={}", path.to_string_lossy()));
    }
    cmd.arg("-");
    let prompt = format!("{}\n\n{}", ask.system, ask.prompt);
    let mut parser = CodexStream::default();
    let stderr = run(cmd, &scratch.work, &prompt, |line| parser.feed(line), emit).await?;
    if !parser.finished {
        let last = stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("Codex stopped before finishing its answer.");
        return Err(codex_error(last));
    }
    Ok(())
}

/// Runs a tool, writes the prompt to its input, and turns each output line into events.
/// Returns what it wrote to stderr, for error messages.
async fn run(
    mut cmd: Command,
    dir: &Path,
    prompt: &str,
    mut parse: impl FnMut(&str) -> Vec<ChatEvent> + Send,
    emit: &mut (dyn FnMut(ChatEvent) + Send),
) -> Result<String, ChatEvent> {
    let mut child = cmd
        .current_dir(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| error(format!("Could not start the model's app: {e}"), ErrorKind::Other))?;

    let mut stdin = child.stdin.take().expect("piped stdin");
    let prompt = prompt.to_owned();
    let writer = tokio::spawn(async move {
        let _ = stdin.write_all(prompt.as_bytes()).await;
        let _ = stdin.shutdown().await;
    });
    let mut stderr = child.stderr.take().expect("piped stderr");
    let err_reader = tokio::spawn(async move {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s).await;
        s
    });

    let mut lines = BufReader::new(child.stdout.take().expect("piped stdout")).lines();
    while let Some(line) = lines.next_line().await.map_err(|e| error(e.to_string(), ErrorKind::Other))? {
        for event in parse(&line) {
            emit(event);
        }
    }
    let _ = writer.await;
    let _ = child.wait().await;
    Ok(err_reader.await.unwrap_or_default())
}
