//! Event stream schema 1.0: one JSON object per line with `type`, `seq` and `t_ms`.

use std::io::Write;
use std::time::Instant;

use serde::Serialize;

use super::codes::Code;
use super::models::ModelDoc;
use crate::config::ChannelMode;
use crate::models::Role;

pub const EVENTS_SCHEMA: &str = "onetake-events";
pub const SCHEMA_VERSION: &str = "1.0";

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    Hello {
        schema: &'static str,
        schema_version: &'static str,
        tool: &'static str,
        tool_version: &'static str,
        pid: u32,
    },
    Stage(Stage),
    CountIn {
        remaining: u32,
    },
    Input {
        name: String,
        sample_rate: u32,
        channels: u16,
        source_channels: u16,
        mode: ChannelMode,
        mono_channel: u16,
    },
    Level {
        peak: f32,
        clipped: bool,
        frames: u64,
        seconds: f64,
    },
    Progress {
        position_seconds: f64,
        total_seconds: f64,
    },
    /// `models download`: bytes on disk of the models this call downloads, of their total.
    #[serde(rename = "progress")]
    Fetched {
        model: Role,
        bytes: u64,
        total: u64,
    },
    /// Live words during a take. `append` extends the committed text, which never shrinks
    /// unless `replace` is present; `tentative` is the whole revisable tail after it.
    Transcript {
        append: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        replace: Option<String>,
        tentative: String,
        done: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    #[serde(rename = "result")]
    Saved {
        take: Take,
    },
    #[serde(rename = "result")]
    Finished {
        finished: bool,
    },
    #[serde(rename = "result")]
    Transcribed {
        transcript: TranscriptDoc,
    },
    /// `models download` finished: every model's state, as `models --json` lists them.
    #[serde(rename = "result")]
    ModelsReady {
        models: Vec<ModelDoc>,
    },
    Error {
        code: Code,
        message: String,
        details: Details,
    },
    Cancelled {
        reason: CancelReason,
    },
}

impl Event {
    pub fn hello() -> Self {
        Event::Hello {
            schema: EVENTS_SCHEMA,
            schema_version: SCHEMA_VERSION,
            tool: super::TOOL,
            tool_version: super::VERSION,
            pid: std::process::id(),
        }
    }

    pub fn error(code: Code, message: impl Into<String>) -> Self {
        Event::Error {
            code,
            message: message.into(),
            details: Details::default(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "stage", rename_all = "snake_case")]
pub enum Stage {
    /// `record --standby`: loaded and waiting for `go`; no input is open.
    Standby,
    Preparing,
    CountIn {
        seconds: u32,
    },
    Opening,
    Recording {
        target_frames: Option<u64>,
        target_seconds: Option<f64>,
        take_name: String,
    },
    Finalizing {
        padding_frames: u64,
    },
    Playing {
        total_seconds: f64,
    },
    Transcribing {
        seconds: f64,
    },
    /// `models download` is fetching this model.
    Downloading {
        model: Role,
    },
}

/// The second pass's result: the text, and the files saved beside the take.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TranscriptDoc {
    pub text: String,
    pub model: String,
    pub text_file: String,
    pub words_file: String,
    pub words: usize,
    pub elapsed_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Take {
    pub file: String,
    pub name: String,
    pub frames: u64,
    pub seconds: f64,
    pub sample_rate: u32,
    pub channels: u16,
    pub padded_frames: u64,
    pub clipped: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Details {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partial_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partial_name: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CancelReason {
    Command,
    StdinClosed,
}

#[derive(Serialize)]
struct Envelope<'a> {
    #[serde(flatten)]
    event: &'a Event,
    seq: u64,
    t_ms: u64,
}

/// Serializes one event as its line, without the trailing newline.
pub fn line(event: &Event, seq: u64, t_ms: u64) -> String {
    serde_json::to_string(&Envelope { event, seq, t_ms }).unwrap_or_else(
        |error: serde_json::Error| -> String {
            // Every field is a plain value; this only guards against a future non-finite float.
            format!(
                "{{\"type\":\"error\",\"code\":\"INTERNAL\",\"message\":\"Cannot encode event: {error}\",\"details\":{{}},\"seq\":{seq},\"t_ms\":{t_ms}}}"
            )
        },
    )
}

/// Writes events in order, numbering them from 0. A failed write is remembered, so the
/// caller can treat it as its host going away.
pub struct Emitter<W: Write> {
    sink: W,
    started: Instant,
    seq: u64,
    failed: bool,
}

impl<W: Write> Emitter<W> {
    pub fn new(sink: W, started: Instant) -> Self {
        Self {
            sink,
            started,
            seq: 0,
            failed: false,
        }
    }

    pub fn emit(&mut self, event: &Event) -> () {
        let t_ms: u64 = u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let mut text: String = line(event, self.seq, t_ms);
        text.push('\n');
        self.seq += 1;
        if self.failed {
            return;
        }
        if self
            .sink
            .write_all(text.as_bytes())
            .and_then(|()| -> std::io::Result<()> { self.sink.flush() })
            .is_err()
        {
            self.failed = true;
        }
    }

    pub fn failed(&self) -> bool {
        self.failed
    }

    #[cfg(test)]
    pub fn into_inner(self) -> W {
        self.sink
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn value(event: &Event) -> Value {
        serde_json::from_str(&line(event, 7, 42)).unwrap()
    }

    #[test]
    fn every_event_carries_type_seq_and_time() -> () {
        let hello: Value = value(&Event::hello());
        assert_eq!(hello["type"], "hello");
        assert_eq!(hello["schema"], "onetake-events");
        assert_eq!(hello["schema_version"], "1.0");
        assert_eq!(hello["tool"], "onetake-cli");
        assert_eq!(hello["tool_version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(hello["seq"], 7);
        assert_eq!(hello["t_ms"], 42);
        assert!(hello["pid"].as_u64().is_some());
    }

    #[test]
    fn stages_nest_their_own_tag() -> () {
        assert_eq!(
            value(&Event::Stage(Stage::Preparing)),
            json!({"type":"stage","stage":"preparing","seq":7,"t_ms":42})
        );
        assert_eq!(
            value(&Event::Stage(Stage::CountIn { seconds: 3 })),
            json!({"type":"stage","stage":"count_in","seconds":3,"seq":7,"t_ms":42})
        );
        assert_eq!(
            value(&Event::Stage(Stage::Recording {
                target_frames: None,
                target_seconds: None,
                take_name: "Takes-1127261432-1.wav".into(),
            })),
            json!({"type":"stage","stage":"recording","target_frames":null,"target_seconds":null,
                   "take_name":"Takes-1127261432-1.wav","seq":7,"t_ms":42})
        );
        assert_eq!(
            value(&Event::Stage(Stage::Finalizing { padding_frames: 12 }))["padding_frames"],
            12
        );
    }

    #[test]
    fn results_errors_and_cancellations_match_the_contract() -> () {
        let saved: Value = value(&Event::Saved {
            take: Take {
                file: "C:\\Takes\\Takes-1127261432-1.wav".into(),
                name: "Takes-1127261432-1.wav".into(),
                frames: 252_000,
                seconds: 5.25,
                sample_rate: 48_000,
                channels: 1,
                padded_frames: 10,
                clipped: false,
            },
        });
        assert_eq!(saved["type"], "result");
        assert_eq!(saved["take"]["frames"], 252_000);
        assert_eq!(saved["take"]["seconds"], 5.25);
        assert_eq!(value(&Event::Finished { finished: true })["type"], "result");
        let error: Value = value(&Event::error(Code::DestinationMissing, "gone"));
        assert_eq!(
            error,
            json!({"type":"error","code":"DESTINATION_MISSING","message":"gone","details":{},"seq":7,"t_ms":42})
        );
        let kept: Value = value(&Event::Error {
            code: Code::WriteFailed,
            message: "disk full".into(),
            details: Details {
                partial_file: Some("C:\\Takes\\a.partial.wav".into()),
                partial_name: Some("a.partial.wav".into()),
            },
        });
        assert_eq!(kept["details"]["partial_name"], "a.partial.wav");
        assert_eq!(
            value(&Event::Cancelled {
                reason: CancelReason::StdinClosed
            })["reason"],
            "stdin_closed"
        );
        assert_eq!(
            value(&Event::Input {
                name: "Mic".into(),
                sample_rate: 48_000,
                channels: 1,
                source_channels: 2,
                mode: ChannelMode::Mono,
                mono_channel: 2,
            })["mode"],
            "mono"
        );
        let level: Value = value(&Event::Level {
            peak: 0.5,
            clipped: true,
            frames: 1600,
            seconds: 1600.0 / 48_000.0,
        });
        assert_eq!(level["peak"], 0.5);
        assert_eq!(level["clipped"], true);
        assert_eq!(
            value(&Event::Stage(Stage::Downloading { model: Role::Final })),
            json!({"type":"stage","stage":"downloading","model":"final","seq":7,"t_ms":42})
        );
        assert_eq!(
            value(&Event::Fetched {
                model: Role::Live,
                bytes: 10,
                total: 20
            }),
            json!({"type":"progress","model":"live","bytes":10,"total":20,"seq":7,"t_ms":42})
        );
        assert_eq!(
            value(&Event::ModelsReady { models: Vec::new() }),
            json!({"type":"result","models":[],"seq":7,"t_ms":42})
        );
    }

    #[test]
    fn emitter_numbers_lines_and_remembers_a_failed_write() -> () {
        let mut emitter: Emitter<Vec<u8>> = Emitter::new(Vec::new(), Instant::now());
        emitter.emit(&Event::hello());
        emitter.emit(&Event::Stage(Stage::Opening));
        let text: String = String::from_utf8(emitter.into_inner()).unwrap();
        let lines: Vec<&str> = text.split_terminator('\n').collect();
        assert_eq!(lines.len(), 2);
        assert!(!text.contains('\r'));
        for (seq, line) in lines.iter().enumerate() {
            let parsed: Value = serde_json::from_str(line).unwrap();
            assert_eq!(parsed["seq"], seq as u64);
        }

        struct Broken;
        impl Write for Broken {
            fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
                Err(std::io::Error::from(std::io::ErrorKind::BrokenPipe))
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut broken: Emitter<Broken> = Emitter::new(Broken, Instant::now());
        assert!(!broken.failed());
        broken.emit(&Event::hello());
        assert!(broken.failed());
    }
}
