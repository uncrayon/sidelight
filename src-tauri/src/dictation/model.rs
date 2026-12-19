//! The speech model: NVIDIA's Parakeet TDT 0.6B v3 (CC BY 4.0), quantised to 4 bits, fetched
//! once from Hugging Face at a fixed revision and checked against its known hash.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use futures_util::StreamExt;
use sha2::{Digest, Sha256};

pub const FILE: &str = "parakeet-tdt-0.6b-v3-Q4_K_M.gguf";
pub const SIZE: u64 = 485_425_504;
const URL: &str = "https://huggingface.co/handy-computer/parakeet-tdt-0.6b-v3-gguf/resolve/d8d8c32cb2017c57e5307767343e97870f8a7f53/parakeet-tdt-0.6b-v3-Q4_K_M.gguf";
const SHA256: &str = "b68557be1e3c40207fd7c4bd9d63f1d3316b963f15325bfb0cc16a8bb0ffd181";

pub const CANCELLED: &str = "cancelled";

fn part(dir: &Path) -> PathBuf {
    dir.join(format!("{FILE}.part"))
}

/// The model's path, once it is downloaded.
pub fn installed(dir: &Path) -> Option<PathBuf> {
    let path = dir.join(FILE);
    (std::fs::metadata(&path).ok()?.len() == SIZE).then_some(path)
}

/// How much of an interrupted download is already here.
pub fn partial(dir: &Path) -> u64 {
    std::fs::metadata(part(dir)).map(|m| m.len()).unwrap_or(0)
}

pub fn remove(dir: &Path) -> Result<(), String> {
    for path in [dir.join(FILE), part(dir)] {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("The speech model couldn't be removed: {e}")),
        }
    }
    Ok(())
}

/// Downloads the model into `dir`, carrying on from an interrupted download. `progress` gets the
/// bytes so far. Returns [`CANCELLED`] as the error when `cancel` is set.
pub async fn download(dir: &Path, cancel: &AtomicBool, progress: impl Fn(u64)) -> Result<PathBuf, String> {
    if let Some(path) = installed(dir) {
        return Ok(path);
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("Couldn't make a folder for the speech model: {e}"))?;
    let part = part(dir);
    let mut have = partial(dir);
    if have > SIZE {
        let _ = std::fs::remove_file(&part);
        have = 0;
    }
    if have < SIZE {
        fetch(&part, have, cancel, &progress).await?;
    }
    progress(SIZE);
    let checked = part.clone();
    let hash = tauri::async_runtime::spawn_blocking(move || sha256(&checked))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("Couldn't check the speech model: {e}"))?;
    if hash != SHA256 {
        let _ = std::fs::remove_file(&part);
        return Err("The speech model arrived damaged and was deleted. Try again.".into());
    }
    let path = dir.join(FILE);
    std::fs::rename(&part, &path).map_err(|e| format!("Couldn't save the speech model: {e}"))?;
    Ok(path)
}

async fn fetch(part: &Path, mut have: u64, cancel: &AtomicBool, progress: &impl Fn(u64)) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .user_agent(concat!("Sidelight/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;
    let mut request = client.get(URL);
    if have > 0 {
        request = request.header(reqwest::header::RANGE, format!("bytes={have}-"));
    }
    let response = request.send().await.map_err(|e| failed(&e))?;
    let status = response.status();
    let append = match status.as_u16() {
        206 => true,
        200 => {
            have = 0;
            false
        }
        _ => return Err(format!("The speech model couldn't be downloaded (the server said {status}). Try again later.")),
    };
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(part)
        .map_err(|e| format!("Couldn't save the speech model: {e}"))?;
    let mut stream = response.bytes_stream();
    let mut shown = 0;
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            return Err(CANCELLED.into());
        }
        let chunk = chunk.map_err(|e| failed(&e))?;
        file.write_all(&chunk).map_err(|e| format!("Couldn't save the speech model: {e}"))?;
        have += chunk.len() as u64;
        if have - shown >= 1 << 20 {
            shown = have;
            progress(have);
        }
    }
    file.flush().map_err(|e| format!("Couldn't save the speech model: {e}"))?;
    if have < SIZE {
        return Err("The download stopped before the end. Try again to carry on from there.".into());
    }
    Ok(())
}

fn failed(e: &reqwest::Error) -> String {
    format!("The speech model couldn't be downloaded. Check the internet connection and try again to carry on. ({e})")
}

fn sha256(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_files() {
        let dir = std::env::temp_dir().join(format!("sidelight-hash-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("abc");
        std::fs::write(&path, b"abc").unwrap();
        assert_eq!(sha256(&path).unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert!(installed(&dir).is_none());
        assert_eq!(partial(&dir), 0);
        remove(&dir).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Downloads the real model (485 MB) into `$SIDELIGHT_SPEECH_DIR`, stopping once part way to
    /// check that the download carries on from there. Run it with
    /// `SIDELIGHT_SPEECH_DIR=… cargo test --lib downloads_model -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn downloads_model() {
        let dir = PathBuf::from(std::env::var("SIDELIGHT_SPEECH_DIR").expect("set SIDELIGHT_SPEECH_DIR"));
        if installed(&dir).is_none() && partial(&dir) < 40 << 20 {
            let cancel = AtomicBool::new(false);
            let stop = |have: u64| {
                if have >= 40 << 20 {
                    cancel.store(true, Ordering::SeqCst);
                }
            };
            let first = tauri::async_runtime::block_on(download(&dir, &cancel, stop));
            assert_eq!(first.unwrap_err(), CANCELLED);
            println!("stopped at {} bytes", partial(&dir));
        }
        let cancel = AtomicBool::new(false);
        let path = tauri::async_runtime::block_on(download(&dir, &cancel, |_| {})).unwrap();
        assert_eq!(installed(&dir), Some(path));
        assert_eq!(partial(&dir), 0);
    }
}
