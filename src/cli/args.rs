//! Argument parsing for `onetake-cli`. Paths stay `OsString`, so any name Windows accepts
//! passes through unchanged.

use std::ffi::{OsStr, OsString};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Human,
    Json,
    Events,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Overrides {
    pub seconds: Option<String>,
    pub untimed: bool,
    pub count_in: Option<u32>,
    pub output_dir: Option<PathBuf>,
    pub session: Option<String>,
    /// Start loaded and wait for `go` on stdin before the take begins (`--standby`).
    pub standby: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Command {
    Help,
    Version,
    Capabilities,
    ConfigGet,
    ConfigSet(Vec<(String, String)>),
    ConfigReset,
    Inputs,
    Recover,
    Record(Overrides),
    Play(PathBuf),
    Transcribe(PathBuf),
    /// Loads the transcription models once so the GPU driver caches their shaders.
    Warm,
    /// Lists the speech models and their state.
    Models,
    /// Downloads the speech models that are missing or damaged.
    ModelsDownload,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Invocation {
    pub command: Command,
    pub mode: Mode,
    pub config: Option<PathBuf>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UsageError {
    pub mode: Mode,
    pub message: String,
}

/// The output mode the caller asked for, even when the rest of the line is unusable.
pub fn requested_mode(args: &[OsString]) -> Mode {
    let mut mode: Mode = Mode::Human;
    for arg in args {
        if arg == "--" {
            break;
        }
        if arg == "--json" {
            mode = Mode::Json;
        } else if arg == "--events" || arg.to_string_lossy().starts_with("--events=") {
            mode = Mode::Events;
        }
    }
    mode
}

#[derive(Default)]
struct Raw {
    positional: Vec<String>,
    files: Vec<PathBuf>,
    capabilities: bool,
    help: bool,
    version: bool,
    json: bool,
    events: Option<String>,
    config: Option<PathBuf>,
    overrides: Overrides,
    record_flags: Vec<&'static str>,
}

pub fn parse(args: &[OsString]) -> Result<Invocation, UsageError> {
    let mode: Mode = requested_mode(args);
    let usage = |message: String| -> UsageError { UsageError { mode, message } };
    let raw: Raw = scan(args).map_err(usage)?;
    if raw.capabilities {
        return Ok(Invocation {
            command: Command::Capabilities,
            mode: Mode::Json,
            config: None,
        });
    }
    if raw.help || raw.positional.first().map(String::as_str) == Some("help") {
        return Ok(Invocation {
            command: Command::Help,
            mode: Mode::Human,
            config: None,
        });
    }
    if raw.version {
        return Ok(Invocation {
            command: Command::Version,
            mode: Mode::Human,
            config: None,
        });
    }
    build(raw, mode).map_err(usage)
}

fn scan(args: &[OsString]) -> Result<Raw, String> {
    let mut raw: Raw = Raw::default();
    let mut index: usize = 0;
    while index < args.len() {
        let arg: &OsString = &args[index];
        index += 1;
        if arg == "--" {
            raw.files.extend(
                args[index..]
                    .iter()
                    .map(|a: &OsString| -> PathBuf { PathBuf::from(a) }),
            );
            break;
        }
        let text: std::borrow::Cow<'_, str> = arg.to_string_lossy();
        if !text.starts_with('-') || text == "-" {
            raw.positional.push(
                arg.to_str()
                    .ok_or_else(|| -> String { format!("Argument {index} is not valid Unicode") })?
                    .to_owned(),
            );
            continue;
        }
        let (name, inline): (&str, Option<OsString>) = match text.split_once('=') {
            Some((name, _)) if name.starts_with("--") => {
                // Keep the value's original encoding: split the OsString after "name=".
                let value: OsString = split_value(arg, name.len() + 1);
                (name, Some(value))
            }
            _ => (text.as_ref(), None),
        };
        let mut value = |flag: &str| -> Result<OsString, String> {
            if let Some(value) = inline.clone() {
                return Ok(value);
            }
            let value: OsString = args
                .get(index)
                .cloned()
                .ok_or_else(|| -> String { format!("{flag} needs a value") })?;
            index += 1;
            Ok(value)
        };
        match name {
            "--capabilities" => raw.capabilities = true,
            "--help" | "-h" => raw.help = true,
            "--version" | "-V" => raw.version = true,
            "--json" => raw.json = true,
            // Accepted for older adapters; stdin is always the control channel.
            "--stdin-control" => {}
            "--events" => raw.events = Some(unicode(value("--events")?, "--events")?),
            "--config" => raw.config = Some(PathBuf::from(value("--config")?)),
            "--seconds" => {
                raw.overrides.seconds = Some(unicode(value("--seconds")?, "--seconds")?);
                raw.record_flags.push("--seconds");
            }
            "--untimed" => {
                raw.overrides.untimed = true;
                raw.record_flags.push("--untimed");
            }
            "--count-in" => {
                let text: String = unicode(value("--count-in")?, "--count-in")?;
                raw.overrides.count_in = Some(text.trim().parse::<u32>().map_err(
                    |_: std::num::ParseIntError| -> String {
                        format!("--count-in takes whole seconds, not {text:?}")
                    },
                )?);
                raw.record_flags.push("--count-in");
            }
            "--output-dir" => {
                raw.overrides.output_dir = Some(PathBuf::from(value("--output-dir")?));
                raw.record_flags.push("--output-dir");
            }
            "--standby" => {
                raw.overrides.standby = true;
                raw.record_flags.push("--standby");
            }
            "--session" => {
                raw.overrides.session = Some(unicode(value("--session")?, "--session")?);
                raw.record_flags.push("--session");
            }
            other => return Err(format!("Unknown option {other}")),
        }
    }
    Ok(raw)
}

/// The value after `--name=`, keeping its exact encoding. `skip` counts the ASCII flag name
/// and its '=' sign, which is one code unit each on every platform.
fn split_value(arg: &OsStr, skip: usize) -> OsString {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        let wide: Vec<u16> = arg.encode_wide().skip(skip).collect();
        OsString::from_wide(&wide)
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::{OsStrExt, OsStringExt};
        OsString::from_vec(arg.as_bytes()[skip..].to_vec())
    }
    #[cfg(not(any(windows, unix)))]
    {
        OsString::from(arg.to_string_lossy()[skip..].to_owned())
    }
}

fn unicode(value: OsString, flag: &str) -> Result<String, String> {
    value
        .into_string()
        .map_err(|_: OsString| -> String { format!("{flag} needs a Unicode value") })
}

fn build(raw: Raw, mode: Mode) -> Result<Invocation, String> {
    if raw.json && raw.events.is_some() {
        return Err("Use either --json or --events, not both".into());
    }
    if let Some(events) = &raw.events
        && events.trim() != "1"
    {
        return Err(format!(
            "Unsupported event schema major {events}; this tool speaks 1"
        ));
    }
    let words: Vec<&str> = raw.positional.iter().map(String::as_str).collect();
    let command: Command = match words.as_slice() {
        [] => return Err("Name a command; run onetake-cli --help".into()),
        ["config"] => return Err("config needs get, set or reset".into()),
        ["config", "get"] => Command::ConfigGet,
        ["config", "reset"] => Command::ConfigReset,
        ["config", "set", pairs @ ..] => Command::ConfigSet(
            pairs
                .iter()
                .map(|pair: &&str| -> Result<(String, String), String> {
                    let (key, value): (&str, &str) = pair
                        .split_once('=')
                        .ok_or_else(|| -> String { format!("Expected KEY=VALUE, got {pair:?}") })?;
                    if key.trim().is_empty() {
                        return Err(format!("Expected KEY=VALUE, got {pair:?}"));
                    }
                    Ok((key.trim().to_owned(), value.to_owned()))
                })
                .collect::<Result<Vec<_>, String>>()?,
        ),
        ["config", other, ..] => return Err(format!("Unknown config command {other}")),
        ["inputs"] => Command::Inputs,
        ["recover"] => Command::Recover,
        ["record"] => Command::Record(raw.overrides.clone()),
        ["play"] => match raw.files.as_slice() {
            [file] => Command::Play(file.clone()),
            [] => return Err("play needs a file after --".into()),
            _ => return Err("play takes one file".into()),
        },
        ["warm"] => Command::Warm,
        ["models"] => Command::Models,
        ["models", "download"] => Command::ModelsDownload,
        ["models", other, ..] => return Err(format!("Unknown models command {other}")),
        ["transcribe"] => match raw.files.as_slice() {
            [file] => Command::Transcribe(file.clone()),
            [] => return Err("transcribe needs a file after --".into()),
            _ => return Err("transcribe takes one file".into()),
        },
        [other, ..] => return Err(format!("Unknown command {other}")),
    };
    if !matches!(command, Command::Play(_) | Command::Transcribe(_)) && !raw.files.is_empty() {
        return Err("Only play and transcribe take a file after --".into());
    }
    if !matches!(command, Command::Record(_))
        && let Some(flag) = raw.record_flags.first()
    {
        return Err(format!("{flag} applies only to record"));
    }
    if raw.overrides.untimed && raw.overrides.seconds.is_some() {
        return Err("Use either --seconds or --untimed".into());
    }
    let streaming: bool = matches!(
        command,
        Command::Record(_) | Command::Play(_) | Command::Transcribe(_) | Command::ModelsDownload
    );
    if raw.overrides.standby && raw.events.is_none() {
        return Err("--standby needs --events 1: the take starts on a go line".into());
    }
    if streaming && raw.json {
        return Err(
            "record, play, transcribe and models download stream events; use --events 1".into(),
        );
    }
    if !streaming && raw.events.is_some() {
        return Err(
            "--events is for record, play, transcribe and models download; use --json".into(),
        );
    }
    Ok(Invocation {
        command,
        mode,
        config: raw.config,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(items: &[&str]) -> Vec<OsString> {
        items.iter().map(OsString::from).collect()
    }

    fn ok(items: &[&str]) -> Invocation {
        parse(&args(items)).unwrap()
    }

    fn usage(items: &[&str]) -> UsageError {
        parse(&args(items)).unwrap_err()
    }

    #[test]
    fn contract_calls_parse_to_their_commands() -> () {
        assert_eq!(ok(&["--capabilities"]).command, Command::Capabilities);
        let get: Invocation = ok(&["config", "get", "--json", "--config", "C:\\d\\config.yaml"]);
        assert_eq!(get.command, Command::ConfigGet);
        assert_eq!(get.mode, Mode::Json);
        assert_eq!(get.config, Some(PathBuf::from("C:\\d\\config.yaml")));
        assert_eq!(
            ok(&[
                "config",
                "set",
                "--json",
                "timer_seconds=5.25",
                "session_name_override="
            ])
            .command,
            Command::ConfigSet(vec![
                ("timer_seconds".into(), "5.25".into()),
                ("session_name_override".into(), String::new()),
            ])
        );
        assert_eq!(
            ok(&["config", "set", "--json", "--config=C:\\x.yaml"]).command,
            Command::ConfigSet(Vec::new())
        );
        assert_eq!(
            ok(&["config", "reset", "--json"]).command,
            Command::ConfigReset
        );
        assert_eq!(ok(&["inputs", "--json"]).command, Command::Inputs);
        assert_eq!(ok(&["recover", "--json"]).command, Command::Recover);
        let play: Invocation = ok(&["play", "--events", "1", "--", "C:\\T\\take.wav"]);
        assert_eq!(
            play.command,
            Command::Play(PathBuf::from("C:\\T\\take.wav"))
        );
        assert_eq!(play.mode, Mode::Events);
        assert_eq!(ok(&["--help"]).command, Command::Help);
        assert_eq!(ok(&["help"]).command, Command::Help);
        assert_eq!(ok(&["--version"]).command, Command::Version);
        assert_eq!(ok(&["models", "--json"]).command, Command::Models);
        assert_eq!(ok(&["models"]).mode, Mode::Human);
        let download: Invocation = ok(&["models", "download", "--events", "1"]);
        assert_eq!(download.command, Command::ModelsDownload);
        assert_eq!(download.mode, Mode::Events);
    }

    #[test]
    fn record_overrides_are_collected_and_stdin_control_is_ignored() -> () {
        let record: Invocation = ok(&[
            "record",
            "--events",
            "1",
            "--stdin-control",
            "--config",
            "C:\\cfg.yaml",
            "--seconds",
            "1.5",
            "--count-in=3",
            "--output-dir",
            "D:\\Takes",
            "--session",
            "Narration",
        ]);
        assert_eq!(record.mode, Mode::Events);
        assert_eq!(
            record.command,
            Command::Record(Overrides {
                seconds: Some("1.5".into()),
                untimed: false,
                count_in: Some(3),
                output_dir: Some(PathBuf::from("D:\\Takes")),
                session: Some("Narration".into()),
                standby: false,
            })
        );
        assert_eq!(
            ok(&["record", "--untimed"]).command,
            Command::Record(Overrides {
                untimed: true,
                ..Overrides::default()
            })
        );
        assert_eq!(ok(&["record"]).mode, Mode::Human);
        assert_eq!(
            ok(&["record", "--events", "1", "--standby"]).command,
            Command::Record(Overrides {
                standby: true,
                ..Overrides::default()
            })
        );
    }

    #[test]
    fn unicode_paths_and_names_pass_through() -> () {
        let record: Invocation = ok(&[
            "record",
            "--output-dir",
            "D:\\テイク\\🎙️ takes",
            "--session",
            "Ünïcødé 名前",
        ]);
        let Command::Record(overrides): Command = record.command else {
            panic!("expected record");
        };
        assert_eq!(
            overrides.output_dir,
            Some(PathBuf::from("D:\\テイク\\🎙️ takes"))
        );
        assert_eq!(overrides.session.as_deref(), Some("Ünïcødé 名前"));
        assert_eq!(
            ok(&["config", "set", "output_directory=C:\\Música\\Tomas=1"]).command,
            Command::ConfigSet(vec![(
                "output_directory".into(),
                "C:\\Música\\Tomas=1".into()
            )])
        );
        assert_eq!(
            ok(&["--config=C:\\Usuários\\ç.yaml", "config", "get"]).config,
            Some(PathBuf::from("C:\\Usuários\\ç.yaml"))
        );
    }

    #[test]
    fn usage_errors_keep_the_requested_mode() -> () {
        assert_eq!(usage(&[]).mode, Mode::Human);
        assert_eq!(
            usage(&["config", "get", "--json", "--bogus"]).mode,
            Mode::Json
        );
        assert_eq!(usage(&["record", "--events", "2"]).mode, Mode::Events);
        for bad in [
            &["record", "--seconds"][..],
            &["record", "--seconds", "1", "--untimed"],
            &["record", "--count-in", "three"],
            &["config", "set", "novalue"],
            &["config", "set", "=x"],
            &["config", "frobnicate"],
            &["config"],
            &["inputs", "--seconds", "2"],
            &["play", "--events", "1"],
            &["play", "--", "a.wav", "b.wav"],
            &["inputs", "--", "a.wav"],
            &["record", "--json"],
            &["inputs", "--events", "1"],
            &["inputs", "--json", "--events", "1"],
            &["dance"],
            &["record", "--standby"],
            &["play", "--standby", "--events", "1", "--", "a.wav"],
            &["models", "download", "--json"],
            &["models", "--events", "1"],
            &["models", "fetch"],
        ] {
            assert!(parse(&args(bad)).is_err(), "{bad:?}");
        }
    }
}
