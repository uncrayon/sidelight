//! Listening to the microphone while the reader dictates.
//!
//! The stream lives on a thread of its own (some systems' streams can't move between threads),
//! keeps the sound as mono at the device's own rate, and reports how loud it is a few times a
//! second for the meter. Stopping hands back 16 kHz mono, which speech models take.

use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{ErrorKind, FromSample, Sample, SampleFormat};

/// The rate speech models listen at.
pub const RATE: u32 = 16_000;
/// A dictation stops by itself after this long.
pub const LONGEST: Duration = Duration::from_secs(3 * 60);
/// How often the meter moves.
const TICK: Duration = Duration::from_millis(60);

pub struct Recording {
    stop: mpsc::Sender<()>,
    thread: JoinHandle<Captured>,
}

struct Captured {
    samples: Vec<f32>,
    rate: u32,
}

/// What the person can do about a microphone that won't open.
fn mic_error(e: &cpal::Error) -> String {
    match e.kind() {
        ErrorKind::PermissionDenied => if cfg!(target_os = "macos") {
            "Sidelight isn't allowed to use the microphone. Turn it on in System Settings › Privacy & Security › Microphone, then try again."
        } else if cfg!(windows) {
            "Sidelight isn't allowed to use the microphone. Turn on microphone access for desktop apps in Settings › Privacy & security › Microphone, then try again."
        } else {
            "Sidelight isn't allowed to use the microphone. Check your system's privacy settings, then try again."
        }
        .into(),
        ErrorKind::DeviceBusy => "The microphone is busy in another app. Close it there and try again.".into(),
        ErrorKind::DeviceNotAvailable | ErrorKind::HostUnavailable => "No microphone was found. Plug one in or turn it on, then try again.".into(),
        _ => format!("The microphone couldn't be opened: {e}"),
    }
}

/// Starts listening to the default microphone. `level` gets the loudness, 0 to 1, every tick
/// and `ended` is called once if it stops by itself (too long, or the device went away).
pub fn start(level: impl Fn(f32) + Send + 'static, ended: impl FnOnce(Option<String>) + Send + 'static) -> Result<Recording, String> {
    let (stop, stopped) = mpsc::channel::<()>();
    let (ready_tx, ready) = mpsc::sync_channel::<Result<(), String>>(1);
    let thread = std::thread::Builder::new()
        .name("dictation-mic".into())
        .spawn(move || {
            let buf = Arc::new(Mutex::new(Vec::<f32>::with_capacity(RATE as usize * 30)));
            let failed = Arc::new(Mutex::new(None::<String>));
            let opened = open(buf.clone(), failed.clone());
            let (stream, rate) = match opened {
                Ok(s) => s,
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                    return Captured { samples: vec![], rate: RATE };
                }
            };
            let _ = ready_tx.send(Ok(()));
            let began = Instant::now();
            let mut seen = 0;
            let ended_by_itself = loop {
                match stopped.recv_timeout(TICK) {
                    Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => break None,
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
                if let Some(e) = failed.lock().unwrap().take() {
                    break Some(e);
                }
                if began.elapsed() >= LONGEST {
                    break Some(String::new());
                }
                let samples = buf.lock().unwrap();
                let fresh = &samples[seen.min(samples.len())..];
                level(loudness(fresh));
                seen = samples.len();
            };
            drop(stream);
            if let Some(why) = ended_by_itself {
                ended((!why.is_empty()).then_some(why));
            }
            let samples = std::mem::take(&mut *buf.lock().unwrap());
            Captured { samples, rate }
        })
        .map_err(|e| e.to_string())?;
    match ready.recv() {
        Ok(Ok(())) => Ok(Recording { stop, thread }),
        Ok(Err(e)) => {
            let _ = thread.join();
            Err(e)
        }
        Err(_) => Err("The microphone stopped unexpectedly.".into()),
    }
}

impl Recording {
    /// Stops listening and returns what was said, as 16 kHz mono.
    pub fn finish(self) -> Vec<f32> {
        let _ = self.stop.send(());
        match self.thread.join() {
            Ok(c) => resample(&c.samples, c.rate, RATE),
            Err(_) => vec![],
        }
    }
}

type Opened = (cpal::Stream, u32);

fn open(buf: Arc<Mutex<Vec<f32>>>, failed: Arc<Mutex<Option<String>>>) -> Result<Opened, String> {
    let host = cpal::default_host();
    let device = host.default_input_device().ok_or("No microphone was found. Plug one in or turn it on, then try again.")?;
    let config = device.default_input_config().map_err(|e| mic_error(&e))?;
    let rate = config.sample_rate();
    let channels = config.channels().max(1) as usize;
    let on_error = move |e: cpal::Error| {
        // A rerouted default device or a dropped buffer keeps going; anything else ends it.
        if !matches!(e.kind(), ErrorKind::DeviceChanged | ErrorKind::Xrun | ErrorKind::RealtimeDenied) {
            *failed.lock().unwrap() = Some(mic_error(&e));
        }
    };
    let format = config.sample_format();
    let config: cpal::StreamConfig = config.into();
    let stream = match format {
        SampleFormat::F32 => build::<f32>(&device, &config, channels, buf, on_error),
        SampleFormat::I16 => build::<i16>(&device, &config, channels, buf, on_error),
        SampleFormat::I32 => build::<i32>(&device, &config, channels, buf, on_error),
        SampleFormat::U16 => build::<u16>(&device, &config, channels, buf, on_error),
        SampleFormat::I8 => build::<i8>(&device, &config, channels, buf, on_error),
        SampleFormat::U8 => build::<u8>(&device, &config, channels, buf, on_error),
        SampleFormat::F64 => build::<f64>(&device, &config, channels, buf, on_error),
        other => return Err(format!("The microphone sends sound as {other}, which Sidelight can't read.")),
    }
    .map_err(|e| mic_error(&e))?;
    stream.play().map_err(|e| mic_error(&e))?;
    Ok((stream, rate))
}

fn build<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    channels: usize,
    buf: Arc<Mutex<Vec<f32>>>,
    on_error: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<cpal::Stream, cpal::Error>
where
    T: Sample + cpal::SizedSample,
    f32: FromSample<T>,
{
    device.build_input_stream(
        *config,
        move |data: &[T], _: &cpal::InputCallbackInfo| {
            // Never wait in the audio callback: a frame missed while the meter reads is dropped.
            if let Ok(mut out) = buf.try_lock() {
                out.extend(data.chunks(channels).map(|frame| frame.iter().map(|s| f32::from_sample(*s)).sum::<f32>() / frame.len() as f32));
            }
        },
        on_error,
        None,
    )
}

/// How loud a stretch is, 0 to 1, on a scale that makes speech move the meter.
pub fn loudness(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let rms = (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt();
    // -60 dB is silence, -10 dB is loud speech.
    let db = 20.0 * rms.max(1e-6).log10();
    ((db + 60.0) / 50.0).clamp(0.0, 1.0)
}

/// Why a recording has nothing to turn into text, if it hasn't.
pub fn nothing_heard(samples: &[f32]) -> Option<&'static str> {
    let peak = samples.iter().fold(0f32, |m, s| m.max(s.abs()));
    if samples.len() < RATE as usize / 4 {
        Some("Nothing was heard. Speak after pressing the mic, then press Done.")
    } else if peak < 1e-4 {
        // A microphone the system keeps from the app sends exact silence rather than an error.
        Some(if cfg!(target_os = "macos") {
            "Nothing was heard. Check that the right microphone is on, and that Sidelight may use it in System Settings › Privacy & Security › Microphone."
        } else if cfg!(windows) {
            "Nothing was heard. Check that the right microphone is on, and that desktop apps may use it in Settings › Privacy & security › Microphone."
        } else {
            "Nothing was heard. Check that the right microphone is on and not muted."
        })
    } else if loudness(samples) < 0.1 {
        Some("Nothing was heard. Check that the right microphone is on, or speak closer to it.")
    } else {
        None
    }
}

/// Changes the rate, averaging over each output sample's span when going down so high
/// sounds don't fold into speech.
pub fn resample(input: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to || input.is_empty() {
        return input.to_vec();
    }
    let step = from as f64 / to as f64;
    let n = (input.len() as f64 / step).floor() as usize;
    (0..n)
        .map(|i| {
            let t = i as f64 * step;
            if step > 1.0 {
                let start = t.floor() as usize;
                let end = ((t + step).ceil() as usize).min(input.len()).max(start + 1);
                input[start..end].iter().sum::<f32>() / (end - start) as f32
            } else {
                let j = t.floor() as usize;
                let f = (t - j as f64) as f32;
                let a = input[j];
                let b = *input.get(j + 1).unwrap_or(&a);
                a + (b - a) * f
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resamples_to_speech_rate() {
        let tone: Vec<f32> = (0..48_000).map(|i| (i as f32 * 440.0 * std::f32::consts::TAU / 48_000.0).sin()).collect();
        let out = resample(&tone, 48_000, RATE);
        assert_eq!(out.len(), 16_000);
        // Still a tone at about the same loudness.
        let rms = (out.iter().map(|s| s * s).sum::<f32>() / out.len() as f32).sqrt();
        assert!((rms - 0.707).abs() < 0.05, "{rms}");
        assert_eq!(resample(&[0.5; 10], RATE, RATE), vec![0.5; 10]);
        assert_eq!(resample(&[0.0, 1.0], 8_000, RATE).len(), 4);
    }

    #[test]
    fn silence_and_speech_move_the_meter() {
        assert_eq!(loudness(&[]), 0.0);
        assert_eq!(loudness(&[0.0; 100]), 0.0);
        assert!(loudness(&[0.1; 100]) > 0.5);
        assert_eq!(loudness(&[1.0; 100]), 1.0);
    }

    #[test]
    fn tells_silence_from_speech() {
        assert!(nothing_heard(&[0.1; 100]).is_some(), "too short");
        assert!(nothing_heard(&vec![0.0; RATE as usize]).is_some());
        assert!(nothing_heard(&vec![0.0005; RATE as usize]).is_some());
        let speech: Vec<f32> = (0..RATE).map(|i| 0.1 * (i as f32 * 0.07).sin()).collect();
        assert_eq!(nothing_heard(&speech), None);
    }
}
