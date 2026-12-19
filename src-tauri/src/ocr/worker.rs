//! The text recognizer, in a process of its own: it runs at a low priority, so reading a book in
//! the background leaves the computer responsive, and its memory goes back when it stops.
//!
//! The app starts its own binary with `--ocr-worker <models folder> <cores>`. The worker loads
//! the models and says whether it could on its first line, then reads each page it is sent: its
//! width and height (u32, little-endian), then one byte of grey per pixel, row after row. Each
//! answer comes back as one JSON line.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::engine::{Engine, Gray, Line};

const FLAG: &str = "--ocr-worker";

/// A page this big or bigger is refused: 10,000 × 10,000 pixels.
const MAX_PIXELS: usize = 100_000_000;

#[derive(Serialize, Deserialize, Default)]
struct Reply {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ready: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    lines: Option<Vec<Line>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

// ---- The worker process ----

/// Runs the worker if the app was started as one, and returns its exit code.
pub fn serve_if_asked() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next()? != FLAG {
        return None;
    }
    let dir = PathBuf::from(args.next()?);
    let cores = args.next().and_then(|a| a.to_str()?.parse().ok()).unwrap_or(1);
    Some(serve(&dir, cores))
}

fn say(out: &mut impl Write, reply: &Reply) -> bool {
    serde_json::to_writer(&mut *out, reply).is_ok() && out.write_all(b"\n").is_ok() && out.flush().is_ok()
}

fn serve(dir: &Path, cores: usize) -> i32 {
    // Below the app and everything else the reader is doing.
    #[cfg(unix)]
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, 10);
    }
    let mut out = std::io::stdout().lock();
    let engine = match super::load(dir, cores) {
        Ok(e) => e,
        Err(error) => {
            say(&mut out, &Reply { error: Some(error), ..Default::default() });
            return 1;
        }
    };
    if !say(&mut out, &Reply { ready: Some(true), ..Default::default() }) {
        return 0;
    }
    let mut input = std::io::stdin().lock();
    loop {
        let mut size = [0u8; 8];
        if input.read_exact(&mut size).is_err() {
            return 0;
        }
        let width = u32::from_le_bytes(size[..4].try_into().unwrap()) as usize;
        let height = u32::from_le_bytes(size[4..].try_into().unwrap()) as usize;
        if width.saturating_mul(height) > MAX_PIXELS {
            say(&mut out, &Reply { error: Some("The page is too large to read.".into()), ..Default::default() });
            return 1;
        }
        let mut data = vec![0u8; width * height];
        if input.read_exact(&mut data).is_err() {
            return 0;
        }
        let reply = match read(&engine, width, height, &data) {
            Ok(lines) => Reply { lines: Some(lines), ..Default::default() },
            Err(error) => Reply { error: Some(error), ..Default::default() },
        };
        if !say(&mut out, &reply) {
            return 0;
        }
    }
}

fn read(engine: &Engine, width: usize, height: usize, data: &[u8]) -> Result<Vec<Line>, String> {
    engine
        .read(&Gray { width, height, data })
        .map_err(|e| format!("The text on this page couldn't be read: {e}"))
}

// ---- The app's side ----

struct Pipes {
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

/// The worker as the app sees it: started on first use and again after a crash.
#[derive(Default)]
pub struct Worker {
    /// Used by one page at a time.
    pipes: Mutex<Option<Pipes>>,
    /// Apart from the pipes, so a stop can end it while a page is being read.
    child: Mutex<Option<Child>>,
}

impl Worker {
    fn ensure(&self, pipes: &mut Option<Pipes>, dir: &Path, cores: usize) -> Result<(), String> {
        if pipes.is_some() {
            return Ok(());
        }
        let exe = std::env::current_exe().map_err(|e| format!("The text recognizer couldn't start: {e}"))?;
        let mut command = Command::new(exe);
        command
            .arg(FLAG)
            .arg(dir)
            .arg(cores.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
            command.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
        }
        let mut child = command.spawn().map_err(|e| format!("The text recognizer couldn't start: {e}"))?;
        let mut started = Pipes {
            stdin: child.stdin.take().expect("piped"),
            stdout: BufReader::new(child.stdout.take().expect("piped")),
        };
        *self.child.lock().unwrap() = Some(child);
        match self.answer(&mut started) {
            Ok(Reply { ready: Some(true), .. }) => {
                *pipes = Some(started);
                Ok(())
            }
            Ok(reply) => {
                self.stop();
                Err(reply.error.unwrap_or_else(|| "The text recognizer didn't start.".into()))
            }
            Err(e) => Err(e),
        }
    }

    fn answer(&self, pipes: &mut Pipes) -> Result<Reply, String> {
        let mut line = String::new();
        match pipes.stdout.read_line(&mut line) {
            Ok(n) if n > 0 => serde_json::from_str(&line).map_err(|e| format!("The text recognizer answered oddly: {e}")),
            _ => Err(self.ended()),
        }
    }

    /// Why the worker went away, once it has.
    fn ended(&self) -> String {
        let status = self.child.lock().unwrap().take().and_then(|mut c| {
            let _ = c.kill();
            c.wait().ok()
        });
        match status {
            Some(s) => format!("The text recognizer stopped unexpectedly ({s})."),
            None => "The text recognizer was stopped.".into(),
        }
    }

    /// The text lines on a page picture, one byte of grey a pixel.
    pub fn read(&self, dir: &Path, cores: usize, width: u32, height: u32, gray: &[u8]) -> Result<Vec<Line>, String> {
        if gray.len() != width as usize * height as usize {
            return Err("The page picture has the wrong size.".into());
        }
        let mut guard = self.pipes.lock().unwrap();
        self.ensure(&mut guard, dir, cores)?;
        let result = (|| {
            let pipes = guard.as_mut().expect("started");
            let sent = pipes
                .stdin
                .write_all(&width.to_le_bytes())
                .and_then(|_| pipes.stdin.write_all(&height.to_le_bytes()))
                .and_then(|_| pipes.stdin.write_all(gray))
                .and_then(|_| pipes.stdin.flush());
            if sent.is_err() {
                return Err(self.ended());
            }
            let reply = self.answer(pipes)?;
            match (reply.lines, reply.error) {
                (Some(lines), _) => Ok(lines),
                (None, Some(error)) => Err(error),
                (None, None) => Err("The text recognizer answered nothing.".into()),
            }
        })();
        if result.is_err() && self.child.lock().unwrap().is_none() {
            *guard = None;
        }
        result
    }

    /// Whether a page is being read now.
    pub fn busy(&self) -> bool {
        self.pipes.try_lock().is_err()
    }

    /// Stops the worker, freeing its memory. The next page starts it again.
    pub fn stop(&self) {
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        // A page under way finds the pipes closed and clears them itself.
        if let Ok(mut pipes) = self.pipes.try_lock() {
            *pipes = None;
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.stop();
    }
}
