//! Live transcription during a take, and the second pass over the saved WAV.
//!
//! The recorder's writer thread hands a copy of each drained block to a bounded channel
//! (`Tap`). It never waits: when the recognizer falls behind, blocks are dropped from the
//! copy and counted, and the take itself is untouched. A worker thread loads a streaming
//! model, resamples the copy to 16 kHz mono and feeds it; the record loop reads the latest
//! committed and tentative text from `LiveText`.

pub mod resample;
pub mod sidecars;

#[cfg(windows)]
mod engine;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

#[cfg(windows)]
pub use engine::{Live, transcribe_file, warm_model};

/// Recognizer input rate.
pub const RATE: u32 = 16_000;
/// About five seconds of 48 kHz audio in drain-sized blocks before the copy drops.
const TAP_BLOCKS: usize = 256;

/// One drained block of mono samples at the input's native rate.
pub struct Block {
    pub rate: u32,
    pub samples: Vec<f32>,
}

/// The writer thread's side of the copy.
pub struct Tap {
    sender: mpsc::SyncSender<Block>,
    dropped: Arc<AtomicU64>,
}

impl Tap {
    pub fn channel() -> (Self, mpsc::Receiver<Block>, Arc<AtomicU64>) {
        let (sender, receiver): (mpsc::SyncSender<Block>, mpsc::Receiver<Block>) =
            mpsc::sync_channel(TAP_BLOCKS);
        let dropped: Arc<AtomicU64> = Arc::new(AtomicU64::new(0));
        (
            Self {
                sender,
                dropped: Arc::clone(&dropped),
            },
            receiver,
            dropped,
        )
    }

    /// Offers interleaved frames; never blocks. Stereo is averaged to mono.
    pub fn offer(&self, rate: u32, interleaved: &[f32], channels: u16) -> () {
        let samples: Vec<f32> = if channels == 2 {
            interleaved
                .chunks_exact(2)
                .map(|f: &[f32]| -> f32 { 0.5 * (f[0] + f[1]) })
                .collect()
        } else {
            interleaved.to_vec()
        };
        let frames: u64 = samples.len() as u64;
        if self.sender.try_send(Block { rate, samples }).is_err() {
            self.dropped.fetch_add(frames, Ordering::Relaxed);
        }
    }
}

/// What the page shows: an append-only committed prefix and a revisable tail.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LiveText {
    pub committed: String,
    pub tentative: String,
    pub revision: i64,
    /// The stream has been finalized; `committed` is the whole live transcript.
    pub done: bool,
    pub error: Option<String>,
}

pub type SharedText = Arc<Mutex<LiveText>>;

/// The second pass's result, as saved beside the take (`<take>.words.json`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FinalTranscript {
    pub model: String,
    pub text: String,
    pub words: Vec<TimedWord>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TimedWord {
    pub text: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

/// The transcript files saved beside a take.
pub fn sidecars(take: &Path) -> (PathBuf, PathBuf) {
    (
        take.with_extension("txt"),
        take.with_extension("words.json"),
    )
}

/// Streaming lookahead in 80 ms frames (the chunk is one more frame than this).
pub const LIVE_ATT_RIGHT: i32 = 6;

#[cfg(not(windows))]
pub struct Live;

#[cfg(not(windows))]
impl Live {
    pub fn snapshot(&self) -> LiveText {
        LiveText::default()
    }
    pub fn finish(&mut self, _: std::time::Duration) -> LiveText {
        LiveText::default()
    }
}

/// Starts live transcription when its model is installed; `None` records without it.
/// The model starts loading at once, so call this as early as possible: audio offered to
/// the tap before the model is ready queues (about five seconds) rather than being lost.
/// The worker checks the file against the pinned table before it loads it (hashing it only
/// the first time), so a take never waits on the check; a file that fails ends the live
/// words with an error and the take records on. `ONETAKE_TRANSCRIBE=0` turns it off.
pub fn start_live() -> Option<(Tap, Live)> {
    if std::env::var_os("ONETAKE_TRANSCRIBE")
        .is_some_and(|v: std::ffi::OsString| -> bool { v == "0" })
    {
        return None;
    }
    #[cfg(windows)]
    {
        use crate::models::{self, Role, Unavailable};
        if !models::present(Role::Live) {
            return None;
        }
        let (tap, blocks, dropped): (Tap, mpsc::Receiver<Block>, Arc<AtomicU64>) = Tap::channel();
        let locate = || -> anyhow::Result<PathBuf> {
            models::verified(Role::Live).map_err(|why: Unavailable| -> anyhow::Error {
                match why {
                    Unavailable::Missing => anyhow::anyhow!("The live model is not installed"),
                    Unavailable::Damaged => anyhow::anyhow!(
                        "The live model's file is not the one OneTake expects; download it again"
                    ),
                }
            })
        };
        Live::spawn(locate, LIVE_ATT_RIGHT, blocks, dropped)
            .ok()
            .map(|live: Live| -> (Tap, Live) { (tap, live) })
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// Later updates a word must survive unchanged, at its place, before it is settled.
/// The live model updates once per 560 ms chunk, so a word settles about half a second
/// after it first shows.
const SETTLE_UPDATES: u32 = 1;

/// Splits the model's current hypothesis into settled words (shown solid, append-only in
/// practice) and the tail that may still change (shown dimmed).
#[derive(Default)]
pub struct Settler {
    words: Vec<String>,
    ages: Vec<u32>,
    settled: usize,
}

impl Settler {
    /// `display` is the whole current hypothesis; `committed` is the part the library
    /// itself promises never to change.
    pub fn update(&mut self, display: &str, committed: &str) -> (String, String) {
        let words: Vec<String> = display.split_whitespace().map(str::to_owned).collect();
        let same: usize = self
            .words
            .iter()
            .zip(&words)
            .take_while(|(a, b): &(&String, &String)| -> bool { a == b })
            .count();
        self.ages.truncate(same);
        for age in &mut self.ages {
            *age += 1;
        }
        self.ages.resize(words.len(), 0);
        let aged: usize = self
            .ages
            .iter()
            .take_while(|age: &&u32| -> bool { **age >= SETTLE_UPDATES })
            .count();
        let promised: usize = committed.split_whitespace().count().min(words.len());
        // A revision inside the settled words is rare; when it happens, settle afresh.
        let kept: usize = if self.settled <= same {
            self.settled
        } else {
            0
        };
        self.settled = kept.max(aged).max(promised);
        self.words = words;
        let settled: String = self.words[..self.settled].join(" ");
        let rest: String = self.words[self.settled..].join(" ");
        let tentative: String = if rest.is_empty() || settled.is_empty() {
            rest
        } else {
            format!(" {rest}")
        };
        (settled, tentative)
    }
}

/// Tracks what the page already has, so each transcript update carries only the change.
#[derive(Default)]
pub struct Sent {
    committed: String,
    tentative: String,
    revision: i64,
    done: bool,
    told_error: bool,
}

/// One change for the page: text appended to the committed prefix (or a replacement when
/// the prefix was revised), the whole tentative tail, and whether the stream finished.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change {
    pub append: String,
    pub replace: Option<String>,
    pub tentative: String,
    pub done: bool,
    pub error: Option<String>,
}

impl Sent {
    pub fn committed(&self) -> &str {
        &self.committed
    }

    pub fn next(&mut self, now: &LiveText) -> Option<Change> {
        if now.revision == self.revision {
            return None;
        }
        self.revision = now.revision;
        let (append, replace): (String, Option<String>) =
            match now.committed.strip_prefix(self.committed.as_str()) {
                Some(rest) => (rest.to_owned(), None),
                None => (String::new(), Some(now.committed.clone())),
            };
        let error: Option<String> = now
            .error
            .clone()
            .filter(|_: &String| -> bool { !self.told_error });
        if append.is_empty()
            && replace.is_none()
            && now.tentative == self.tentative
            && now.done == self.done
            && error.is_none()
        {
            return None;
        }
        self.committed.clone_from(&now.committed);
        self.tentative.clone_from(&now.tentative);
        self.done = now.done;
        self.told_error |= error.is_some();
        Some(Change {
            append,
            replace,
            tentative: now.tentative.clone(),
            done: now.done,
            error,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{Change, LiveText, Sent};

    fn text(committed: &str, tentative: &str, revision: i64) -> LiveText {
        LiveText {
            committed: committed.into(),
            tentative: tentative.into(),
            revision,
            ..Default::default()
        }
    }

    #[test]
    fn a_word_settles_after_surviving_one_update() -> () {
        let mut settler: super::Settler = super::Settler::default();
        assert_eq!(settler.update("so my", ""), ("".into(), "so my".into()));
        assert_eq!(
            settler.update("so my fellow", ""),
            ("so my".into(), " fellow".into())
        );
        // The tail is revised: only the words that held stay settled.
        assert_eq!(
            settler.update("so my fell oh", ""),
            ("so my".into(), " fell oh".into())
        );
        // Whatever the library has committed is settled at once.
        assert_eq!(
            settler.update("so my fellow Americans", "so my fellow"),
            ("so my fellow".into(), " Americans".into())
        );
    }

    #[test]
    fn sends_only_what_changed() -> () {
        let mut sent: Sent = Sent::default();
        let a: Change = sent.next(&text("", "hello", 1)).unwrap();
        assert_eq!((a.append.as_str(), a.tentative.as_str()), ("", "hello"));
        let b: Change = sent.next(&text("hello", " wor", 2)).unwrap();
        assert_eq!(
            (b.append.as_str(), b.replace, b.tentative.as_str()),
            ("hello", None, " wor")
        );
        assert!(
            sent.next(&text("hello", " wor", 2)).is_none(),
            "same revision"
        );
        assert!(
            sent.next(&text("hello", " wor", 3)).is_none(),
            "nothing changed"
        );
        let c: Change = sent.next(&text("Hello", "", 4)).unwrap();
        assert_eq!(c.replace.as_deref(), Some("Hello"));
        assert_eq!(sent.committed(), "Hello");
    }
}
