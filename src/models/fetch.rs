//! Downloading one model: into `<file>.part` beside it, resumed with a Range request, hashed
//! while it streams, and renamed into place, without replacing anything, once it is the pinned
//! bytes. TLS is Windows' own (SChannel, through native-tls), with the system's root store.
//!
//! Every step works from what is on disk, so a download stopped anywhere (cancelled, killed, a
//! dropped connection) resumes from its part file, which is hashed again first.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use fs2::FileExt;
use sha2::{Digest, Sha256};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

use super::{CHUNK, Installed, Spec, Stamp, check, hash_into, part_path, path_in, write_record};

/// Why a model was not downloaded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Failure {
    /// No answer, a refusal, a cut-off transfer or an HTTP error, after the retries.
    Network(String),
    /// What arrived is not the pinned bytes. The part file was removed.
    Mismatch(String),
    /// The models folder or the part file could not be written.
    Unwritable(String),
    /// Another process is downloading this model into the same part file.
    Busy,
}

/// Consecutive attempts that may fail without a byte arriving before the download gives up.
const ATTEMPTS: u32 = 4;
/// Times a server may refuse to continue a part file before the download gives up.
const RESTARTS: u32 = 2;

/// The HTTP client: `https` only (plain `http` only for the debug build's test table), the
/// system's proxy settings from the environment, and generous but finite waits.
pub fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .https_only(!super::plain_http_allowed())
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .http_status_as_error(false)
        .timeout_connect(Some(Duration::from_secs(30)))
        .timeout_recv_response(Some(Duration::from_secs(60)))
        .timeout_per_read(Some(Duration::from_secs(60)))
        .user_agent(format!("onetake-cli/{}", crate::cli::VERSION))
        .build()
        .into()
}

/// Downloads `spec` into `directory`. `progress` hears the model's bytes on disk so far, the
/// resumed part included, each time they grow.
pub fn fetch(
    agent: &ureq::Agent,
    spec: &Spec,
    directory: &Path,
    progress: &mut dyn FnMut(u64),
) -> Result<(), Failure> {
    let unwritable = |error: std::io::Error| -> Failure { Failure::Unwritable(error.to_string()) };
    let part: PathBuf = part_path(directory, spec);
    let mut file: File = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&part)
        .map_err(unwritable)?;
    if file.try_lock_exclusive().is_err() {
        return Err(Failure::Busy);
    }
    let mut hasher: Sha256 = Sha256::new();
    let mut have: u64 = file.metadata().map_err(unwritable)?.len();
    if have > spec.bytes {
        have = restart(&mut file, &mut hasher).map_err(unwritable)?;
    } else {
        file.seek(SeekFrom::Start(0)).map_err(unwritable)?;
        let read: u64 = hash_into(&mut (&file).take(have), &mut hasher).map_err(unwritable)?;
        if read != have {
            have = restart(&mut file, &mut hasher).map_err(unwritable)?;
        }
    }
    progress(have);
    let mut failures: u32 = 0;
    let mut restarts: u32 = 0;
    while have < spec.bytes {
        match transfer(agent, spec, &mut file, &mut hasher, &mut have, progress) {
            Ok(()) => failures = 0,
            Err(Step::Restart) if have == 0 || restarts >= RESTARTS => {
                return Err(Failure::Network(format!(
                    "{} would not continue the download from byte {have}",
                    spec.url
                )));
            }
            Err(Step::Restart) => {
                restarts += 1;
                have = restart(&mut file, &mut hasher).map_err(unwritable)?;
                progress(have);
            }
            Err(Step::Fatal(failure)) => {
                if matches!(failure, Failure::Mismatch(_)) {
                    drop(file);
                    let _ = std::fs::remove_file(&part);
                }
                return Err(failure);
            }
            Err(Step::Retry {
                message,
                progressed,
            }) => {
                failures = if progressed { 1 } else { failures + 1 };
                if failures >= ATTEMPTS {
                    return Err(Failure::Network(message));
                }
                std::thread::sleep(Duration::from_secs(u64::from(failures)));
            }
        }
    }
    let digest: [u8; 32] = hasher.finalize().into();
    if digest != spec.sha256 {
        drop(file);
        let _ = std::fs::remove_file(&part);
        return Err(Failure::Mismatch(format!(
            "{} has SHA-256 {}, not the pinned {}",
            spec.file,
            super::hex(&digest),
            super::hex(&spec.sha256)
        )));
    }
    file.sync_all().map_err(unwritable)?;
    drop(file);
    place(spec, directory, &part, digest)
}

/// What one request ended with, when it did not bring the rest of the file.
enum Step {
    /// The server does not continue this part file: start it again from nothing.
    Restart,
    /// Try again from the part file; `progressed` when bytes arrived before it failed.
    Retry {
        message: String,
        progressed: bool,
    },
    Fatal(Failure),
}

/// One request for the bytes after `have`, written to the part file as they arrive.
fn transfer(
    agent: &ureq::Agent,
    spec: &Spec,
    file: &mut File,
    hasher: &mut Sha256,
    have: &mut u64,
    progress: &mut dyn FnMut(u64),
) -> Result<(), Step> {
    let mut request: ureq::RequestBuilder<ureq::typestate::WithoutBody> = agent.get(&spec.url);
    if *have > 0 {
        request = request.header("Range", format!("bytes={have}-"));
    }
    let retry = |message: String| -> Step {
        Step::Retry {
            message,
            progressed: false,
        }
    };
    let mut response: ureq::http::Response<ureq::Body> = match request.call() {
        Ok(response) => response,
        Err(ureq::Error::RequireHttpsOnly(url)) => {
            return Err(Step::Fatal(Failure::Network(format!(
                "Refused a plain-http address: {url}"
            ))));
        }
        Err(error) => return Err(retry(error.to_string())),
    };
    let status: u16 = response.status().as_u16();
    let header = |name: &str| -> Option<String> {
        response
            .headers()
            .get(name)
            .and_then(|v: &ureq::http::HeaderValue| -> Option<&str> { v.to_str().ok() })
            .map(str::to_owned)
    };
    let other_size = |size: u64| -> Step {
        Step::Fatal(Failure::Mismatch(format!(
            "{} is {size} bytes, not the pinned {}",
            spec.url, spec.bytes
        )))
    };
    match status {
        200 => {
            if let Some(size) = header("Content-Length")
                .and_then(|v: String| -> Option<u64> { v.trim().parse().ok() })
                && size != spec.bytes
            {
                return Err(other_size(size));
            }
            if *have > 0 {
                return Err(Step::Restart);
            }
        }
        206 => match header("Content-Range").as_deref().and_then(content_range) {
            Some((_, total)) if total != spec.bytes => return Err(other_size(total)),
            Some((start, _)) if start == *have => {}
            _ => return Err(Step::Restart),
        },
        416 => return Err(Step::Restart),
        408 | 429 | 500..=599 => return Err(retry(format!("HTTP {status} from {}", spec.url))),
        _ => {
            return Err(Step::Fatal(Failure::Network(format!(
                "HTTP {status} from {}",
                spec.url
            ))));
        }
    }
    let fail =
        |error: std::io::Error| -> Step { Step::Fatal(Failure::Unwritable(error.to_string())) };
    file.seek(SeekFrom::Start(*have)).map_err(fail)?;
    let mut reader: ureq::BodyReader<'_> = response.body_mut().as_reader();
    let mut buffer: Vec<u8> = vec![0; CHUNK / 4];
    let started: u64 = *have;
    loop {
        let read: usize = match reader.read(&mut buffer) {
            Ok(0) if *have == spec.bytes => return Ok(()),
            Ok(0) => {
                return Err(Step::Retry {
                    message: format!("{} ended after {have} of {} bytes", spec.url, spec.bytes),
                    progressed: *have > started,
                });
            }
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => {
                return Err(Step::Retry {
                    message: error.to_string(),
                    progressed: *have > started,
                });
            }
        };
        if *have + read as u64 > spec.bytes {
            return Err(Step::Fatal(Failure::Mismatch(format!(
                "{} sent more than the pinned {} bytes",
                spec.url, spec.bytes
            ))));
        }
        file.write_all(&buffer[..read]).map_err(fail)?;
        hasher.update(&buffer[..read]);
        *have += read as u64;
        progress(*have);
    }
}

/// Empties the part file and the hash, for a download from the first byte.
fn restart(file: &mut File, hasher: &mut Sha256) -> std::io::Result<u64> {
    file.set_len(0)?;
    file.seek(SeekFrom::Start(0))?;
    *hasher = Sha256::new();
    Ok(0)
}

/// `bytes START-END/TOTAL` as (START, TOTAL).
fn content_range(value: &str) -> Option<(u64, u64)> {
    let rest: &str = value.trim().strip_prefix("bytes ")?;
    let (range, total): (&str, &str) = rest.split_once('/')?;
    let (start, _end): (&str, &str) = range.split_once('-')?;
    Some((start.trim().parse().ok()?, total.trim().parse().ok()?))
}

/// Puts a verified part file at the model's name without replacing anything. A file already
/// there that is not the pinned one is removed first: it is in OneTake's own models folder
/// under the pinned name, it is never loaded, and the person asked for the download that
/// replaces it. One that is the pinned file (another download finished first) makes this part
/// file redundant.
fn place(spec: &Spec, directory: &Path, part: &Path, digest: [u8; 32]) -> Result<(), Failure> {
    let unwritable = |error: std::io::Error| -> Failure { Failure::Unwritable(error.to_string()) };
    let target: PathBuf = path_in(directory, spec);
    match check(spec, directory).map_err(unwritable)? {
        Installed::Ready => {
            let _ = std::fs::remove_file(part);
            return Ok(());
        }
        Installed::Damaged => std::fs::remove_file(&target).map_err(unwritable)?,
        Installed::Missing { .. } => {}
    }
    if let Err(error) = crate::storage::rename_without_replace(part, &target) {
        if check(spec, directory).map_err(unwritable)? == Installed::Ready {
            let _ = std::fs::remove_file(part);
            return Ok(());
        }
        return Err(unwritable(error));
    }
    let metadata: std::fs::Metadata = std::fs::metadata(&target).map_err(unwritable)?;
    // Only a speed-up: without the record the first load hashes the file once.
    let _ = write_record(directory, spec, Stamp::of(&metadata), digest);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::content_range;

    #[test]
    fn content_range_reads_start_and_total() -> () {
        assert_eq!(content_range("bytes 100-199/1000"), Some((100, 1000)));
        assert_eq!(content_range(" bytes 0-0/1 "), Some((0, 1)));
        assert_eq!(content_range("bytes */1000"), None);
        assert_eq!(content_range("items 1-2/3"), None);
    }
}
