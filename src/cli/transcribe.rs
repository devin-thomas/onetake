//! `transcribe`: the second pass over a saved take, written beside it as `.txt` and `.words.json`.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Instant;

use super::Scrubber;
use super::args::Mode;
use super::codes::Code;
use super::events::{Event, Stage};
use super::record::{Out, finish};

pub fn run(file: &Path, mode: Mode, started: Instant) -> ExitCode {
    let mut out: Out = Out::new(mode, started);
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
    #[cfg(windows)]
    {
        use super::events::TranscriptDoc;
        use crate::transcript::sidecars::{self, Existing, SidecarError};
        use crate::transcript::{self, FinalTranscript};

        let begun: Instant = Instant::now();
        let (text_file, words_file): (PathBuf, PathBuf) = transcript::sidecars(&path);
        let taken = |file: &Path| -> Event {
            let name: String = file
                .file_name()
                .map(|n: &std::ffi::OsStr| -> String { n.to_string_lossy().into_owned() })
                .unwrap_or_default();
            Event::error(
                Code::TranscriptExists,
                format!("{name} is already in the folder and was not written by OneTake"),
            )
        };
        let saved = |result: Result<(), SidecarError>| -> Option<Event> {
            match result {
                Ok(()) => None,
                Err(SidecarError::Exists(file)) => Some(taken(&file)),
                Err(SidecarError::Io(error)) => Some(Event::error(
                    Code::WriteFailed,
                    scrubber.describe(&anyhow::Error::from(error)),
                )),
            }
        };
        let done: FinalTranscript = match sidecars::existing(&text_file, &words_file) {
            Existing::Foreign(file) => return finish(&mut out, taken(&file)),
            // An earlier pass wrote this take's transcript: report it, write nothing.
            Existing::Complete(done) => done,
            Existing::TextMissing(done) => {
                if let Some(error) = saved(sidecars::write_new(
                    &text_file,
                    &sidecars::text_bytes(&done),
                )) {
                    return finish(&mut out, error);
                }
                done
            }
            Existing::Absent => {
                // The file is checked against the pinned table before it is loaded.
                let model: PathBuf = match crate::models::verified(crate::models::Role::Final) {
                    Ok(model) => model,
                    Err(crate::models::Unavailable::Missing) => {
                        return finish(
                            &mut out,
                            Event::error(
                                Code::TranscriptionUnavailable,
                                "The transcription model is not installed",
                            ),
                        );
                    }
                    Err(crate::models::Unavailable::Damaged) => {
                        return finish(
                            &mut out,
                            Event::error(
                                Code::ModelDamaged,
                                "The transcription model's file is not the one OneTake expects; download it again",
                            ),
                        );
                    }
                };
                let seconds: f64 = hound::WavReader::open(&path)
                    .map(
                        |r: hound::WavReader<std::io::BufReader<std::fs::File>>| -> f64 {
                            f64::from(r.duration()) / f64::from(r.spec().sample_rate.max(1))
                        },
                    )
                    .unwrap_or(0.0);
                out.send(Event::Stage(Stage::Transcribing { seconds }));
                let done: FinalTranscript = match transcript::transcribe_file(&model, &path) {
                    Ok(done) => done,
                    Err(error) => {
                        return finish(
                            &mut out,
                            Event::error(Code::TranscriptionFailed, scrubber.describe(&error)),
                        );
                    }
                };
                if let Some(error) = saved(sidecars::write_both(&done, &text_file, &words_file)) {
                    return finish(&mut out, error);
                }
                done
            }
        };
        finish(
            &mut out,
            Event::Transcribed {
                transcript: TranscriptDoc {
                    words: done.words.len(),
                    text: done.text,
                    model: done.model,
                    text_file: text_file.to_string_lossy().into_owned(),
                    words_file: words_file.to_string_lossy().into_owned(),
                    elapsed_ms: u64::try_from(begun.elapsed().as_millis()).unwrap_or(u64::MAX),
                },
            },
        )
    }
    #[cfg(not(windows))]
    {
        let _ = Stage::Opening;
        finish(
            &mut out,
            Event::error(
                Code::TranscriptionUnavailable,
                "Transcription is available on Windows",
            ),
        )
    }
}

/// `warm`: runs both models over a second of silence. The first run of a new build compiles
/// the GPU shaders, several seconds the driver then caches; doing it here keeps that wait out
/// of the first take. A model is checked against the pinned table first (hashed the first time
/// it is seen), and one that fails is not loaded. With `--json`, prints `{"warmed": [...]}`.
pub fn warm(mode: Mode) -> ExitCode {
    let mut warmed: Vec<&'static str> = Vec::new();
    #[cfg(windows)]
    {
        use crate::models::{self, Role};
        use crate::transcript;
        let silence: Vec<f32> = vec![0.0; transcript::RATE as usize];
        for role in Role::ALL {
            if let Ok(model) = models::verified(role)
                && transcript::warm_model(&model, &silence).is_ok()
            {
                warmed.push(models::spec(role).file.as_str());
            }
        }
    }
    if mode == Mode::Json {
        println!("{}", serde_json::json!({ "warmed": warmed }));
    } else {
        println!("Warmed {} model(s).", warmed.len());
    }
    ExitCode::SUCCESS
}
