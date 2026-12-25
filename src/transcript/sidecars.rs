//! The transcript files beside a take, `<take>.txt` and `<take>.words.json`, written the way takes
//! are: each through a temporary file created new, then renamed to its name without replacing
//! anything. The tool never overwrites a file. A name already taken by the tool's own transcript
//! of the take (a second run of `transcribe`) is reused as it is; a name taken by anything else is
//! an error, and nothing is written.

use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use super::FinalTranscript;
use crate::storage::rename_without_replace;

/// A words file larger than this was not written by the tool (an hour of speech is about 3 MB).
const MAX_WORDS_BYTES: u64 = 64 * 1024 * 1024;

/// What already holds a take's transcript names.
#[derive(Debug, PartialEq)]
pub enum Existing {
    /// Neither name is taken: the pass runs and writes both files.
    Absent,
    /// Both files of an earlier pass, the text matching the words: nothing to write.
    Complete(FinalTranscript),
    /// The words file of an earlier pass that ended before its text file was in place: the text
    /// file is written from it.
    TextMissing(FinalTranscript),
    /// This name is taken by a file the tool did not write (or cannot read as its own).
    Foreign(PathBuf),
}

#[derive(Debug)]
pub enum SidecarError {
    /// The name was taken while the file was being written.
    Exists(PathBuf),
    Io(std::io::Error),
}

impl std::fmt::Display for SidecarError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SidecarError::Exists(path) => write!(f, "{} is already in the folder", path.display()),
            SidecarError::Io(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for SidecarError {}

/// The text file's bytes for a transcript.
pub fn text_bytes(done: &FinalTranscript) -> Vec<u8> {
    format!("{}\n", done.text).into_bytes()
}

/// The words file's bytes for a transcript.
pub fn words_bytes(done: &FinalTranscript) -> Vec<u8> {
    serde_json::to_string_pretty(done)
        .unwrap_or_default()
        .into_bytes()
}

enum Found {
    Absent,
    File(Vec<u8>),
    /// A directory, a link, an unreadable or oversized file: not the tool's.
    Other,
}

fn found(path: &Path) -> Found {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Found::Absent,
        Ok(meta) if meta.is_file() && meta.len() <= MAX_WORDS_BYTES => {
            fs::read(path).map_or(Found::Other, Found::File)
        }
        _ => Found::Other,
    }
}

/// What holds the two names now. The words file is the tool's when it parses as its transcript;
/// the text file is the tool's when it is that transcript's text.
pub fn existing(text_file: &Path, words_file: &Path) -> Existing {
    let words: FinalTranscript = match found(words_file) {
        Found::Absent => {
            return match found(text_file) {
                Found::Absent => Existing::Absent,
                Found::File(_) | Found::Other => Existing::Foreign(text_file.to_path_buf()),
            };
        }
        Found::Other => return Existing::Foreign(words_file.to_path_buf()),
        Found::File(bytes) => match serde_json::from_slice::<FinalTranscript>(&bytes) {
            Ok(done) => done,
            Err(_) => return Existing::Foreign(words_file.to_path_buf()),
        },
    };
    match found(text_file) {
        Found::Absent => Existing::TextMissing(words),
        Found::File(bytes) if bytes == text_bytes(&words) => Existing::Complete(words),
        Found::File(_) | Found::Other => Existing::Foreign(text_file.to_path_buf()),
    }
}

/// A temporary file beside `target`, created new: `<name>.1.tmp`, or the next free number.
fn reserve_temporary(target: &Path) -> Result<(PathBuf, File), SidecarError> {
    let name: String = target
        .file_name()
        .map(|n: &std::ffi::OsStr| -> String { n.to_string_lossy().into_owned() })
        .unwrap_or_default();
    for counter in 1_u32..=1000 {
        let temporary: PathBuf = target.with_file_name(format!("{name}.{counter}.tmp"));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
        {
            Ok(file) => return Ok((temporary, file)),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(SidecarError::Io(error)),
        }
    }
    Err(SidecarError::Io(std::io::Error::new(
        ErrorKind::AlreadyExists,
        "No free temporary name beside the take",
    )))
}

/// Writes `bytes` to `target`, which must not exist: through a new temporary file, renamed into
/// place without replacing anything. On failure the temporary file is removed.
pub fn write_new(target: &Path, bytes: &[u8]) -> Result<(), SidecarError> {
    let (temporary, mut file): (PathBuf, File) = reserve_temporary(target)?;
    let written: std::io::Result<()> = file
        .write_all(bytes)
        .and_then(|()| -> std::io::Result<()> { file.sync_all() });
    drop(file);
    let promoted: Result<(), SidecarError> = match written {
        Err(error) => Err(SidecarError::Io(error)),
        Ok(()) => rename_without_replace(&temporary, target).map_err(
            |error: std::io::Error| -> SidecarError {
                if error.kind() == ErrorKind::AlreadyExists {
                    SidecarError::Exists(target.to_path_buf())
                } else {
                    SidecarError::Io(error)
                }
            },
        ),
    };
    if promoted.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    promoted
}

/// Writes both files of a new transcript: the words file first, so a pass that ends between the
/// two leaves the words, from which the next run writes the text (`Existing::TextMissing`).
pub fn write_both(
    done: &FinalTranscript,
    text_file: &Path,
    words_file: &Path,
) -> Result<(), SidecarError> {
    write_new(words_file, &words_bytes(done))?;
    write_new(text_file, &text_bytes(done))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcript::{TimedWord, sidecars};

    fn transcript() -> FinalTranscript {
        FinalTranscript {
            model: "parakeet".into(),
            text: "Hello there.".into(),
            words: vec![TimedWord {
                text: "Hello".into(),
                start_ms: 0,
                end_ms: 400,
            }],
        }
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut out: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e: std::io::Result<fs::DirEntry>| -> String {
                e.unwrap().file_name().to_string_lossy().into_owned()
            })
            .collect();
        out.sort();
        out
    }

    #[test]
    fn a_first_pass_writes_both_files_and_leaves_no_temporary() -> () {
        let dir: tempfile::TempDir = tempfile::tempdir().unwrap();
        let (text, words): (PathBuf, PathBuf) = sidecars(&dir.path().join("t-1224261200-1.wav"));
        assert_eq!(existing(&text, &words), Existing::Absent);
        write_both(&transcript(), &text, &words).unwrap();
        assert_eq!(fs::read(&text).unwrap(), b"Hello there.\n");
        assert_eq!(existing(&text, &words), Existing::Complete(transcript()));
        assert_eq!(
            names(dir.path()),
            ["t-1224261200-1.txt", "t-1224261200-1.words.json"]
        );
    }

    #[test]
    fn files_the_tool_did_not_write_are_never_replaced() -> () {
        let dir: tempfile::TempDir = tempfile::tempdir().unwrap();
        let (text, words): (PathBuf, PathBuf) = sidecars(&dir.path().join("t-1224261200-1.wav"));
        fs::write(&text, "the person's own notes").unwrap();
        assert_eq!(existing(&text, &words), Existing::Foreign(text.clone()));
        // Even when asked to, the writer refuses the taken name and keeps the file as it was.
        assert!(matches!(
            write_new(&text, b"Hello there.\n"),
            Err(SidecarError::Exists(path)) if path == text
        ));
        assert_eq!(fs::read(&text).unwrap(), b"the person's own notes");
        assert_eq!(names(dir.path()), ["t-1224261200-1.txt"]);

        fs::remove_file(&text).unwrap();
        fs::write(&words, "{\"not\": \"a transcript\"}").unwrap();
        assert_eq!(existing(&text, &words), Existing::Foreign(words.clone()));
        fs::write(&words, words_bytes(&transcript())).unwrap();
        fs::write(&text, "edited by hand\n").unwrap();
        assert_eq!(existing(&text, &words), Existing::Foreign(text.clone()));
        fs::remove_file(&words).unwrap();
        fs::create_dir(&words).unwrap();
        assert_eq!(existing(&text, &words), Existing::Foreign(words.clone()));
    }

    #[test]
    fn a_pass_that_ended_between_the_two_files_is_finished_from_its_words() -> () {
        let dir: tempfile::TempDir = tempfile::tempdir().unwrap();
        let (text, words): (PathBuf, PathBuf) = sidecars(&dir.path().join("t-1224261200-1.wav"));
        write_new(&words, &words_bytes(&transcript())).unwrap();
        assert_eq!(existing(&text, &words), Existing::TextMissing(transcript()));
    }

    #[test]
    fn a_leftover_temporary_does_not_block_the_next_write() -> () {
        let dir: tempfile::TempDir = tempfile::tempdir().unwrap();
        let target: PathBuf = dir.path().join("t-1224261200-1.txt");
        fs::write(
            dir.path().join("t-1224261200-1.txt.1.tmp"),
            "left by a killed run",
        )
        .unwrap();
        write_new(&target, b"Hello there.\n").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"Hello there.\n");
        assert_eq!(
            fs::read(dir.path().join("t-1224261200-1.txt.1.tmp")).unwrap(),
            b"left by a killed run"
        );
        assert_eq!(
            names(dir.path()),
            ["t-1224261200-1.txt", "t-1224261200-1.txt.1.tmp"]
        );
    }
}
