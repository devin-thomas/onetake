//! `play`: plays one take on the default output device.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use super::Scrubber;
use super::args::Mode;
use super::codes::Code;
use super::control::{self, Control};
use super::events::{Event, Stage};
use super::record::{Out, finish, next_control, reason};
use crate::playback::Playback;

const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

/// The take's length and frame rate, read from its header.
fn measure(path: &Path) -> anyhow::Result<(f64, u32)> {
    let reader: hound::WavReader<std::io::BufReader<std::fs::File>> = hound::WavReader::open(path)?;
    let rate: u32 = reader.spec().sample_rate;
    if rate == 0 {
        anyhow::bail!("The take has no sample rate");
    }
    Ok((f64::from(reader.duration()) / f64::from(rate), rate))
}

pub fn run(file: &Path, mode: Mode, started: Instant) -> ExitCode {
    let mut out: Out = Out::new(mode, started);
    let controls: mpsc::Receiver<Control> = control::spawn(mode == Mode::Human);
    out.send(Event::hello());
    let path: PathBuf = super::absolute(file);
    let mut scrubber: Scrubber = Scrubber::default();
    scrubber.add(&path);
    if !path.is_file() {
        return finish(
            &mut out,
            Event::error(Code::TakeMissing, "The take is no longer in the folder"),
        );
    }
    out.send(Event::Stage(Stage::Opening));
    let (total, rate): (f64, u32) = match measure(&path) {
        Ok(measured) => measured,
        Err(error) => {
            return finish(
                &mut out,
                Event::error(Code::PlaybackFailed, scrubber.describe(&error)),
            );
        }
    };
    let (sender, receiver): (
        mpsc::SyncSender<anyhow::Result<Playback>>,
        mpsc::Receiver<anyhow::Result<Playback>>,
    ) = mpsc::sync_channel(1);
    let worker_path: PathBuf = path.clone();
    if let Err(error) = thread::Builder::new()
        .name("onetake-play-open".into())
        .spawn(move || -> () {
            // A dropped receiver drops the late Playback, which stops it.
            let _ = sender.send(Playback::start(&worker_path));
        })
    {
        return finish(
            &mut out,
            Event::error(
                Code::Internal,
                format!("Cannot start the playback worker: {error}"),
            ),
        );
    }
    let mut request: Option<Control> = None;
    let opened: anyhow::Result<Playback> = loop {
        if request.is_none() {
            request = next_control(&controls, &out);
        }
        match receiver.recv_timeout(Duration::from_millis(5)) {
            Ok(result) => break result,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                break Err(anyhow::anyhow!("The playback worker stopped unexpectedly"));
            }
        }
    };
    let mut playback: Playback = match opened {
        Ok(playback) => playback,
        Err(error) => {
            if let Some(control) = request {
                return finish(
                    &mut out,
                    Event::Cancelled {
                        reason: reason(control),
                    },
                );
            }
            let code: Code = if path.is_file() {
                Code::PlaybackFailed
            } else {
                Code::TakeMissing
            };
            return finish(&mut out, Event::error(code, scrubber.describe(&error)));
        }
    };
    if let Some(control) = request {
        playback.stop();
        return finish(
            &mut out,
            Event::Cancelled {
                reason: reason(control),
            },
        );
    }
    out.send(Event::Stage(Stage::Playing {
        total_seconds: total,
    }));
    let mut position: f64 = 0.0;
    let mut next_progress: Instant = Instant::now() + PROGRESS_INTERVAL;
    loop {
        if let Some(control) = next_control(&controls, &out) {
            playback.stop();
            let deadline: Instant = Instant::now() + Duration::from_millis(1500);
            while !playback.is_finished() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(5));
            }
            return finish(
                &mut out,
                Event::Cancelled {
                    reason: reason(control),
                },
            );
        }
        if let Some(error) = playback.error() {
            playback.stop();
            return finish(&mut out, Event::error(Code::PlaybackFailed, error));
        }
        if playback.is_finished() {
            out.send(Event::Progress {
                position_seconds: total,
                total_seconds: total,
            });
            return finish(&mut out, Event::Finished { finished: true });
        }
        let now: Instant = Instant::now();
        if now >= next_progress {
            position = position
                .max(playback.frames_played() as f64 / f64::from(rate))
                .min(total);
            out.send(Event::Progress {
                position_seconds: position,
                total_seconds: total,
            });
            next_progress += PROGRESS_INTERVAL;
            if next_progress < now {
                next_progress = now + PROGRESS_INTERVAL;
            }
        }
        thread::sleep(Duration::from_millis(5));
    }
}
