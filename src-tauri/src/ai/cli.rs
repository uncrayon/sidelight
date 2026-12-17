//! Claude and Codex through their command-line tools, which use the person's own
//! subscription. Each question runs in an empty scratch folder with no tools but web search,
//! so text in a PDF can't get a model to read files or run commands.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use super::events::{ChatEvent, ClaudeStream, CodexStream, ErrorKind, codex_error, error};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub installed: bool,
    pub signed_in: bool,
    pub version: Option<String>,
}

/// Desktop launchers often start apps with a short PATH, so look in the usual install
/// folders too.
pub fn find(name: &str) -> Option<PathBuf> {
    let exts: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ""] } else { &[""] };
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from);
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(h) = &home {
        for d in [".local/bin", ".claude/local", ".npm-global/bin", ".bun/bin", ".volta/bin", ".cargo/bin"] {
            dirs.push(h.join(d));
        }
    }
    dirs.extend(["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin"].map(PathBuf::from));
    if let Some(appdata) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(appdata).join("npm"));
    }
    dirs.iter().flat_map(|d| exts.iter().map(move |e| d.join(format!("{name}{e}")))).find(|p| p.is_file())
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

fn command(bin: &Path) -> Command {
    let mut cmd = Command::new(bin);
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
    let Some(bin) = find("claude") else { return CliStatus { installed: false, signed_in: false, version: None } };
    let (version, auth) = tokio::join!(output(&bin, &["--version"]), output(&bin, &["auth", "status", "--json"]));
    let version = version.and_then(|o| String::from_utf8_lossy(&o.stdout).split_whitespace().next().map(String::from));
    let signed_in = auth
        .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok())
        .is_some_and(|v| v["loggedIn"] == true);
    CliStatus { installed: true, signed_in, version }
}

pub async fn codex_status() -> CliStatus {
    let Some(bin) = find("codex") else { return CliStatus { installed: false, signed_in: false, version: None } };
    let (version, login) = tokio::join!(output(&bin, &["--version"]), output(&bin, &["login", "status"]));
    let version = version.and_then(|o| String::from_utf8_lossy(&o.stdout).split_whitespace().last().map(String::from));
    let signed_in = login.is_some_and(|o| {
        let text = format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
        o.status.success() && text.contains("Logged in")
    });
    CliStatus { installed: true, signed_in, version }
}

/// An empty folder for one question, removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Result<Scratch, String> {
        static N: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir()
            .join("smart-reader")
            .join(format!("q-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create a scratch folder: {e}"))?;
        Ok(Scratch(dir))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub struct Ask<'a> {
    pub system: &'a str,
    pub prompt: &'a str,
    pub model: Option<&'a str>,
    pub web: bool,
}

const WEB_TOOLS: &str = "WebSearch,WebFetch";

pub async fn ask_claude(ask: Ask<'_>, emit: &mut (dyn FnMut(ChatEvent) + Send)) -> Result<(), ChatEvent> {
    let bin = find("claude").ok_or_else(|| error("Claude Code isn't installed on this computer.", ErrorKind::Other))?;
    let scratch = Scratch::new().map_err(|e| error(e, ErrorKind::Other))?;
    let mut cmd = command(&bin);
    cmd.args(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"])
        // Nothing from the person's own setup: no MCP servers, hooks, plugins or saved sessions.
        .args(["--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence"])
        .args(["--permission-mode", "dontAsk", "--system-prompt", ask.system]);
    if ask.web {
        cmd.args(["--tools", WEB_TOOLS, "--allowedTools", WEB_TOOLS]);
    } else {
        cmd.args(["--tools", ""]);
    }
    if let Some(m) = ask.model {
        cmd.args(["--model", m]);
    }
    let mut parser = ClaudeStream::default();
    run(cmd, &scratch.0, ask.prompt, |line| parser.feed(line), emit).await?;
    if !parser.finished {
        return Err(error("Claude stopped before finishing its answer.", ErrorKind::Other));
    }
    Ok(())
}

pub async fn ask_codex(ask: Ask<'_>, emit: &mut (dyn FnMut(ChatEvent) + Send)) -> Result<(), ChatEvent> {
    let bin = find("codex").ok_or_else(|| error("Codex isn't installed on this computer.", ErrorKind::Other))?;
    let scratch = Scratch::new().map_err(|e| error(e, ErrorKind::Other))?;
    let mut cmd = command(&bin);
    let dir = scratch.0.to_string_lossy().to_string();
    // --search belongs to codex itself, before the exec subcommand.
    if ask.web {
        cmd.arg("--search");
    }
    cmd.args(["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config"])
        .args(["--sandbox", "read-only", "--cd", &dir, "-c", "approval_policy=\"never\""]);
    // No way to run commands, browse, use apps or start other agents: only the model, and web
    // search if allowed. Web search runs through code mode, so code_mode_host stays on: with the
    // shell off it has no file or process access (checked with codex-cli 0.177).
    for feature in [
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
    ] {
        cmd.args(["--disable", feature]);
    }
    if let Some(m) = ask.model {
        cmd.args(["--model", m]);
    }
    cmd.arg("-");
    let prompt = format!("{}\n\n{}", ask.system, ask.prompt);
    let mut parser = CodexStream::default();
    let stderr = run(cmd, &scratch.0, &prompt, |line| parser.feed(line), emit).await?;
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
