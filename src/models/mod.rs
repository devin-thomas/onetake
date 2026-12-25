//! The two speech models: the pinned table, where the files live, and the check that a file is
//! the pinned one before anything loads it.
//!
//! A model is the bytes in the table, nothing else: its size and SHA-256 are pinned, and a file
//! that differs is never handed to the recognizer. Hashing 750 MB takes seconds, so the result is
//! kept beside the file (`<file>.sha256.json`, with the size and modified time it was taken at)
//! and a file is hashed again only when either changes. Each model has its own record, so two
//! processes checking different models never write the same file.

#[cfg(windows)]
pub mod fetch;

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// What a model is for. The table holds exactly one model per role, in this order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    /// Words while a take records (streaming).
    Live,
    /// The second pass over a saved take.
    Final,
}

impl Role {
    pub const ALL: [Role; 2] = [Role::Live, Role::Final];

    fn index(self) -> usize {
        match self {
            Role::Live => 0,
            Role::Final => 1,
        }
    }
}

/// Who made a model and under what terms, for the notices and the models document.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Credit {
    pub title: String,
    pub license: String,
    pub license_url: String,
    /// The published conversion, at its pinned revision.
    pub source_url: String,
    /// The model it was converted from.
    pub converted_from: String,
}

/// A pinned speech model: the exact bytes OneTake loads and the address they are published at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Spec {
    pub role: Role,
    pub file: String,
    pub bytes: u64,
    pub sha256: [u8; 32],
    /// An `https` address that serves exactly these bytes (it may redirect, over `https` only).
    pub url: String,
    pub credit: Credit,
}

struct Pin {
    role: Role,
    file: &'static str,
    bytes: u64,
    sha256: &'static str,
    repo: &'static str,
    revision: &'static str,
    title: &'static str,
    license: &'static str,
    license_url: &'static str,
    converted_from: &'static str,
}

/// Verified 2026-12-24 against the copies OneTake was developed with, byte for byte.
const PINNED: [Pin; 2] = [
    Pin {
        role: Role::Live,
        file: "nemotron-3.5-asr-streaming-0.6b-Q8_0.gguf",
        bytes: 751_094_240,
        sha256: "b94545b313b3223fda7b2857a52681da813935c2127643d1e9ff0c23d988089c",
        repo: "handy-computer/nemotron-3.5-asr-streaming-0.6b-gguf",
        revision: "53ce288f69326b415aeef030cfcb02a08a8096dd",
        title: "Nemotron 3.5 ASR Streaming 0.6B (Q8_0)",
        license: "OpenMDW-1.1",
        license_url: "https://openmdw.ai/license/1-1/",
        converted_from: "nvidia/nemotron-3.5-asr-streaming-0.6b",
    },
    Pin {
        role: Role::Final,
        file: "parakeet-tdt-0.6b-v3-Q8_0.gguf",
        bytes: 739_508_576,
        sha256: "5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7",
        repo: "handy-computer/parakeet-tdt-0.6b-v3-gguf",
        revision: "d8d8c32cb2017c57e5307767343e97870f8a7f53",
        title: "Parakeet TDT 0.6B v3 (Q8_0)",
        license: "CC-BY-4.0",
        license_url: "https://creativecommons.org/licenses/by/4.0/",
        converted_from: "nvidia/parakeet-tdt-0.6b-v3",
    },
];

fn pinned(pin: &Pin) -> Spec {
    Spec {
        role: pin.role,
        file: pin.file.to_owned(),
        bytes: pin.bytes,
        sha256: unhex(pin.sha256).unwrap_or([0; 32]),
        url: format!(
            "https://huggingface.co/{}/resolve/{}/{}",
            pin.repo, pin.revision, pin.file
        ),
        credit: Credit {
            title: pin.title.to_owned(),
            license: pin.license.to_owned(),
            license_url: pin.license_url.to_owned(),
            source_url: format!("https://huggingface.co/{}/tree/{}", pin.repo, pin.revision),
            converted_from: format!("https://huggingface.co/{}", pin.converted_from),
        },
    }
}

/// The models this build loads, one per role in `Role::ALL` order.
pub fn table() -> &'static [Spec; 2] {
    static TABLE: OnceLock<[Spec; 2]> = OnceLock::new();
    TABLE.get_or_init(|| -> [Spec; 2] {
        #[cfg(debug_assertions)]
        if let Some(table) = test_table() {
            return table;
        }
        [pinned(&PINNED[0]), pinned(&PINNED[1])]
    })
}

pub fn spec(role: Role) -> &'static Spec {
    &table()[role.index()]
}

/// Whether downloads may use plain `http` (the tests' local server). Never in a release build.
pub fn plain_http_allowed() -> bool {
    #[cfg(debug_assertions)]
    {
        std::env::var_os(TEST_TABLE).is_some()
    }
    #[cfg(not(debug_assertions))]
    {
        false
    }
}

/// Debug builds only: `ONETAKE_MODEL_TABLE` names a JSON file that replaces the pinned table, so
/// the contract tests can download and check small files from a local server. Release builds
/// do not contain this code.
#[cfg(debug_assertions)]
const TEST_TABLE: &str = "ONETAKE_MODEL_TABLE";

#[cfg(debug_assertions)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TestPin {
    role: Role,
    file: String,
    bytes: u64,
    sha256: String,
    url: String,
}

#[cfg(debug_assertions)]
fn test_table() -> Option<[Spec; 2]> {
    let path: std::ffi::OsString = std::env::var_os(TEST_TABLE)?;
    let text: String = std::fs::read_to_string(path).ok()?;
    let pins: Vec<TestPin> = serde_json::from_str(&text).ok()?;
    let spec = |role: Role| -> Option<Spec> {
        let pin: &TestPin = pins
            .iter()
            .find(|p: &&TestPin| -> bool { p.role == role })?;
        Some(Spec {
            role,
            file: pin.file.clone(),
            bytes: pin.bytes,
            sha256: unhex(&pin.sha256)?,
            url: pin.url.clone(),
            credit: Credit {
                title: format!("Test {} model", pin.file),
                license: "test".into(),
                license_url: String::new(),
                source_url: String::new(),
                converted_from: String::new(),
            },
        })
    };
    Some([spec(Role::Live)?, spec(Role::Final)?])
}

/// Where the models live: `ONETAKE_MODELS`, else `%LOCALAPPDATA%\OneTake\models`.
pub fn directory() -> Option<PathBuf> {
    std::env::var_os("ONETAKE_MODELS")
        .filter(|v: &std::ffi::OsString| -> bool { !v.is_empty() })
        .map(PathBuf::from)
        .or_else(|| -> Option<PathBuf> {
            std::env::var_os("LOCALAPPDATA").map(|base: std::ffi::OsString| -> PathBuf {
                PathBuf::from(base).join("OneTake").join("models")
            })
        })
}

/// A model file as found on disk.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Installed {
    /// No file at the model's name. `partial` bytes of an earlier download wait in `<file>.part`.
    Missing { partial: u64 },
    /// A file at the name is not the pinned one: another size or other contents. Never loaded.
    Damaged,
    /// The file is the pinned one.
    Ready,
}

/// Why a model cannot be loaded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unavailable {
    Missing,
    Damaged,
}

pub fn path_in(directory: &Path, spec: &Spec) -> PathBuf {
    directory.join(&spec.file)
}

/// The download in progress beside the model: `<file>.part`.
pub fn part_path(directory: &Path, spec: &Spec) -> PathBuf {
    directory.join(format!("{}.part", spec.file))
}

/// The hash kept beside the model: `<file>.sha256.json`.
fn record_path(directory: &Path, spec: &Spec) -> PathBuf {
    directory.join(format!("{}.sha256.json", spec.file))
}

/// The model's file when it is the pinned one. The first check of a file hashes it; later
/// checks read the kept hash while the file's size and modified time are unchanged.
pub fn verified(role: Role) -> Result<PathBuf, Unavailable> {
    let directory: PathBuf = directory().ok_or(Unavailable::Missing)?;
    let spec: &Spec = spec(role);
    match check(spec, &directory) {
        Ok(Installed::Ready) => Ok(path_in(&directory, spec)),
        Ok(Installed::Missing { .. }) => Err(Unavailable::Missing),
        // A file that cannot be read cannot be shown to be the pinned one.
        Ok(Installed::Damaged) | Err(_) => Err(Unavailable::Damaged),
    }
}

/// Whether a file of the pinned size is at the model's name. Cheap: no hashing (capabilities).
pub fn present(role: Role) -> bool {
    let Some(directory): Option<PathBuf> = directory() else {
        return false;
    };
    let spec: &Spec = spec(role);
    std::fs::metadata(path_in(&directory, spec))
        .is_ok_and(|m: std::fs::Metadata| -> bool { m.is_file() && m.len() == spec.bytes })
}

/// What is on disk for `spec` in `directory`.
pub fn check(spec: &Spec, directory: &Path) -> std::io::Result<Installed> {
    let path: PathBuf = path_in(directory, spec);
    let metadata: std::fs::Metadata = match std::fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let partial: u64 = std::fs::metadata(part_path(directory, spec))
                .map(|m: std::fs::Metadata| -> u64 { m.len() })
                .unwrap_or(0);
            return Ok(Installed::Missing { partial });
        }
        Err(error) => return Err(error),
    };
    if !metadata.is_file() || metadata.len() != spec.bytes {
        return Ok(Installed::Damaged);
    }
    let stamp: Stamp = Stamp::of(&metadata);
    let digest: [u8; 32] = match read_record(directory, spec) {
        Some(record) if record.stamp == stamp => record.sha256,
        _ => {
            let digest: [u8; 32] = sha256_file(&path)?;
            // Only a speed-up: a folder that cannot take the record hashes again next time.
            let _ = write_record(directory, spec, stamp, digest);
            digest
        }
    };
    Ok(if digest == spec.sha256 {
        Installed::Ready
    } else {
        Installed::Damaged
    })
}

/// The size and modified time a hash was taken at.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stamp {
    bytes: u64,
    modified_ns: u64,
}

impl Stamp {
    pub fn of(metadata: &std::fs::Metadata) -> Self {
        let modified_ns: u64 = metadata
            .modified()
            .ok()
            .and_then(|t: std::time::SystemTime| -> Option<std::time::Duration> {
                t.duration_since(UNIX_EPOCH).ok()
            })
            .and_then(|d: std::time::Duration| -> Option<u64> { u64::try_from(d.as_nanos()).ok() })
            .unwrap_or(0);
        Self {
            bytes: metadata.len(),
            modified_ns,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RecordFile {
    bytes: u64,
    modified_ns: u64,
    sha256: String,
}

struct Record {
    stamp: Stamp,
    sha256: [u8; 32],
}

fn read_record(directory: &Path, spec: &Spec) -> Option<Record> {
    let text: String = std::fs::read_to_string(record_path(directory, spec)).ok()?;
    let file: RecordFile = serde_json::from_str(&text).ok()?;
    Some(Record {
        stamp: Stamp {
            bytes: file.bytes,
            modified_ns: file.modified_ns,
        },
        sha256: unhex(&file.sha256)?,
    })
}

/// Keeps the hash of the file as it is now. The record is OneTake's own and is replaced.
pub fn write_record(
    directory: &Path,
    spec: &Spec,
    stamp: Stamp,
    sha256: [u8; 32],
) -> std::io::Result<()> {
    let text: String = serde_json::to_string(&RecordFile {
        bytes: stamp.bytes,
        modified_ns: stamp.modified_ns,
        sha256: hex(&sha256),
    })
    .map_err(std::io::Error::other)?;
    let mut temp: tempfile::NamedTempFile = tempfile::Builder::new()
        .prefix(&format!("{}.", spec.file))
        .suffix(".tmp")
        .tempfile_in(directory)?;
    std::io::Write::write_all(&mut temp, text.as_bytes())?;
    temp.persist(record_path(directory, spec))
        .map_err(|e: tempfile::PersistError| -> std::io::Error { e.error })?;
    Ok(())
}

/// Reads at most this much at a time while hashing.
pub const CHUNK: usize = 1 << 20;

/// Feeds everything `reader` yields to `hasher` and returns how many bytes that was.
pub fn hash_into(reader: &mut impl Read, hasher: &mut Sha256) -> std::io::Result<u64> {
    let mut buffer: Vec<u8> = vec![0; CHUNK];
    let mut total: u64 = 0;
    loop {
        let read: usize = match reader.read(&mut buffer) {
            Ok(0) => return Ok(total),
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        hasher.update(&buffer[..read]);
        total += read as u64;
    }
}

pub fn sha256_file(path: &Path) -> std::io::Result<[u8; 32]> {
    let mut hasher: Sha256 = Sha256::new();
    hash_into(&mut File::open(path)?, &mut hasher)?;
    Ok(hasher.finalize().into())
}

pub fn hex(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|b: &u8| -> String { format!("{b:02x}") })
        .collect()
}

fn unhex(text: &str) -> Option<[u8; 32]> {
    let text: &[u8] = text.as_bytes();
    if text.len() != 64 {
        return None;
    }
    let mut out: [u8; 32] = [0; 32];
    for (i, pair) in text.chunks_exact(2).enumerate() {
        let digit =
            |c: u8| -> Option<u8> { (c as char).to_digit(16).map(|d: u32| -> u8 { d as u8 }) };
        out[i] = digit(pair[0])? << 4 | digit(pair[1])?;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn small(contents: &[u8]) -> Spec {
        let mut hasher: Sha256 = Sha256::new();
        hasher.update(contents);
        Spec {
            role: Role::Final,
            file: "small.gguf".into(),
            bytes: contents.len() as u64,
            sha256: hasher.finalize().into(),
            url: "https://example.invalid/small.gguf".into(),
            credit: pinned(&PINNED[1]).credit,
        }
    }

    #[test]
    fn the_pinned_table_has_one_https_model_per_role() -> () {
        for (i, role) in Role::ALL.into_iter().enumerate() {
            let spec: Spec = pinned(&PINNED[i]);
            assert_eq!(spec.role, role);
            assert_ne!(spec.sha256, [0; 32], "{} has a readable hash", spec.file);
            assert!(spec.url.starts_with("https://huggingface.co/"));
            assert!(spec.url.ends_with(&spec.file));
            assert!(spec.bytes > 700_000_000);
        }
        assert_eq!(hex(&unhex(PINNED[0].sha256).unwrap()), PINNED[0].sha256);
        assert_eq!(unhex("zz"), None);
    }

    #[test]
    fn a_file_is_ready_only_when_it_is_the_pinned_bytes() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let spec: Spec = small(b"sixteen bytes!!!");
        assert_eq!(
            check(&spec, temp.path()).unwrap(),
            Installed::Missing { partial: 0 }
        );
        std::fs::write(part_path(temp.path(), &spec), b"six").unwrap();
        assert_eq!(
            check(&spec, temp.path()).unwrap(),
            Installed::Missing { partial: 3 }
        );
        std::fs::write(path_in(temp.path(), &spec), b"short").unwrap();
        assert_eq!(check(&spec, temp.path()).unwrap(), Installed::Damaged);
        std::fs::write(path_in(temp.path(), &spec), b"sixteen bytes???").unwrap();
        assert_eq!(check(&spec, temp.path()).unwrap(), Installed::Damaged);
        std::fs::write(path_in(temp.path(), &spec), b"sixteen bytes!!!").unwrap();
        assert_eq!(check(&spec, temp.path()).unwrap(), Installed::Ready);
    }

    #[test]
    fn the_hash_is_kept_until_the_file_changes() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let spec: Spec = small(b"sixteen bytes!!!");
        let model: PathBuf = path_in(temp.path(), &spec);
        std::fs::write(&model, b"sixteen bytes!!!").unwrap();
        assert_eq!(check(&spec, temp.path()).unwrap(), Installed::Ready);
        assert!(record_path(temp.path(), &spec).is_file());
        // Same size and modified time: the kept hash answers, the contents are not read again.
        let modified: std::time::SystemTime =
            std::fs::metadata(&model).unwrap().modified().unwrap();
        std::fs::write(&model, b"sixteen bytes???").unwrap();
        File::options()
            .write(true)
            .open(&model)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        assert_eq!(check(&spec, temp.path()).unwrap(), Installed::Ready);
        // A new modified time means new contents: hashed again, and found damaged.
        File::options()
            .write(true)
            .open(&model)
            .unwrap()
            .set_modified(modified + std::time::Duration::from_secs(1))
            .unwrap();
        assert_eq!(check(&spec, temp.path()).unwrap(), Installed::Damaged);
        // The damaged verdict is kept too: a hand-made record cannot vouch for other contents.
        std::fs::write(record_path(temp.path(), &spec), b"{not json").unwrap();
        assert_eq!(check(&spec, temp.path()).unwrap(), Installed::Damaged);
    }
}
