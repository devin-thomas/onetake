//! `record`: one take, driven the way the desktop UI drives `Recording`.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use super::args::{Mode, Overrides};
use super::codes::{Code, classify};
use super::control::{self, Control, Go};
use super::events::{CancelReason, Details, Emitter, Event, Stage, Take};
use super::{CliError, Scrubber};
use crate::audio::{CaptureFailure, InputInfo, Recording, RecordingResult};
use crate::config::Config;
use crate::platform::validate_directory;
use crate::timing::{target_frames, validate_duration};
use crate::transcript::{self, Change, Live, Sent, Tap};

const LEVEL_INTERVAL: Duration = Duration::from_millis(33);
const POLL: Duration = Duration::from_millis(2);
/// How long the take's result may wait for the live transcript to finalize.
const TRANSCRIPT_FINISH: Duration = Duration::from_millis(1500);

/// Sends events in machine mode, or short sentences for a person.
pub struct Out {
    emitter: Option<Emitter<std::io::Stdout>>,
    told_clipped: bool,
    timed: bool,
    /// The last tenth of a download a person was told about.
    told_tenths: u64,
}

impl Out {
    pub fn new(mode: Mode, started: Instant) -> Self {
        Self {
            emitter: (mode == Mode::Events)
                .then(|| -> Emitter<std::io::Stdout> { Emitter::new(std::io::stdout(), started) }),
            told_clipped: false,
            timed: false,
            told_tenths: 0,
        }
    }

    fn human(&self) -> bool {
        self.emitter.is_none()
    }

    pub fn failed(&self) -> bool {
        self.emitter
            .as_ref()
            .is_some_and(|e: &Emitter<std::io::Stdout>| -> bool { e.failed() })
    }

    pub fn send(&mut self, event: Event) -> () {
        if let Some(emitter) = &mut self.emitter {
            emitter.emit(&event);
            return;
        }
        self.say(event);
    }

    fn say(&mut self, event: Event) -> () {
        match event {
            Event::Stage(Stage::CountIn { seconds }) => println!("Starting in {seconds} s."),
            Event::CountIn { remaining } => println!("{remaining}..."),
            Event::Stage(Stage::Recording {
                take_name,
                target_seconds,
                ..
            }) => {
                self.timed = target_seconds.is_some();
                match target_seconds {
                    Some(seconds) => {
                        println!("Recording {seconds} s to {take_name}. Press Enter to stop early.")
                    }
                    None => println!("Recording to {take_name}. Press Enter to stop."),
                }
            }
            Event::Level { clipped: true, .. } if !self.told_clipped => {
                self.told_clipped = true;
                eprintln!("The input clipped.");
            }
            Event::Stage(Stage::Playing { total_seconds }) => {
                println!("Playing ({total_seconds:.2} s). Press Enter to stop.");
            }
            Event::Saved { take } => println!(
                "Saved {}, {} s, {} Hz, {}.",
                take.name,
                take.seconds,
                take.sample_rate,
                if take.channels == 2 { "stereo" } else { "mono" }
            ),
            Event::Finished { .. } => println!("Finished."),
            Event::Transcribed { transcript } => println!("{}", transcript.text),
            Event::Stage(Stage::Downloading { model }) => println!(
                "Downloading {}. Press Enter to stop; the next download carries on from here.",
                crate::models::spec(model).file
            ),
            Event::Fetched { bytes, total, .. } => {
                let tenths: u64 = bytes.saturating_mul(10) / total.max(1);
                if tenths > self.told_tenths {
                    self.told_tenths = tenths;
                    println!("{}0%", tenths);
                }
            }
            Event::ModelsReady { .. } => println!("The speech models are ready."),
            Event::Error {
                message, details, ..
            } => {
                eprintln!("{message}");
                if let Some(name) = details.partial_name {
                    eprintln!("The audio so far is kept as {name}.");
                }
            }
            Event::Cancelled { .. } => println!("Cancelled. Nothing was saved."),
            // Human mode says nothing for these, or for the stages and levels not matched above.
            Event::Hello { .. }
            | Event::Stage(_)
            | Event::Input { .. }
            | Event::Level { .. }
            | Event::Progress { .. }
            | Event::Transcript { .. } => {}
        }
    }
}

fn exit(event: &Event) -> ExitCode {
    match event {
        Event::Saved { .. }
        | Event::Finished { .. }
        | Event::Transcribed { .. }
        | Event::ModelsReady { .. } => ExitCode::SUCCESS,
        Event::Error { code, .. } => ExitCode::from(code.exit_code()),
        Event::Cancelled { .. } => ExitCode::from(130),
        Event::Hello { .. }
        | Event::Stage(_)
        | Event::CountIn { .. }
        | Event::Input { .. }
        | Event::Level { .. }
        | Event::Progress { .. }
        | Event::Fetched { .. }
        | Event::Transcript { .. } => ExitCode::from(1),
    }
}

/// Sends the terminal event and returns the matching exit code.
pub fn finish(out: &mut Out, event: Event) -> ExitCode {
    let code: ExitCode = exit(&event);
    out.send(event);
    code
}

pub fn reason(control: Control) -> CancelReason {
    match control {
        Control::Closed => CancelReason::StdinClosed,
        Control::Go(_) | Control::Stop | Control::Cancel => CancelReason::Command,
    }
}

/// The next command, with a failed stdout counting as the host going away. `go` only
/// means something to a standby, so it is skipped here.
pub fn next_control(controls: &mpsc::Receiver<Control>, out: &Out) -> Option<Control> {
    loop {
        return match controls.try_recv() {
            Ok(Control::Go(_)) => continue,
            Ok(control) => Some(control),
            Err(_) if out.failed() => Some(Control::Closed),
            Err(_) => None,
        };
    }
}

/// Settings plus this take's overrides, checked the way the UI checks before Record.
pub fn prepare(
    path: &Path,
    overrides: &Overrides,
    scrubber: &mut Scrubber,
) -> Result<(Config, InputInfo), CliError> {
    let mut config: Config = super::settings::current(path)?;
    if let Some(seconds) = &overrides.seconds {
        config.timer_enabled = true;
        config.timer_seconds = seconds.trim().to_owned();
    }
    if overrides.untimed {
        config.timer_enabled = false;
    }
    if let Some(count_in) = overrides.count_in {
        config.count_in_seconds = count_in;
    }
    if let Some(directory) = &overrides.output_dir {
        config.output_directory = Some(super::absolute(directory));
    }
    if let Some(session) = &overrides.session {
        config.session_name_override = (!session.is_empty()).then(|| -> String { session.clone() });
    }
    let describe = |error: &anyhow::Error, fallback: Code, scrubber: &Scrubber| -> CliError {
        CliError::new(classify(error, fallback), scrubber.describe(error))
    };
    let directory: PathBuf = config.output_directory.clone().ok_or_else(|| -> CliError {
        CliError::new(Code::DestinationUnset, "No output folder is chosen yet")
    })?;
    scrubber.add(&directory);
    let directory: PathBuf =
        validate_directory(&directory).map_err(|error: anyhow::Error| -> CliError {
            describe(&error, Code::DestinationUnwritable, scrubber)
        })?;
    scrubber.add(&directory);
    config.output_directory = Some(directory);
    config
        .session_name()
        .map_err(|error: anyhow::Error| -> CliError {
            describe(&error, Code::SessionInvalid, scrubber)
        })?;
    if config.timer_enabled {
        validate_duration(&config.timer_seconds).map_err(|error: anyhow::Error| -> CliError {
            describe(&error, Code::TimerInvalid, scrubber)
        })?;
    }
    if config.count_in_seconds > 30 {
        return Err(CliError::new(
            Code::TimerInvalid,
            "Count-in must be between 0 and 30 seconds",
        ));
    }
    config
        .validate()
        .map_err(|error: anyhow::Error| -> CliError {
            describe(&error, Code::Internal, scrubber)
        })?;
    let input: InputInfo =
        crate::audio::inspect_input(&config).map_err(|error: anyhow::Error| -> CliError {
            describe(&error, Code::InputOpenFailed, scrubber)
        })?;
    if config.timer_enabled {
        target_frames(&config.timer_seconds, input.sample_rate).map_err(
            |error: anyhow::Error| -> CliError { describe(&error, Code::TimerInvalid, scrubber) },
        )?;
    }
    Ok((config, input))
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n: &std::ffi::OsStr| -> String { n.to_string_lossy().into_owned() })
        .unwrap_or_default()
}

/// Removes the header-only reservation a take cancelled before its first frame leaves.
fn discard_empty_reservation(path: &Path) -> std::io::Result<()> {
    let length: u64 = std::fs::metadata(path)?.len();
    if length > 44 {
        return Err(std::io::Error::other("the reservation holds audio"));
    }
    std::fs::remove_file(path)
}

/// A standby's wait for `go`: the take's timer choice, or the event that ends it.
fn wait_for_go(controls: &mpsc::Receiver<Control>) -> Result<Go, Event> {
    match controls.recv() {
        Ok(Control::Go(Ok(go))) => Ok(go),
        Ok(Control::Go(Err(message))) => Err(Event::error(Code::Usage, message)),
        Ok(control) => Err(Event::Cancelled {
            reason: reason(control),
        }),
        Err(_) => Err(Event::Cancelled {
            reason: CancelReason::StdinClosed,
        }),
    }
}

/// This take's overrides with the timer choice a `go` line carried.
fn with_go(overrides: &Overrides, go: Go) -> Overrides {
    let mut overrides: Overrides = overrides.clone();
    if go.untimed {
        overrides.untimed = true;
        overrides.seconds = None;
    }
    if let Some(seconds) = go.seconds {
        overrides.seconds = Some(seconds);
        overrides.untimed = false;
    }
    overrides
}

pub fn run(path: &Path, overrides: &Overrides, mode: Mode, started: Instant) -> ExitCode {
    let mut out: Out = Out::new(mode, started);
    let controls: mpsc::Receiver<Control> = control::spawn(mode == Mode::Human);
    out.send(Event::hello());
    // A standby loads the model now and holds it until `go`; the input stays closed. However
    // the take ends, the tap is dropped before the worker it feeds, so the worker can finish.
    let mut live: Option<(Tap, Live)> = None;
    let overrides: Overrides = if overrides.standby {
        live = transcript::start_live();
        out.send(Event::Stage(Stage::Standby));
        match wait_for_go(&controls) {
            Ok(go) => with_go(overrides, go),
            Err(event) => return finish(&mut out, event),
        }
    } else {
        overrides.clone()
    };
    out.send(Event::Stage(Stage::Preparing));
    let mut scrubber: Scrubber = Scrubber::default();
    scrubber.add(path);
    let (config, _): (Config, InputInfo) = match prepare(path, &overrides, &mut scrubber) {
        Ok(prepared) => prepared,
        Err(error) => return finish(&mut out, Event::error(error.code, error.message)),
    };
    // Without a standby the model loads from here, through the count-in and while the input
    // opens; audio queues in the tap until it is ready.
    if !overrides.standby {
        live = transcript::start_live();
    }
    if let Some(control) = next_control(&controls, &out) {
        return finish(
            &mut out,
            Event::Cancelled {
                reason: reason(control),
            },
        );
    }
    if config.count_in_seconds > 0 {
        out.send(Event::Stage(Stage::CountIn {
            seconds: config.count_in_seconds,
        }));
        let begun: Instant = Instant::now();
        for remaining in (1..=config.count_in_seconds).rev() {
            out.send(Event::CountIn { remaining });
            let until: Instant =
                begun + Duration::from_secs(u64::from(config.count_in_seconds - remaining + 1));
            while Instant::now() < until {
                if let Some(control) = next_control(&controls, &out) {
                    return finish(
                        &mut out,
                        Event::Cancelled {
                            reason: reason(control),
                        },
                    );
                }
                thread::sleep(Duration::from_millis(10));
            }
        }
    }
    out.send(Event::Stage(Stage::Opening));
    let (tap, mut live): (Option<Tap>, Option<Live>) = match live {
        Some((tap, live)) => (Some(tap), Some(live)),
        None => (None, None),
    };
    let (sender, receiver): (
        mpsc::SyncSender<anyhow::Result<Recording>>,
        mpsc::Receiver<anyhow::Result<Recording>>,
    ) = mpsc::sync_channel(1);
    let worker_config: Config = config.clone();
    let spawned: std::io::Result<thread::JoinHandle<()>> = thread::Builder::new()
        .name("onetake-open".into())
        .spawn(move || -> () {
            // A dropped receiver means the tool is already exiting.
            let _ = sender.send(Recording::start_with_tap(&worker_config, tap));
        });
    if let Err(error) = spawned {
        return finish(
            &mut out,
            Event::error(
                Code::Internal,
                format!("Cannot start the input worker: {error}"),
            ),
        );
    }
    let mut request: Option<Control> = None;
    let started_recording: anyhow::Result<Recording> = loop {
        if request.is_none() {
            request = next_control(&controls, &out);
        }
        match receiver.recv_timeout(Duration::from_millis(5)) {
            Ok(result) => break result,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                break Err(anyhow::anyhow!("The input worker stopped unexpectedly"));
            }
        }
    };
    let mut recording: Recording = match started_recording {
        Ok(recording) => recording,
        Err(error) => {
            if let Some(control) = request {
                return finish(
                    &mut out,
                    Event::Cancelled {
                        reason: reason(control),
                    },
                );
            }
            return finish(
                &mut out,
                Event::error(
                    classify(&error, Code::InputOpenFailed),
                    scrubber.describe(&error),
                ),
            );
        }
    };
    capture(
        &mut out,
        &controls,
        &mut recording,
        &config,
        request,
        live.as_mut(),
    )
}

fn transcript_event(change: Change) -> Event {
    Event::Transcript {
        append: change.append,
        replace: change.replace,
        tentative: change.tentative,
        done: change.done,
        error: change.error,
    }
}

fn capture(
    out: &mut Out,
    controls: &mpsc::Receiver<Control>,
    recording: &mut Recording,
    config: &Config,
    mut request: Option<Control>,
    live: Option<&mut Live>,
) -> ExitCode {
    let mut sent: Sent = Sent::default();
    let mut stop_sent: bool = false;
    if request.is_some() {
        recording.stop();
        stop_sent = true;
    }
    let rate: u32 = recording.sample_rate();
    let target: Option<u64> = if config.timer_enabled {
        target_frames(&config.timer_seconds, rate).ok()
    } else {
        None
    };
    out.send(Event::Input {
        name: recording.input_name().to_owned(),
        sample_rate: rate,
        channels: recording.channels(),
        source_channels: recording.source_channels(),
        mode: config.channel_mode,
        mono_channel: config.mono_channel,
    });
    out.send(Event::Stage(Stage::Recording {
        target_frames: target,
        target_seconds: target.map(|frames: u64| -> f64 { frames as f64 / f64::from(rate) }),
        take_name: file_name(recording.take_path()),
    }));
    // Say at once that this take is transcribed, so the page can hold the words' place.
    if live.is_some() && !out.human() {
        out.send(transcript_event(Change {
            append: String::new(),
            replace: None,
            tentative: String::new(),
            done: false,
            error: None,
        }));
    }
    let mut finalizing_sent: bool = false;
    let mut last_frames: u64 = 0;
    let mut next_level: Instant = Instant::now() + LEVEL_INTERVAL;
    let padding = |recording: &Recording| -> u64 {
        target.map_or(0, |t: u64| -> u64 { t.saturating_sub(recording.frames()) })
    };
    let result: RecordingResult = loop {
        if !stop_sent && let Some(control) = next_control(controls, out) {
            request = Some(control);
            recording.stop();
            stop_sent = true;
        }
        let filled: bool = target.is_some_and(|t: u64| -> bool { recording.frames() >= t });
        // A stop before the first frame is a cancel, which has no finalizing stage.
        if !finalizing_sent
            && (stop_sent || filled)
            && recording.capture_closed()
            && recording.frames() > 0
        {
            out.send(Event::Stage(Stage::Finalizing {
                padding_frames: padding(recording),
            }));
            finalizing_sent = true;
        }
        if let Some(result) = recording.poll() {
            break result;
        }
        let now: Instant = Instant::now();
        if !finalizing_sent && now >= next_level {
            last_frames = last_frames.max(recording.frames());
            out.send(Event::Level {
                peak: recording.take_peak().clamp(0.0, 1.0),
                clipped: recording.clipped(),
                frames: last_frames,
                seconds: last_frames as f64 / f64::from(rate),
            });
            if let Some(change) = live
                .as_deref()
                .and_then(|l: &Live| -> Option<Change> { sent.next(&l.snapshot()) })
                && !out.human()
            {
                out.send(transcript_event(change));
            }
            next_level += LEVEL_INTERVAL;
            if next_level < now {
                next_level = now + LEVEL_INTERVAL;
            }
        }
        thread::sleep(POLL);
    };
    // The tap closed with the capture; give the stream a moment to finalize its last words.
    if let Some(live) = live
        && recording.frames() > 0
    {
        let last: transcript::LiveText = live.finish(TRANSCRIPT_FINISH);
        if out.human() {
            if last.done && last.error.is_none() && !last.committed.is_empty() {
                println!("{}", last.committed);
            }
        } else if let Some(change) = sent.next(&last) {
            out.send(transcript_event(change));
        }
    }
    let captured: u64 = recording.frames();
    match result {
        RecordingResult::Saved {
            path,
            frames,
            sample_rate,
            channels,
        } => {
            if !finalizing_sent {
                out.send(Event::Stage(Stage::Finalizing {
                    padding_frames: frames.saturating_sub(captured),
                }));
            }
            finish(
                out,
                Event::Saved {
                    take: Take {
                        file: path.to_string_lossy().into_owned(),
                        name: file_name(&path),
                        frames,
                        seconds: frames as f64 / f64::from(sample_rate),
                        sample_rate,
                        channels,
                        padded_frames: frames.saturating_sub(captured),
                        clipped: recording.clipped(),
                    },
                },
            )
        }
        RecordingResult::Incomplete { path, error } => {
            let failure: CaptureFailure = recording.failure().unwrap_or(CaptureFailure::Internal);
            if failure == CaptureFailure::NoFrames
                && let Some(control) = request
            {
                // Nothing was captured, so the stop was a cancel: release the reservation.
                let kept: Option<PathBuf> = match &path {
                    Some(partial) => discard_empty_reservation(partial)
                        .err()
                        .map(|_: std::io::Error| -> PathBuf { partial.clone() }),
                    None => None,
                };
                if kept.is_none() {
                    return finish(
                        out,
                        Event::Cancelled {
                            reason: reason(control),
                        },
                    );
                }
            }
            let mut scrubber: Scrubber = Scrubber::default();
            if let Some(directory) = &config.output_directory {
                scrubber.add(directory);
            }
            let details: Details = match path.filter(|p: &PathBuf| -> bool { p.is_file() }) {
                Some(partial) => Details {
                    partial_name: Some(file_name(&partial)),
                    partial_file: Some(partial.to_string_lossy().into_owned()),
                },
                None => Details::default(),
            };
            finish(
                out,
                Event::Error {
                    code: failure.into(),
                    message: scrubber.clean(&error),
                    details,
                },
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_codes_follow_the_terminal_event() -> () {
        assert_eq!(exit(&Event::Finished { finished: true }), ExitCode::SUCCESS);
        assert_eq!(
            exit(&Event::error(Code::WriteFailed, "x")),
            ExitCode::from(1)
        );
        assert_eq!(exit(&Event::error(Code::Usage, "x")), ExitCode::from(2));
        assert_eq!(
            exit(&Event::Cancelled {
                reason: CancelReason::Command
            }),
            ExitCode::from(130)
        );
        assert_eq!(reason(Control::Closed), CancelReason::StdinClosed);
        assert_eq!(reason(Control::Cancel), CancelReason::Command);
        assert_eq!(reason(Control::Stop), CancelReason::Command);
    }

    #[test]
    fn a_go_line_sets_this_takes_timer() -> () {
        let saved: Overrides = Overrides {
            seconds: Some("3".into()),
            standby: true,
            ..Overrides::default()
        };
        assert_eq!(with_go(&saved, Go::default()), saved);
        let untimed: Overrides = with_go(
            &saved,
            Go {
                untimed: true,
                ..Go::default()
            },
        );
        assert!(untimed.untimed && untimed.seconds.is_none());
        let timed: Overrides = with_go(
            &untimed,
            Go {
                seconds: Some("5.25".into()),
                untimed: false,
            },
        );
        assert_eq!(timed.seconds.as_deref(), Some("5.25"));
        assert!(!timed.untimed);
    }

    #[test]
    fn a_standby_waits_for_go_and_anything_else_ends_it() -> () {
        let (sender, controls): (mpsc::Sender<Control>, mpsc::Receiver<Control>) = mpsc::channel();
        sender.send(Control::Go(Ok(Go::default()))).unwrap();
        assert_eq!(wait_for_go(&controls).unwrap(), Go::default());
        sender
            .send(Control::Go(Err("Unknown go option --x".into())))
            .unwrap();
        assert!(matches!(
            wait_for_go(&controls),
            Err(Event::Error {
                code: Code::Usage,
                ..
            })
        ));
        sender.send(Control::Cancel).unwrap();
        assert_eq!(
            wait_for_go(&controls).unwrap_err(),
            Event::Cancelled {
                reason: CancelReason::Command
            }
        );
        drop(sender);
        assert_eq!(
            wait_for_go(&controls).unwrap_err(),
            Event::Cancelled {
                reason: CancelReason::StdinClosed
            }
        );
    }

    #[test]
    fn preflight_codes_come_before_any_input_is_opened() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let settings: PathBuf = temp.path().join("config.yaml");
        let mut scrubber: Scrubber = Scrubber::default();
        let unset: CliError = prepare(&settings, &Overrides::default(), &mut scrubber).unwrap_err();
        assert_eq!(unset.code, Code::DestinationUnset);
        let gone: PathBuf = temp.path().join("gone");
        let missing: CliError = prepare(
            &settings,
            &Overrides {
                output_dir: Some(gone.clone()),
                ..Overrides::default()
            },
            &mut scrubber,
        )
        .unwrap_err();
        assert_eq!(missing.code, Code::DestinationMissing);
        assert!(
            !missing.message.contains(&gone.display().to_string()),
            "{}",
            missing.message
        );
        let folder: Overrides = Overrides {
            output_dir: Some(temp.path().to_owned()),
            ..Overrides::default()
        };
        for (overrides, code) in [
            (
                Overrides {
                    session: Some("bad|name".into()),
                    ..folder.clone()
                },
                Code::SessionInvalid,
            ),
            (
                Overrides {
                    seconds: Some("0".into()),
                    ..folder.clone()
                },
                Code::TimerInvalid,
            ),
            (
                Overrides {
                    count_in: Some(31),
                    ..folder.clone()
                },
                Code::TimerInvalid,
            ),
        ] {
            assert_eq!(
                prepare(&settings, &overrides, &mut scrubber)
                    .unwrap_err()
                    .code,
                code
            );
        }
        std::fs::write(&settings, "schema_version: 9").unwrap();
        assert_eq!(
            prepare(&settings, &folder, &mut scrubber).unwrap_err().code,
            Code::ConfigBroken
        );
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 1);
    }

    #[test]
    fn only_a_header_only_reservation_is_discarded() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let empty: PathBuf = temp.path().join("a.partial.wav");
        std::fs::write(&empty, [0_u8; 44]).unwrap();
        discard_empty_reservation(&empty).unwrap();
        assert!(!empty.exists());
        let audio: PathBuf = temp.path().join("b.partial.wav");
        std::fs::write(&audio, [0_u8; 47]).unwrap();
        assert!(discard_empty_reservation(&audio).is_err());
        assert!(audio.exists());
    }
}
