//! The speech engine, in a process of its own so a crash in it can't take the app down.
//!
//! The app starts its own binary with `--dictation-worker <model>`. The worker loads the model
//! once and says whether it could on its first line, then turns each recording it is sent into
//! text. A recording goes in as its length in samples (u32, little-endian) followed by the
//! 16 kHz mono samples (f32, little-endian); each answer comes back as one JSON line.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const FLAG: &str = "--dictation-worker";

#[derive(Serialize, Deserialize, Default)]
struct Reply {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ready: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Why this computer's processor can't run the engine, if it can't. Linux and Windows builds
/// assume AVX2-era x86 processors (2013 on), macOS Intel builds AVX ones (2011 on); an older one
/// would crash on the first instruction it lacks.
pub fn cpu_problem() -> Option<String> {
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    {
        let needed: Vec<(&str, bool)> = if cfg!(target_os = "macos") {
            vec![("AVX", std::arch::is_x86_feature_detected!("avx")), ("F16C", std::arch::is_x86_feature_detected!("f16c"))]
        } else {
            vec![
                ("AVX2", std::arch::is_x86_feature_detected!("avx2")),
                ("FMA", std::arch::is_x86_feature_detected!("fma")),
                ("F16C", std::arch::is_x86_feature_detected!("f16c")),
            ]
        };
        let missing: Vec<&str> = needed.into_iter().filter(|(_, has)| !has).map(|(name, _)| name).collect();
        if !missing.is_empty() {
            return Some(format!(
                "This computer's processor is too old for dictation: it lacks {}.",
                missing.join(" and ")
            ));
        }
    }
    None
}

// ---- The worker process ----

/// Runs the worker if the app was started as one, and returns its exit code.
pub fn serve_if_asked() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next()? != FLAG {
        return None;
    }
    let path = PathBuf::from(args.next()?);
    Some(serve(&path))
}

fn say(out: &mut impl Write, reply: &Reply) -> bool {
    serde_json::to_writer(&mut *out, reply).is_ok() && out.write_all(b"\n").is_ok() && out.flush().is_ok()
}

fn serve(path: &Path) -> i32 {
    transcribe_cpp::disable_logging();
    let mut out = std::io::stdout().lock();
    let mut session = match load(path) {
        Ok(s) => s,
        Err(error) => {
            say(&mut out, &Reply { error: Some(error), ..Default::default() });
            return 1;
        }
    };
    // The longest stretch the model takes at once, in samples; longer recordings go in pieces.
    let longest = session
        .limits()
        .ok()
        .map(|l| l.effective_max_audio_ms)
        .filter(|&ms| ms > 0)
        .map(|ms| (ms as usize).saturating_mul(16).max(16_000));
    if !say(&mut out, &Reply { ready: Some(true), ..Default::default() }) {
        return 0;
    }
    let mut input = std::io::stdin().lock();
    loop {
        let mut len = [0u8; 4];
        if input.read_exact(&mut len).is_err() {
            return 0;
        }
        let mut bytes = vec![0u8; u32::from_le_bytes(len) as usize * 4];
        if input.read_exact(&mut bytes).is_err() {
            return 0;
        }
        let pcm: Vec<f32> = bytes.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect();
        let reply = match transcribe(&mut session, &pcm, longest) {
            Ok(text) => Reply { text: Some(text), ..Default::default() },
            Err(error) => Reply { error: Some(error), ..Default::default() },
        };
        if !say(&mut out, &reply) {
            return 0;
        }
    }
}

fn load(path: &Path) -> Result<transcribe_cpp::Session, String> {
    use transcribe_cpp::{Backend, Model, ModelOptions};
    // The GPU only where it is dependable: Apple silicon. Elsewhere GPU drivers were the main
    // cause of crashes in apps that tried them.
    let backends: &[Backend] = if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        &[Backend::Auto, Backend::Cpu]
    } else {
        &[Backend::Cpu]
    };
    let mut last = String::new();
    for backend in backends {
        let options = ModelOptions { backend: *backend, ..Default::default() };
        match Model::load_with(path, &options).and_then(|m| m.session()) {
            Ok(session) => return Ok(session),
            Err(e) => last = e.to_string(),
        }
    }
    Err(format!("The speech model couldn't be loaded: {last}"))
}

fn transcribe(session: &mut transcribe_cpp::Session, pcm: &[f32], longest: Option<usize>) -> Result<String, String> {
    let options = transcribe_cpp::RunOptions::default();
    let mut text = String::new();
    for piece in pcm.chunks(longest.unwrap_or(pcm.len()).max(1)) {
        let said = session.run(piece, &options).map_err(|e| format!("The speech couldn't be turned into text: {e}"))?;
        let said = said.text.trim();
        if !said.is_empty() {
            if !text.is_empty() {
                text.push(' ');
            }
            text.push_str(said);
        }
    }
    Ok(text)
}

// ---- The app's side ----

struct Pipes {
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

/// The worker as the app sees it: started on first use, kept while dictation is in use, and
/// started again after a crash.
#[derive(Default)]
pub struct Engine {
    /// Used by one transcription at a time.
    pipes: Mutex<Option<Pipes>>,
    /// Apart from the pipes, so a cancel can stop it while a transcription waits.
    child: Mutex<Option<Child>>,
    busy: AtomicBool,
}

impl Engine {
    /// Starts the worker and loads the model, if that isn't done yet. Slow the first time.
    pub fn warm(&self, model: &Path) -> Result<(), String> {
        let mut pipes = self.pipes.lock().unwrap();
        self.ensure(&mut pipes, model)
    }

    fn ensure(&self, pipes: &mut Option<Pipes>, model: &Path) -> Result<(), String> {
        if pipes.is_some() {
            return Ok(());
        }
        let exe = std::env::current_exe().map_err(|e| format!("The speech engine couldn't start: {e}"))?;
        let mut command = Command::new(exe);
        command.arg(FLAG).arg(model).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn().map_err(|e| format!("The speech engine couldn't start: {e}"))?;
        let mut started = Pipes {
            stdin: child.stdin.take().expect("piped"),
            stdout: BufReader::new(child.stdout.take().expect("piped")),
        };
        *self.child.lock().unwrap() = Some(child);
        match self.read(&mut started) {
            Ok(Reply { ready: Some(true), .. }) => {
                *pipes = Some(started);
                Ok(())
            }
            Ok(reply) => {
                self.stop();
                Err(reply.error.unwrap_or_else(|| "The speech engine didn't start.".into()))
            }
            Err(e) => Err(e),
        }
    }

    fn read(&self, pipes: &mut Pipes) -> Result<Reply, String> {
        let mut line = String::new();
        match pipes.stdout.read_line(&mut line) {
            Ok(n) if n > 0 => serde_json::from_str(&line).map_err(|e| format!("The speech engine answered oddly: {e}")),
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
            Some(s) if illegal_instruction(&s) => {
                "The speech engine stopped: this computer's processor can't run it.".into()
            }
            Some(s) => format!("The speech engine stopped unexpectedly ({s}). Try again."),
            None => "The speech engine was stopped.".into(),
        }
    }

    /// Turns a 16 kHz mono recording into text.
    pub fn transcribe(&self, model: &Path, pcm: &[f32]) -> Result<String, String> {
        let mut guard = self.pipes.lock().unwrap();
        self.ensure(&mut guard, model)?;
        self.busy.store(true, Ordering::SeqCst);
        let result = (|| {
            let pipes = guard.as_mut().expect("started");
            let mut frame = Vec::with_capacity(4 + pcm.len() * 4);
            frame.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
            for s in pcm {
                frame.extend_from_slice(&s.to_le_bytes());
            }
            if pipes.stdin.write_all(&frame).and_then(|_| pipes.stdin.flush()).is_err() {
                return Err(self.ended());
            }
            let reply = self.read(pipes)?;
            match (reply.text, reply.error) {
                (Some(text), _) => Ok(text),
                (None, Some(error)) => Err(error),
                (None, None) => Err("The speech engine answered nothing.".into()),
            }
        })();
        self.busy.store(false, Ordering::SeqCst);
        if result.is_err() && self.child.lock().unwrap().is_none() {
            *guard = None;
        }
        result
    }

    /// Whether a transcription is under way.
    pub fn busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    /// Stops the worker, freeing its memory. The next use starts it again.
    pub fn stop(&self) {
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        // A transcription under way finds the pipes closed and clears them itself.
        if let Ok(mut pipes) = self.pipes.try_lock() {
            *pipes = None;
        }
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.stop();
    }
}

fn illegal_instruction(status: &std::process::ExitStatus) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        status.signal() == Some(4)
    }
    #[cfg(windows)]
    {
        // STATUS_ILLEGAL_INSTRUCTION
        status.code() == Some(0xC000_001Du32 as i32)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = status;
        false
    }
}
