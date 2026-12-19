//! The speech model: NVIDIA's Parakeet TDT 0.6B v3 (CC BY 4.0), quantised to 4 bits, fetched
//! once from Hugging Face at a fixed revision and checked against its known hash.

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use crate::download::{Pack, Remote};

pub use crate::download::CANCELLED;

pub const FILE: &str = "parakeet-tdt-0.6b-v3-Q4_K_M.gguf";
pub const SIZE: u64 = 485_425_504;

static PACK: Pack = Pack {
    what: "the speech model",
    files: &[Remote {
        file: FILE,
        url: "https://huggingface.co/handy-computer/parakeet-tdt-0.6b-v3-gguf/resolve/d8d8c32cb2017c57e5307767343e97870f8a7f53/parakeet-tdt-0.6b-v3-Q4_K_M.gguf",
        size: SIZE,
        sha256: "b68557be1e3c40207fd7c4bd9d63f1d3316b963f15325bfb0cc16a8bb0ffd181",
    }],
};

/// The model's path, once it is downloaded.
pub fn installed(dir: &Path) -> Option<PathBuf> {
    PACK.installed(dir).then(|| dir.join(FILE))
}

/// How much of an interrupted download is already here.
pub fn partial(dir: &Path) -> u64 {
    if PACK.installed(dir) { 0 } else { PACK.partial(dir) }
}

pub fn remove(dir: &Path) -> Result<(), String> {
    PACK.remove(dir)
}

/// Downloads the model into `dir`, carrying on from an interrupted download. `progress` gets the
/// bytes so far. Returns [`CANCELLED`] as the error when `cancel` is set.
pub async fn download(dir: &Path, cancel: &AtomicBool, progress: impl Fn(u64)) -> Result<PathBuf, String> {
    PACK.download(dir, cancel, progress).await?;
    Ok(dir.join(FILE))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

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
