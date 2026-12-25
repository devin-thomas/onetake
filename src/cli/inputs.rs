//! `inputs`: the connected microphones and the one the settings select.

use std::path::Path;
use std::process::ExitCode;

use serde::Serialize;

use super::args::Mode;
use super::codes::{Code, classify};
use super::{CliError, fail, print_json};
use crate::audio::{InputDetails, SelectedInput, inspect_selection, list_input_details};
use crate::config::Config;

#[derive(Debug, Serialize)]
pub struct InputsDocument {
    schema: &'static str,
    schema_version: &'static str,
    inputs: Vec<InputEntry>,
    selection: Selection,
}

#[derive(Debug, Serialize)]
struct InputEntry {
    key: String,
    name: String,
    is_default: bool,
    channels: Option<u16>,
    sample_rate: Option<u32>,
}

#[derive(Debug, Serialize)]
struct Selection {
    mode: &'static str,
    key: Option<String>,
    name: Option<String>,
    problem: Option<Code>,
    channels: Option<u16>,
    sample_rate: Option<u32>,
    stereo_available: bool,
}

fn selection_problem(error: &anyhow::Error) -> Code {
    match classify(error, Code::InputOpenFailed) {
        code @ (Code::InputNone
        | Code::InputPinnedMissing
        | Code::InputChannelInvalid
        | Code::InputOpenFailed) => code,
        // The selection's codes are these four; a privacy refusal is an open failure here.
        _ => Code::InputOpenFailed,
    }
}

pub fn document(
    config: &Config,
    listed: Vec<InputDetails>,
    selected: SelectedInput,
) -> InputsDocument {
    InputsDocument {
        schema: "onetake-inputs",
        schema_version: "1.0",
        inputs: listed
            .into_iter()
            .map(|input: InputDetails| -> InputEntry {
                InputEntry {
                    key: input.device_id,
                    name: input.name,
                    is_default: input.is_default,
                    channels: input.channels,
                    sample_rate: input.sample_rate,
                }
            })
            .collect(),
        selection: Selection {
            mode: if config.pinned_input.is_some() {
                "pinned"
            } else {
                "default"
            },
            key: selected.device_id,
            name: selected.name,
            problem: selected.problem.as_ref().map(selection_problem),
            channels: selected.channels,
            sample_rate: selected.sample_rate,
            stereo_available: selected.channels.is_some_and(|c: u16| -> bool { c >= 2 }),
        },
    }
}

pub fn run(path: &Path, mode: Mode) -> ExitCode {
    let config: Config = match super::settings::current(path) {
        Ok(config) => config,
        Err(error) => return fail(mode, &error),
    };
    let listed: Vec<InputDetails> = match list_input_details() {
        Ok(listed) => listed,
        Err(error) => {
            return fail(
                mode,
                &CliError::new(
                    classify(&error, Code::InputOpenFailed),
                    format!("{error:#}"),
                ),
            );
        }
    };
    let selected: SelectedInput = inspect_selection(&config);
    let document: InputsDocument = document(&config, listed, selected);
    match mode {
        Mode::Human => print!("{}", human(&document)),
        Mode::Json | Mode::Events => print_json(&document),
    }
    ExitCode::SUCCESS
}

/// The list for a person at a terminal. Device names and keys come from the system and its
/// drivers, and a Bluetooth device names itself: their control characters are left out here, so a
/// crafted name cannot move the cursor, retitle the window or hide a line. `--json` keeps them exact.
fn human(document: &InputsDocument) -> String {
    let mut out: String = String::new();
    if document.inputs.is_empty() {
        out.push_str("No microphones are connected.\n");
    }
    for input in &document.inputs {
        let format: String = match (input.channels, input.sample_rate) {
            (Some(channels), Some(rate)) => format!("{channels} ch, {rate} Hz"),
            _ => "format unreadable".to_owned(),
        };
        out.push_str(&format!(
            "{} {} ({format})\n    key: {}\n",
            if input.is_default { "*" } else { " " },
            printable(&input.name),
            printable(&input.key)
        ));
    }
    let selection: &Selection = &document.selection;
    out.push_str(&format!(
        "Selected: {} ({})\n",
        selection
            .name
            .as_deref()
            .map_or_else(|| -> String { "none".to_owned() }, printable),
        if selection.mode == "pinned" {
            "pinned"
        } else {
            "system default"
        }
    ));
    if let Some(problem) = selection.problem {
        out.push_str(&format!("  Problem: {}\n", problem.as_str()));
    }
    out
}

/// The text without its control characters (C0, DEL and C1: escape sequences, carriage returns,
/// line breaks, bells).
fn printable(text: &str) -> String {
    text.chars()
        .filter(|c: &char| -> bool { !c.is_control() })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::problem::{Problem, ProblemError};

    #[test]
    fn document_shape_matches_the_contract() -> () {
        let listed: Vec<InputDetails> = vec![
            InputDetails {
                host: "WASAPI".into(),
                name: "Desk".into(),
                device_id: "wasapi:{a}".into(),
                is_default: true,
                channels: Some(2),
                sample_rate: Some(48_000),
            },
            InputDetails {
                host: "WASAPI".into(),
                name: "Broken".into(),
                device_id: "wasapi:{b}".into(),
                is_default: false,
                channels: None,
                sample_rate: None,
            },
        ];
        let selected: SelectedInput = SelectedInput {
            device_id: Some("wasapi:{a}".into()),
            name: Some("Desk".into()),
            channels: Some(2),
            sample_rate: Some(48_000),
            problem: None,
        };
        let json: serde_json::Value =
            serde_json::to_value(document(&Config::default(), listed, selected)).unwrap();
        assert_eq!(json["schema"], "onetake-inputs");
        assert_eq!(json["inputs"][0]["key"], "wasapi:{a}");
        assert_eq!(json["inputs"][1]["channels"], serde_json::Value::Null);
        assert_eq!(json["selection"]["mode"], "default");
        assert_eq!(json["selection"]["stereo_available"], true);
        assert_eq!(json["selection"]["problem"], serde_json::Value::Null);
        let pinned: Config = Config {
            pinned_input: Some(crate::config::PinnedInput {
                host: "WASAPI".into(),
                name: "Gone".into(),
                device_id: Some("wasapi:{gone}".into()),
            }),
            ..Config::default()
        };
        let missing: SelectedInput = SelectedInput {
            device_id: Some("wasapi:{gone}".into()),
            name: Some("Gone".into()),
            channels: None,
            sample_rate: None,
            problem: Some(ProblemError::new(Problem::InputPinnedMissing, "gone").into()),
        };
        let json: serde_json::Value =
            serde_json::to_value(document(&pinned, Vec::new(), missing)).unwrap();
        assert_eq!(json["selection"]["mode"], "pinned");
        assert_eq!(json["selection"]["problem"], "INPUT_PINNED_MISSING");
        assert_eq!(json["selection"]["stereo_available"], false);
    }

    #[test]
    fn human_output_leaves_out_control_characters_and_json_keeps_them() -> () {
        let hostile: &str = "Desk\u{1b}]0;owned\u{7}\u{1b}[2J\r\nFake line\u{9b}31m";
        let listed: Vec<InputDetails> = vec![InputDetails {
            host: "WASAPI".into(),
            name: hostile.into(),
            device_id: "wasapi:{a}\u{1b}[1A".into(),
            is_default: true,
            channels: Some(1),
            sample_rate: Some(48_000),
        }];
        let selected: SelectedInput = SelectedInput {
            device_id: Some("wasapi:{a}".into()),
            name: Some(hostile.into()),
            channels: Some(1),
            sample_rate: Some(48_000),
            problem: None,
        };
        let document: InputsDocument = document(&Config::default(), listed, selected);
        let text: String = human(&document);
        assert!(
            text.chars()
                .all(|c: char| -> bool { c == '\n' || !c.is_control() }),
            "{text:?}"
        );
        assert_eq!(
            text,
            "* Desk]0;owned[2JFake line31m (1 ch, 48000 Hz)\n    key: wasapi:{a}[1A\nSelected: Desk]0;owned[2JFake line31m (system default)\n"
        );
        let json: serde_json::Value = serde_json::to_value(&document).unwrap();
        assert_eq!(json["inputs"][0]["name"], hostile);
        assert_eq!(json["selection"]["name"], hostile);
    }
}
