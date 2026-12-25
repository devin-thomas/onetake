//! `onetake-cli`: the recorder core as a command line for people and for the app's adapter.
//! `desktop/docs/TOOL-CONTRACT.md` is the specification.

mod args;
mod codes;
mod control;
mod events;
mod inputs;
mod models;
mod play;
mod record;
mod recover;
mod settings;
mod transcribe;

use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Instant;

use serde::Serialize;

use args::{Command, Invocation, Mode, UsageError};
use codes::Code;
use events::{Emitter, Event};

pub const TOOL: &str = "onetake-cli";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// A refusal with a contract code and a developer message that names no caller paths.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CliError {
    pub code: Code,
    pub message: String,
}

impl CliError {
    pub fn new(code: Code, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

#[derive(Serialize)]
struct ErrorDocument<'a> {
    error: ErrorBody<'a>,
}

#[derive(Serialize)]
struct ErrorBody<'a> {
    code: Code,
    message: &'a str,
}

/// Replaces caller-supplied paths in free text, so messages never echo them.
#[derive(Clone, Debug, Default)]
pub struct Scrubber {
    paths: Vec<String>,
}

impl Scrubber {
    pub fn add(&mut self, path: &Path) -> () {
        let mut forms: Vec<String> = vec![path.display().to_string()];
        if let Ok(canonical) = dunce::canonicalize(path) {
            forms.push(canonical.display().to_string());
        }
        if let Ok(absolute) = std::path::absolute(path) {
            forms.push(absolute.display().to_string());
        }
        for form in forms {
            if form.len() > 1 && !self.paths.contains(&form) {
                self.paths.push(form);
            }
        }
        // Longer paths first, so a folder never leaves its file's tail behind.
        self.paths
            .sort_by_key(|p: &String| -> std::cmp::Reverse<usize> { std::cmp::Reverse(p.len()) });
    }

    pub fn clean(&self, text: &str) -> String {
        let mut text: String = text.to_owned();
        for path in &self.paths {
            text = text.replace(path.as_str(), "<path>");
        }
        text
    }

    pub fn describe(&self, error: &anyhow::Error) -> String {
        self.clean(&format!("{error:#}"))
    }
}

/// Resolves a person's relative path against the current folder.
pub fn absolute(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_: std::io::Error| -> PathBuf { path.to_owned() })
}

pub fn default_config_path() -> Result<PathBuf, CliError> {
    #[cfg(windows)]
    {
        let appdata: OsString = std::env::var_os("APPDATA").ok_or_else(|| -> CliError {
            CliError::new(Code::Internal, "APPDATA is not set; pass --config")
        })?;
        Ok(PathBuf::from(appdata).join("OneTake").join("config.yaml"))
    }
    #[cfg(target_os = "macos")]
    {
        let home: OsString = std::env::var_os("HOME").ok_or_else(|| -> CliError {
            CliError::new(Code::Internal, "HOME is not set; pass --config")
        })?;
        Ok(PathBuf::from(home)
            .join("Library/Application Support/OneTake")
            .join("config.yaml"))
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let base: PathBuf = match std::env::var_os("XDG_CONFIG_HOME") {
            Some(base) if !base.is_empty() => PathBuf::from(base),
            _ => PathBuf::from(std::env::var_os("HOME").ok_or_else(|| -> CliError {
                CliError::new(Code::Internal, "HOME is not set; pass --config")
            })?)
            .join(".config"),
        };
        Ok(base.join("OneTake").join("config.yaml"))
    }
}

/// Writes one compact JSON document and a newline.
pub fn print_json<T: Serialize>(value: &T) -> () {
    let text: String = serde_json::to_string(value).unwrap_or_else(
        |error: serde_json::Error| -> String {
            format!("{{\"error\":{{\"code\":\"INTERNAL\",\"message\":\"Cannot encode answer: {error}\"}}}}")
        },
    );
    let mut stdout: std::io::StdoutLock<'static> = std::io::stdout().lock();
    // Nothing else can report a closed stdout for a one-shot answer.
    let _ = writeln!(stdout, "{text}").and_then(|()| -> std::io::Result<()> { stdout.flush() });
}

fn print_error_json(error: &CliError) -> () {
    print_json(&ErrorDocument {
        error: ErrorBody {
            code: error.code,
            message: &error.message,
        },
    });
}

/// Reports a one-shot refusal in the caller's mode and returns its exit code.
pub fn fail(mode: Mode, error: &CliError) -> ExitCode {
    match mode {
        Mode::Json => print_error_json(error),
        Mode::Events => {
            let mut emitter: Emitter<std::io::Stdout> =
                Emitter::new(std::io::stdout(), Instant::now());
            emitter.emit(&Event::hello());
            emitter.emit(&Event::error(error.code, error.message.clone()));
        }
        Mode::Human => eprintln!("{}", error.message),
    }
    ExitCode::from(error.code.exit_code())
}

const HELP: &str = "\
OneTake records one take at a time to a 24-bit WAV.

Usage:
  onetake-cli record                  record with the saved settings; Enter stops
  onetake-cli record --seconds 30     a timed take; Enter stops early (filled with silence)
  onetake-cli inputs                  list microphones
  onetake-cli config get              print the settings
  onetake-cli config set KEY=VALUE    change settings, for example output_directory=D:\\Takes
  onetake-cli config reset            move a broken settings file aside and start fresh
  onetake-cli recover                 repair takes left as .partial.wav by a crash
  onetake-cli play -- take.wav        play a take; Enter stops
  onetake-cli transcribe -- take.wav  the second pass: the take's words beside it
  onetake-cli models                  which speech models are installed
  onetake-cli models download         download the missing speech models (about 1.4 GB)
  onetake-cli --capabilities          describe this tool as JSON
  onetake-cli --help | --version

Record options (this take only, never saved):
  --seconds S  --untimed  --count-in N  --output-dir D  --session NAME

Settings keys: output_directory, session_name_override, pinned_input, mono_channel,
channel_mode, timer_enabled, timer_seconds, count_in_seconds.

Common options:
  --config PATH   settings file (default: %APPDATA%\\OneTake\\config.yaml on Windows)
  --json          one JSON document on stdout (config, inputs, recover, models)
  --events 1      a JSON event stream on stdout (record, play, transcribe, models download)

Exit codes: 0 done, 1 error, 2 usage error, 130 cancelled.
";

#[derive(Serialize)]
struct Capabilities {
    schema: &'static str,
    schema_version: &'static str,
    tool: &'static str,
    tool_version: &'static str,
    events: [u32; 1],
    features: Vec<&'static str>,
    audio: AudioCapability,
}

#[derive(Serialize)]
struct AudioCapability {
    host: String,
    available: bool,
}

fn capabilities() -> ExitCode {
    let (host, available): (String, bool) =
        std::panic::catch_unwind(crate::audio::audio_host_status).unwrap_or_else(
            |_: Box<dyn std::any::Any + Send>| -> (String, bool) { ("unknown".into(), false) },
        );
    print_json(&Capabilities {
        schema: "onetake-capabilities",
        schema_version: "1.0",
        tool: TOOL,
        tool_version: VERSION,
        events: [1],
        features: {
            let mut features: Vec<&'static str> = vec![
                "record", "play", "inputs", "config", "recover", "standby", "models",
            ];
            // Present only when this build can transcribe and a file of the model's pinned size
            // is installed; its contents are checked when it loads.
            if cfg!(windows) && crate::models::present(crate::models::Role::Live) {
                features.push("live_transcript");
            }
            if cfg!(windows) && crate::models::present(crate::models::Role::Final) {
                features.push("transcribe");
            }
            features
        },
        audio: AudioCapability { host, available },
    });
    ExitCode::SUCCESS
}

fn config_path(invocation: &Invocation) -> Result<PathBuf, CliError> {
    match &invocation.config {
        Some(path) => Ok(absolute(path)),
        None => default_config_path(),
    }
}

pub fn main() -> ExitCode {
    let started: Instant = Instant::now();
    let arguments: Vec<OsString> = std::env::args_os().skip(1).collect();
    let invocation: Invocation = match args::parse(&arguments) {
        Ok(invocation) => invocation,
        Err(UsageError { mode, message }) => {
            let error: CliError = CliError::new(Code::Usage, message);
            if mode == Mode::Human {
                eprintln!("{}\nRun onetake-cli --help for usage.", error.message);
                return ExitCode::from(2);
            }
            return fail(mode, &error);
        }
    };
    match &invocation.command {
        Command::Help => {
            print!("{HELP}");
            return ExitCode::SUCCESS;
        }
        Command::Version => {
            println!("{TOOL} {VERSION}");
            return ExitCode::SUCCESS;
        }
        Command::Capabilities => return capabilities(),
        _ => {}
    }
    let path: PathBuf = match &invocation.command {
        Command::Play(_)
        | Command::Transcribe(_)
        | Command::Warm
        | Command::Models
        | Command::ModelsDownload => PathBuf::new(),
        _ => match config_path(&invocation) {
            Ok(path) => path,
            Err(error) => return fail(invocation.mode, &error),
        },
    };
    match invocation.command {
        Command::ConfigGet => settings::run_get(&path, invocation.mode),
        Command::ConfigSet(pairs) => settings::run_set(&path, &pairs, invocation.mode),
        Command::ConfigReset => settings::run_reset(&path, invocation.mode),
        Command::Inputs => inputs::run(&path, invocation.mode),
        Command::Recover => recover::run(&path, invocation.mode),
        Command::Record(overrides) => record::run(&path, &overrides, invocation.mode, started),
        Command::Play(file) => play::run(&file, invocation.mode, started),
        Command::Transcribe(file) => transcribe::run(&file, invocation.mode, started),
        Command::Warm => transcribe::warm(invocation.mode),
        Command::Models => models::run_list(invocation.mode),
        Command::ModelsDownload => models::run_download(invocation.mode, started),
        Command::Help | Command::Version | Command::Capabilities => ExitCode::SUCCESS,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrubber_removes_every_form_of_a_caller_path() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let folder: PathBuf = temp.path().join("Takes");
        std::fs::create_dir(&folder).unwrap();
        let mut scrubber: Scrubber = Scrubber::default();
        scrubber.add(&folder);
        let message: String = format!(
            "Incomplete take preserved at {}",
            folder.join("Takes-1-1.partial.wav").display()
        );
        let clean: String = scrubber.clean(&message);
        assert!(!clean.contains(&folder.display().to_string()), "{clean}");
        assert!(clean.contains("<path>"));
        assert!(clean.ends_with("Takes-1-1.partial.wav"));
    }

    #[test]
    fn default_settings_live_in_a_onetake_folder() -> () {
        let path: PathBuf = default_config_path().unwrap();
        assert_eq!(path.file_name().unwrap(), "config.yaml");
        assert_eq!(path.parent().unwrap().file_name().unwrap(), "OneTake");
    }
}
