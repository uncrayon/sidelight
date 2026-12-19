//! Models Sidelight downloads on the reader's say-so: fetched once from a fixed address, checked
//! against their known hashes, and carried on from where an interrupted download stopped.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use futures_util::StreamExt;
use sha2::{Digest, Sha256};

pub const CANCELLED: &str = "cancelled";

/// One file to fetch.
pub struct Remote {
    pub file: &'static str,
    pub url: &'static str,
    pub size: u64,
    pub sha256: &'static str,
}

/// The files of one model, under a name for messages: "the speech model".
pub struct Pack {
    pub what: &'static str,
    pub files: &'static [Remote],
}

impl Pack {
    pub fn size(&self) -> u64 {
        self.files.iter().map(|f| f.size).sum()
    }

    /// Whether every file is here, whole.
    pub fn installed(&self, dir: &Path) -> bool {
        self.files.iter().all(|f| whole(dir, f))
    }

    /// How much is already here: whole files and interrupted downloads.
    pub fn partial(&self, dir: &Path) -> u64 {
        self.files
            .iter()
            .map(|f| if whole(dir, f) { f.size } else { std::fs::metadata(part(dir, f)).map(|m| m.len().min(f.size)).unwrap_or(0) })
            .sum()
    }

    pub fn remove(&self, dir: &Path) -> Result<(), String> {
        for f in self.files {
            for path in [dir.join(f.file), part(dir, f)] {
                match std::fs::remove_file(&path) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(format!("{} couldn't be removed: {e}", capital(self.what))),
                }
            }
        }
        Ok(())
    }

    /// Downloads every file into `dir`. `progress` gets the bytes so far, of all the files.
    /// Returns [`CANCELLED`] as the error when `cancel` is set.
    pub async fn download(&self, dir: &Path, cancel: &AtomicBool, progress: impl Fn(u64)) -> Result<(), String> {
        std::fs::create_dir_all(dir).map_err(|e| format!("Couldn't make a folder for {}: {e}", self.what))?;
        let mut before = 0;
        for f in self.files {
            if !whole(dir, f) {
                let path = part(dir, f);
                let mut have = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                if have > f.size {
                    let _ = std::fs::remove_file(&path);
                    have = 0;
                }
                if have < f.size {
                    self.fetch(f, &path, have, cancel, &|n| progress(before + n)).await?;
                }
                let checked = path.clone();
                let hash = tauri::async_runtime::spawn_blocking(move || sha256(&checked))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| format!("Couldn't check {}: {e}", self.what))?;
                if hash != f.sha256 {
                    let _ = std::fs::remove_file(&path);
                    return Err(format!("{} arrived damaged and was deleted. Try again.", capital(self.what)));
                }
                std::fs::rename(&path, dir.join(f.file)).map_err(|e| format!("Couldn't save {}: {e}", self.what))?;
            }
            before += f.size;
            progress(before);
        }
        Ok(())
    }

    async fn fetch(&self, f: &Remote, part: &Path, mut have: u64, cancel: &AtomicBool, progress: &impl Fn(u64)) -> Result<(), String> {
        let failed = |e: &reqwest::Error| {
            format!("{} couldn't be downloaded. Check the internet connection and try again to carry on. ({e})", capital(self.what))
        };
        let saving = |e: std::io::Error| format!("Couldn't save {}: {e}", self.what);
        let client = reqwest::Client::builder()
            .user_agent(concat!("Sidelight/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(20))
            .read_timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| e.to_string())?;
        let mut request = client.get(f.url);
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
            _ => return Err(format!("{} couldn't be downloaded (the server said {status}). Try again later.", capital(self.what))),
        };
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .append(append)
            .truncate(!append)
            .open(part)
            .map_err(saving)?;
        let mut stream = response.bytes_stream();
        let mut shown = 0;
        while let Some(chunk) = stream.next().await {
            if cancel.load(Ordering::SeqCst) {
                return Err(CANCELLED.into());
            }
            let chunk = chunk.map_err(|e| failed(&e))?;
            file.write_all(&chunk).map_err(saving)?;
            have += chunk.len() as u64;
            if have - shown >= 1 << 18 {
                shown = have;
                progress(have);
            }
        }
        file.flush().map_err(saving)?;
        if have < f.size {
            return Err("The download stopped before the end. Try again to carry on from there.".into());
        }
        Ok(())
    }
}

fn part(dir: &Path, f: &Remote) -> PathBuf {
    dir.join(format!("{}.part", f.file))
}

fn whole(dir: &Path, f: &Remote) -> bool {
    std::fs::metadata(dir.join(f.file)).is_ok_and(|m| m.len() == f.size)
}

fn capital(s: &str) -> String {
    let mut c = s.chars();
    c.next().map(|first| first.to_uppercase().chain(c).collect()).unwrap_or_default()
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

    static PACK: Pack = Pack {
        what: "the test model",
        files: &[Remote { file: "abc", url: "", size: 3, sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" }],
    };

    #[test]
    fn hashes_and_counts_files() {
        let dir = std::env::temp_dir().join(format!("sidelight-hash-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!PACK.installed(&dir));
        std::fs::write(dir.join("abc.part"), b"ab").unwrap();
        assert_eq!(PACK.partial(&dir), 2);
        std::fs::write(dir.join("abc"), b"abc").unwrap();
        assert_eq!(sha256(&dir.join("abc")).unwrap(), PACK.files[0].sha256);
        assert!(PACK.installed(&dir));
        assert_eq!(PACK.partial(&dir), 3);
        // Already here: nothing is fetched.
        let cancel = AtomicBool::new(false);
        tauri::async_runtime::block_on(PACK.download(&dir, &cancel, |_| {})).unwrap();
        PACK.remove(&dir).unwrap();
        assert_eq!(PACK.partial(&dir), 0);
        assert_eq!(capital(PACK.what), "The test model");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
