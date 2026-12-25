//! End to end through the recorder's transcription path: a take is offered to the tap in
//! drain-sized blocks at real-time pace, as the writer thread would, and the live text is
//! read back the way the record loop reads it.
//!
//! Needs the live model installed (or ONETAKE_MODELS) and a take in ONETAKE_TEST_TAKE:
//!   cargo test --release --test live_transcript -- --ignored --nocapture
//! The take's audio starts when the worker starts, as on a plain `record`; with
//! ONETAKE_TEST_LEAD_MS it starts that much later, as on a standby whose model has loaded.

#![cfg(windows)]

use std::path::PathBuf;
use std::thread;
use std::time::{Duration, Instant};

use onetake::transcript::{self, Live, LiveText, Sent, Tap};

#[test]
#[ignore = "needs the live model and a take"]
fn a_take_streams_to_settled_text() -> () {
    let take: PathBuf = std::env::var_os("ONETAKE_TEST_TAKE")
        .map(PathBuf::from)
        .expect("ONETAKE_TEST_TAKE");
    let model: PathBuf =
        onetake::models::verified(onetake::models::Role::Live).expect("live model installed");
    let mut reader: hound::WavReader<std::io::BufReader<std::fs::File>> =
        hound::WavReader::open(&take).unwrap();
    let spec: hound::WavSpec = reader.spec();
    let scale: f32 = (1_i64 << (spec.bits_per_sample - 1)) as f32;
    let samples: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader.samples::<f32>().map(Result::unwrap).collect(),
        hound::SampleFormat::Int => reader
            .samples::<i32>()
            .map(|s: hound::Result<i32>| -> f32 { s.unwrap() as f32 / scale })
            .collect(),
    };
    let channels: u16 = spec.channels;

    let (tap, blocks, dropped) = Tap::channel();
    let mut live: Live = Live::spawn(
        move || -> anyhow::Result<PathBuf> { Ok(model) },
        transcript::LIVE_ATT_RIGHT,
        blocks,
        std::sync::Arc::clone(&dropped),
    )
    .unwrap();
    let lead: u64 = std::env::var("ONETAKE_TEST_LEAD_MS")
        .ok()
        .and_then(|v: String| -> Option<u64> { v.parse().ok() })
        .unwrap_or(0);
    thread::sleep(Duration::from_millis(lead));
    let started: Instant = Instant::now();
    let mut sent: Sent = Sent::default();
    let mut first_words: Option<Duration> = None;
    let mut updates: usize = 0;
    // 1024 frames per block, as the writer thread drains them.
    let block: usize = 1024 * usize::from(channels);
    let per_block: Duration = Duration::from_secs_f64(1024.0 / f64::from(spec.sample_rate));
    let mut next: Instant = Instant::now();
    for piece in samples.chunks(block) {
        tap.offer(spec.sample_rate, piece, channels);
        next += per_block;
        while Instant::now() < next {
            let now: LiveText = live.snapshot();
            if let Some(change) = sent.next(&now) {
                updates += 1;
                if std::env::var_os("ONETAKE_TRANSCRIBE_TRACE").is_some() {
                    eprintln!(
                        "{:>6.2}s +{:?} ~{:?}",
                        started.elapsed().as_secs_f64(),
                        change.append,
                        change.tentative
                    );
                }
                if first_words.is_none()
                    && !(change.append.is_empty() && change.tentative.trim().is_empty())
                {
                    first_words = Some(started.elapsed());
                }
                assert!(change.error.is_none(), "{:?}", change.error);
            }
            thread::sleep(Duration::from_millis(5));
        }
    }
    drop(tap);
    let stop: Instant = Instant::now();
    let last: LiveText = live.finish(Duration::from_secs(5));
    eprintln!(
        "first words at {:?} after the audio started; {updates} updates; final {:?} after stop; dropped {} frames",
        first_words,
        stop.elapsed(),
        dropped.load(std::sync::atomic::Ordering::Relaxed)
    );
    eprintln!("final: {}", last.committed);
    assert!(last.done, "the stream finalized");
    assert!(last.error.is_none(), "{:?}", last.error);
    assert!(!last.committed.is_empty());
    assert_eq!(dropped.load(std::sync::atomic::Ordering::Relaxed), 0);
}
