//! `models`: which speech models are installed; `models download`: fetch the missing ones, with
//! progress events (docs/TOOL-CONTRACT.md, "Speech models").

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;

use super::args::Mode;
use super::codes::Code;
use super::control;
use super::events::{Event, Stage};
use super::record::{Out, finish, next_control, reason};
use crate::models::{self, Credit, Installed, Role, Spec};

/// One model as the models document and a download's result report it. Names, sizes and
/// credits only: the shell keeps the folder, and the page sees none of it but the state.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ModelDoc {
    pub role: Role,
    pub file: String,
    pub state: State,
    pub bytes: u64,
    /// Bytes of an earlier download waiting to be resumed.
    pub partial_bytes: u64,
    #[serde(flatten)]
    pub credit: Credit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Ready,
    Missing,
    /// A file is at the name but is not the pinned one; it is never loaded.
    Damaged,
}

#[derive(Serialize)]
struct ModelsDocument {
    schema: &'static str,
    schema_version: &'static str,
    /// Whether this build transcribes (Windows).
    supported: bool,
    folder: Option<String>,
    models: Vec<ModelDoc>,
}

/// Space kept free beyond the download itself.
const MARGIN: u64 = 256 * 1024 * 1024;
/// Progress events come at most this often.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const POLL: Duration = Duration::from_millis(20);

fn partial(directory: &std::path::Path, spec: &Spec) -> u64 {
    std::fs::metadata(models::part_path(directory, spec))
        .map(|m: std::fs::Metadata| -> u64 { m.len().min(spec.bytes) })
        .unwrap_or(0)
}

/// Each model's state now. Hashes a file only the first time it is seen (see `models::check`).
pub fn docs(directory: Option<&std::path::Path>) -> Vec<ModelDoc> {
    Role::ALL
        .into_iter()
        .map(|role: Role| -> ModelDoc {
            let spec: &Spec = models::spec(role);
            let (state, partial_bytes): (State, u64) = match directory {
                None => (State::Missing, 0),
                Some(directory) => match models::check(spec, directory) {
                    Ok(Installed::Ready) => (State::Ready, 0),
                    Ok(Installed::Missing { partial }) => (State::Missing, partial.min(spec.bytes)),
                    // A file that cannot be read cannot be shown to be the pinned one.
                    Ok(Installed::Damaged) | Err(_) => (State::Damaged, partial(directory, spec)),
                },
            };
            ModelDoc {
                role,
                file: spec.file.clone(),
                state,
                bytes: spec.bytes,
                partial_bytes,
                credit: spec.credit.clone(),
            }
        })
        .collect()
}

/// About a size for a person: "716 MB".
fn size(bytes: u64) -> String {
    let mb: f64 = bytes as f64 / (1024.0 * 1024.0);
    if mb >= 1024.0 {
        format!("{:.1} GB", mb / 1024.0)
    } else {
        format!("{mb:.0} MB")
    }
}

pub fn run_list(mode: Mode) -> ExitCode {
    let directory: Option<PathBuf> = models::directory();
    let models: Vec<ModelDoc> = docs(directory.as_deref());
    if mode == Mode::Json {
        super::print_json(&ModelsDocument {
            schema: "onetake-models",
            schema_version: "1.0",
            supported: cfg!(windows),
            folder: directory
                .as_ref()
                .map(|d: &PathBuf| -> String { d.display().to_string() }),
            models,
        });
        return ExitCode::SUCCESS;
    }
    match &directory {
        Some(directory) => println!("Speech models in {}:", directory.display()),
        None => println!("Speech models: no folder (set LOCALAPPDATA or ONETAKE_MODELS)."),
    }
    let mut missing: u64 = 0;
    for model in &models {
        let what: &str = match model.role {
            Role::Live => "live words",
            Role::Final => "second pass",
        };
        let state: &str = match model.state {
            State::Ready => "ready",
            State::Missing => "not installed",
            State::Damaged => "damaged, download again",
        };
        if model.state != State::Ready {
            missing += model.bytes - model.partial_bytes;
        }
        println!(
            "  {what:<12} {}  {state} ({})",
            model.file,
            size(model.bytes)
        );
    }
    if missing > 0 {
        println!(
            "Run onetake-cli models download to get them ({} to download).",
            size(missing)
        );
    }
    ExitCode::SUCCESS
}

/// What the download thread tells the main thread.
#[cfg(windows)]
enum Report {
    Model(Role),
    /// Bytes on disk of the models this call downloads.
    Bytes(u64),
    Done(Result<(), models::fetch::Failure>),
}

pub fn run_download(mode: Mode, started: Instant) -> ExitCode {
    let mut out: Out = Out::new(mode, started);
    let controls: mpsc::Receiver<control::Control> = control::spawn(mode == Mode::Human);
    out.send(Event::hello());
    #[cfg(windows)]
    {
        download(&mut out, &controls)
    }
    #[cfg(not(windows))]
    {
        let _ = controls;
        finish(
            &mut out,
            Event::error(
                Code::TranscriptionUnavailable,
                "Speech models are used on Windows only",
            ),
        )
    }
}

#[cfg(windows)]
fn download(out: &mut Out, controls: &mpsc::Receiver<control::Control>) -> ExitCode {
    use models::fetch::{self, Failure};

    let Some(directory): Option<PathBuf> = models::directory() else {
        return finish(
            out,
            Event::error(
                Code::ModelsUnwritable,
                "LOCALAPPDATA is not set; set ONETAKE_MODELS",
            ),
        );
    };
    let mut scrubber: super::Scrubber = super::Scrubber::default();
    scrubber.add(&directory);
    let describe = |error: &dyn std::fmt::Display| -> String { scrubber.clean(&error.to_string()) };
    if let Err(error) = std::fs::create_dir_all(&directory) {
        return finish(out, Event::error(Code::ModelsUnwritable, describe(&error)));
    }
    let mut wanted: Vec<&'static Spec> = Vec::new();
    let mut needed: u64 = 0;
    for role in Role::ALL {
        let spec: &'static Spec = models::spec(role);
        match models::check(spec, &directory) {
            Ok(Installed::Ready) => continue,
            Ok(Installed::Missing { .. } | Installed::Damaged) => {}
            Err(error) => {
                return finish(out, Event::error(Code::ModelsUnwritable, describe(&error)));
            }
        }
        wanted.push(spec);
        needed += spec.bytes - partial(&directory, spec);
    }
    if wanted.is_empty() {
        return finish(
            out,
            Event::ModelsReady {
                models: docs(Some(&directory)),
            },
        );
    }
    if let Ok(free) = fs2::available_space(&directory)
        && free < needed + MARGIN
    {
        return finish(
            out,
            Event::error(
                Code::ModelsNoSpace,
                format!(
                    "The models need {} bytes and {} more kept free; the drive has {free}",
                    needed, MARGIN
                ),
            ),
        );
    }
    let total: u64 = wanted.iter().map(|s: &&Spec| -> u64 { s.bytes }).sum();
    let (sender, reports): (mpsc::Sender<Report>, mpsc::Receiver<Report>) = mpsc::channel();
    let folder: PathBuf = directory.clone();
    let worker = move || -> () {
        let agent: ureq::Agent = fetch::agent();
        let mut before: u64 = 0;
        for spec in wanted {
            let _ = sender.send(Report::Model(spec.role));
            let mut progress = |bytes: u64| -> () {
                let _ = sender.send(Report::Bytes(before + bytes));
            };
            if let Err(failure) = fetch::fetch(&agent, spec, &folder, &mut progress) {
                let _ = sender.send(Report::Done(Err(failure)));
                return;
            }
            before += spec.bytes;
        }
        let _ = sender.send(Report::Done(Ok(())));
    };
    if let Err(error) = std::thread::Builder::new()
        .name("onetake-download".into())
        .spawn(worker)
    {
        return finish(out, Event::error(Code::Internal, describe(&error)));
    }
    let mut model: Option<Role> = None;
    let mut bytes: Option<u64> = None;
    let mut sent: Option<(u64, Instant)> = None;
    loop {
        // Cancelling leaves the part file for the next download to resume; the download thread
        // ends with the process.
        if let Some(control) = next_control(controls, out) {
            return finish(
                out,
                Event::Cancelled {
                    reason: reason(control),
                },
            );
        }
        let report: Option<Report> = match reports.recv_timeout(POLL) {
            Ok(report) => Some(report),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return finish(
                    out,
                    Event::error(Code::Internal, "The download ended without an outcome"),
                );
            }
        };
        match report {
            Some(Report::Model(role)) => {
                model = Some(role);
                out.send(Event::Stage(Stage::Downloading { model: role }));
            }
            Some(Report::Bytes(now)) => bytes = Some(now),
            Some(Report::Done(Ok(()))) => {
                if let Some(role) = model {
                    out.send(Event::Fetched {
                        model: role,
                        bytes: total,
                        total,
                    });
                }
                return finish(
                    out,
                    Event::ModelsReady {
                        models: docs(Some(&directory)),
                    },
                );
            }
            Some(Report::Done(Err(failure))) => {
                let (code, message): (Code, String) = match failure {
                    Failure::Network(message) => (Code::DownloadFailed, message),
                    Failure::Mismatch(message) => (Code::DownloadMismatch, message),
                    Failure::Unwritable(message) => (Code::ModelsUnwritable, message),
                    Failure::Busy => (
                        Code::ModelsBusy,
                        "Another onetake-cli is downloading this model".to_owned(),
                    ),
                };
                return finish(out, Event::error(code, scrubber.clean(&message)));
            }
            None => {}
        }
        // The newest count, at most every PROGRESS_INTERVAL; a count held back by the interval
        // goes out on a later turn of the loop.
        if let (Some(role), Some(now)) = (model, bytes)
            && sent.is_none_or(|(before, at): (u64, Instant)| -> bool {
                before != now && at.elapsed() >= PROGRESS_INTERVAL
            })
        {
            out.send(Event::Fetched {
                model: role,
                bytes: now,
                total,
            });
            sent = Some((now, Instant::now()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_read_the_way_windows_counts_them() -> () {
        assert_eq!(size(751_094_240), "716 MB");
        assert_eq!(size(751_094_240 + 739_508_576), "1.4 GB");
    }

    #[test]
    fn the_models_document_names_each_model_with_its_credit() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let models: Vec<ModelDoc> = docs(Some(temp.path()));
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].role, Role::Live);
        assert_eq!(models[1].role, Role::Final);
        for model in &models {
            assert_eq!(model.state, State::Missing);
            let json: serde_json::Value = serde_json::to_value(model).unwrap();
            for field in [
                "file",
                "state",
                "bytes",
                "partial_bytes",
                "title",
                "license",
                "license_url",
                "source_url",
                "converted_from",
            ] {
                assert!(json.get(field).is_some(), "{field} in {json}");
            }
        }
    }
}
