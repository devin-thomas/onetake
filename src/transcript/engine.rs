//! transcribe.cpp on the Vulkan backend: the live stream worker and the second pass.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use transcribe_cpp::{
    CommitPolicy, Model, ParakeetStreamOptions, RunOptions, Session, Stream, StreamExtension,
    StreamOptions, StreamText, StreamUpdate, TimestampKind, Transcript, Word,
};

use super::resample::Resampler;
use super::{Block, FinalTranscript, LiveText, RATE, Settler, SharedText, TimedWord};

/// Feed the recognizer in pieces of at least this many 16 kHz samples (40 ms).
const FEED: usize = 640;
/// Silence run through a throwaway stream while no audio waits: two seconds, enough for
/// several 560 ms chunks, so the first real chunk finds the GPU work already set up.
const PRIME: usize = 2 * RATE as usize;

fn tracing() -> bool {
    std::env::var_os("ONETAKE_TRANSCRIBE_TRACE").is_some()
}

/// The running live transcriber for one take.
pub struct Live {
    text: SharedText,
    worker: Option<thread::JoinHandle<()>>,
}

impl Live {
    /// Starts finding and loading the model at once, on the worker: `locate` answers with the
    /// model's file once it is known to be the right one. Audio arrives through `blocks` once
    /// capture starts. `att_right` sets the streaming lookahead in 80 ms frames; `dropped`
    /// counts the frames the tap could not queue, for the trace.
    pub fn spawn(
        locate: impl FnOnce() -> Result<PathBuf> + Send + 'static,
        att_right: i32,
        blocks: mpsc::Receiver<Block>,
        dropped: Arc<AtomicU64>,
    ) -> Result<Self> {
        let text: SharedText = Arc::new(Mutex::new(LiveText::default()));
        let shared: SharedText = Arc::clone(&text);
        let worker: thread::JoinHandle<()> = thread::Builder::new()
            .name("onetake-transcribe".into())
            .spawn(move || -> () {
                let streamed: Result<()> = locate().and_then(|model: PathBuf| -> Result<()> {
                    run_stream(&model, att_right, &blocks, &shared)
                });
                if let Err(error) = streamed {
                    let mut text: std::sync::MutexGuard<'_, LiveText> = lock(&shared);
                    text.error = Some(format!("{error:#}"));
                    text.done = true;
                    text.revision += 1;
                }
                if tracing() {
                    eprintln!(
                        "transcribe: done; the tap dropped {} frames",
                        dropped.load(Ordering::Relaxed)
                    );
                }
            })
            .context("Cannot start the transcription worker")?;
        Ok(Self {
            text,
            worker: Some(worker),
        })
    }

    pub fn snapshot(&self) -> LiveText {
        lock(&self.text).clone()
    }

    /// Waits up to `limit` for the stream to finalize after the tap closes.
    pub fn finish(&mut self, limit: Duration) -> LiveText {
        let until: Instant = Instant::now() + limit;
        while Instant::now() < until {
            if lock(&self.text).done {
                if let Some(worker) = self.worker.take() {
                    let _ = worker.join();
                }
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        self.snapshot()
    }
}

/// How long dropping a `Live` waits for its worker.
const WIND_DOWN: Duration = Duration::from_secs(3);

impl Drop for Live {
    /// Waits (at most `WIND_DOWN`) for the worker to finish once its tap is gone: a process
    /// that exits while the worker is inside the GPU library, loading the model for a take
    /// that was cancelled early, can crash on the way out.
    fn drop(&mut self) -> () {
        if self.worker.is_some() {
            self.finish(WIND_DOWN);
        }
    }
}

fn lock(text: &SharedText) -> std::sync::MutexGuard<'_, LiveText> {
    // A poisoned lock only means the worker panicked mid-update; the text is still usable.
    text.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn run_stream(
    model_path: &Path,
    att_right: i32,
    blocks: &mpsc::Receiver<Block>,
    shared: &SharedText,
) -> Result<()> {
    transcribe_cpp::disable_logging();
    let begun: Instant = Instant::now();
    let model: Model =
        Model::load(model_path).context("Cannot load the live transcription model")?;
    let loaded: Duration = begun.elapsed();
    if !model.capabilities()?.supports_streaming {
        bail!("{} cannot stream", model.variant());
    }
    let mut session: Session = model.session()?;
    let options: StreamOptions = StreamOptions {
        commit_policy: CommitPolicy::Auto,
        family: Some(StreamExtension::ParakeetStream(ParakeetStreamOptions {
            att_context_right: Some(att_right),
        })),
        ..Default::default()
    };
    // Audio may already be queued when the load was slow; then it goes first. Otherwise
    // (a standby, or a fast load) the GPU work is set up on silence before any is due.
    let first: Option<Block> = match blocks.try_recv() {
        Ok(block) => Some(block),
        Err(mpsc::TryRecvError::Empty) => {
            let primed: Instant = Instant::now();
            prime(&mut session, &options)?;
            if tracing() {
                eprintln!(
                    "transcribe: ready t={:?} load={loaded:?} prime={:?}",
                    begun.elapsed(),
                    primed.elapsed()
                );
            }
            None
        }
        Err(mpsc::TryRecvError::Disconnected) => None,
    };
    let mut stream: Stream<'_> = session.stream(&RunOptions::default(), &options)?;
    let mut resampler: Option<(u32, Resampler)> = None;
    let mut pending: Vec<f32> = Vec::with_capacity(FEED * 4);
    let mut settler: Settler = Settler::default();
    let mut publish = |stream: &Stream<'_>, done: bool| -> () {
        let now: StreamText = stream.text();
        let (committed, tentative): (String, String) = if done {
            (
                now.full.split_whitespace().collect::<Vec<&str>>().join(" "),
                String::new(),
            )
        } else {
            settler.update(&now.display(), &now.committed)
        };
        let mut text: std::sync::MutexGuard<'_, LiveText> = lock(shared);
        text.committed = committed;
        text.tentative = tentative;
        text.done = done;
        text.revision += 1;
    };
    let mut next: Option<Block> = first;
    while let Some(block) = next
        .take()
        .or_else(|| -> Option<Block> { blocks.recv().ok() })
    {
        let (rate, r): &mut (u32, Resampler) =
            resampler.get_or_insert_with(|| -> (u32, Resampler) {
                (block.rate, Resampler::new(block.rate, RATE))
            });
        if *rate == RATE {
            pending.extend_from_slice(&block.samples);
        } else {
            r.push(&block.samples, &mut pending);
        }
        // Catch up in one call when blocks queued up behind a slow step.
        while let Ok(more) = blocks.try_recv() {
            if *rate == RATE {
                pending.extend_from_slice(&more.samples);
            } else {
                r.push(&more.samples, &mut pending);
            }
        }
        if pending.len() >= FEED {
            let fed: Instant = Instant::now();
            let update: StreamUpdate = stream.feed(&pending)?;
            if tracing() {
                eprintln!(
                    "transcribe: t={:?} load={loaded:?} feed {} samples in {:?}",
                    begun.elapsed(),
                    pending.len(),
                    fed.elapsed()
                );
            }
            pending.clear();
            if update.committed_changed || update.tentative_changed {
                publish(&stream, false);
            }
        }
    }
    if let Some((rate, r)) = resampler.as_mut()
        && *rate != RATE
    {
        r.finish(&mut pending);
    }
    if !pending.is_empty() {
        stream.feed(&pending)?;
    }
    stream.finalize()?;
    publish(&stream, true);
    Ok(())
}

/// Runs silence through a throwaway stream the way a take feeds it (one catch-up piece,
/// then 40 ms pieces), so the first real chunk does not pay for setting up the GPU work.
fn prime(session: &mut Session, options: &StreamOptions) -> Result<()> {
    let silence: Vec<f32> = vec![0.0; PRIME];
    let (catch_up, steady): (&[f32], &[f32]) = silence.split_at(PRIME / 2);
    let mut stream: Stream<'_> = session.stream(&RunOptions::default(), options)?;
    stream.feed(catch_up)?;
    for piece in steady.chunks(FEED) {
        stream.feed(piece)?;
    }
    // Dropping the stream resets the session for the real one.
    Ok(())
}

/// Loads `model` and runs it once over `pcm`, so the driver compiles and caches its shaders.
pub fn warm_model(model: &Path, pcm: &[f32]) -> Result<()> {
    transcribe_cpp::disable_logging();
    let model: Model = Model::load(model)?;
    let mut session: Session = model.session()?;
    session.run(pcm, &RunOptions::default())?;
    Ok(())
}

/// Transcribes a saved take with the batch model.
pub fn transcribe_file(model_path: &Path, take: &Path) -> Result<FinalTranscript> {
    transcribe_cpp::disable_logging();
    let pcm: Vec<f32> = read_mono_16k(take)?;
    let model: Model = Model::load(model_path).context("Cannot load the transcription model")?;
    let mut session: Session = model.session()?;
    let run: RunOptions = RunOptions {
        timestamps: TimestampKind::Word,
        ..Default::default()
    };
    let transcript: Transcript = session.run(&pcm, &run)?;
    if session.was_truncated() {
        bail!("The take is longer than the transcription model accepts");
    }
    Ok(FinalTranscript {
        model: model.variant(),
        text: transcript.text.trim().to_owned(),
        words: transcript
            .words
            .iter()
            .map(|w: &Word| -> TimedWord {
                TimedWord {
                    text: w.text.trim().to_owned(),
                    start_ms: w.t0_ms,
                    end_ms: w.t1_ms,
                }
            })
            .filter(|w: &TimedWord| -> bool { !w.text.is_empty() })
            .collect(),
    })
}

fn read_mono_16k(path: &Path) -> Result<Vec<f32>> {
    let mut reader: hound::WavReader<std::io::BufReader<std::fs::File>> =
        hound::WavReader::open(path).context("Cannot open the take")?;
    let spec: hound::WavSpec = reader.spec();
    let channels: usize = usize::from(spec.channels.max(1));
    let samples: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader.samples::<f32>().collect::<Result<_, _>>()?,
        hound::SampleFormat::Int => {
            let scale: f32 = (1_i64 << (spec.bits_per_sample - 1)) as f32;
            reader
                .samples::<i32>()
                .map(|s: hound::Result<i32>| -> hound::Result<f32> {
                    s.map(|v: i32| -> f32 { v as f32 / scale })
                })
                .collect::<Result<_, _>>()?
        }
    };
    let mono: Vec<f32> = samples
        .chunks(channels)
        .map(|f: &[f32]| -> f32 { f.iter().sum::<f32>() / f.len() as f32 })
        .collect();
    if spec.sample_rate == RATE {
        return Ok(mono);
    }
    let mut out: Vec<f32> = Vec::with_capacity(mono.len() / 2);
    let mut r: Resampler = Resampler::new(spec.sample_rate, RATE);
    r.push(&mono, &mut out);
    r.finish(&mut out);
    Ok(out)
}
