//! `config get|set|reset`: the settings document over the schema v1 YAML file.

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use serde::Serialize;

use super::args::Mode;
use super::codes::{Code, classify};
use super::{CliError, Scrubber, fail, print_json};
use crate::audio::InputDetails;
use crate::config::{ChannelMode, Config, PinnedInput, validate_session_name};
use crate::platform::validate_directory;
use crate::storage::{next_take_name, rename_without_replace};
use crate::timing::validate_duration;

/// The settings file as found on disk.
#[derive(Clone, Debug)]
pub enum Loaded {
    Ok(Config),
    Missing,
    Broken(String),
}

pub fn load(path: &Path) -> Loaded {
    match path.try_exists() {
        Ok(false) => return Loaded::Missing,
        Ok(true) => {}
        Err(error) => return Loaded::Broken(format!("Cannot inspect the settings file: {error}")),
    }
    let source: String = match std::fs::read_to_string(path) {
        Ok(source) => source,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Loaded::Missing,
        Err(error) => return Loaded::Broken(format!("Cannot read the settings file: {error}")),
    };
    let config: Config = match serde_yaml_ng::from_str(&source) {
        Ok(config) => config,
        Err(error) => return Loaded::Broken(format!("Invalid YAML: {error}")),
    };
    match config.validate() {
        Ok(()) => Loaded::Ok(config),
        Err(error) => Loaded::Broken(format!("Invalid settings: {error:#}")),
    }
}

/// Loads the settings a command works from: the file, or defaults on first run.
pub fn current(path: &Path) -> Result<Config, CliError> {
    match load(path) {
        Loaded::Ok(config) => Ok(config),
        Loaded::Missing => Ok(Config::default()),
        Loaded::Broken(message) => Err(CliError::new(Code::ConfigBroken, message)),
    }
}

#[derive(Debug, Serialize)]
pub struct SettingsDocument {
    schema: &'static str,
    schema_version: &'static str,
    pub state: &'static str,
    problem: Option<ProblemBody>,
    pub config: Option<ConfigView>,
    pub derived: Option<Derived>,
}

#[derive(Debug, Serialize)]
struct ProblemBody {
    code: Code,
    message: String,
}

#[derive(Debug, Serialize)]
pub struct ConfigView {
    pub output_directory: Option<String>,
    pub session_name_override: Option<String>,
    pub pinned_input: Option<PinnedInput>,
    pub mono_channel: u16,
    pub channel_mode: ChannelMode,
    pub timer_enabled: bool,
    pub timer_seconds: String,
    pub count_in_seconds: u32,
}

#[derive(Debug, Serialize)]
pub struct Derived {
    pub destination_name: Option<String>,
    pub destination_problem: Option<Code>,
    pub session_name: Option<String>,
    pub session_problem: Option<Code>,
    pub next_take_name: Option<String>,
}

fn view(config: &Config) -> ConfigView {
    ConfigView {
        output_directory: config
            .output_directory
            .as_ref()
            .map(|p: &PathBuf| -> String { p.to_string_lossy().into_owned() }),
        session_name_override: config.session_name_override.clone(),
        pinned_input: config.pinned_input.clone(),
        mono_channel: config.mono_channel,
        channel_mode: config.channel_mode,
        timer_enabled: config.timer_enabled,
        timer_seconds: config.timer_seconds.clone(),
        count_in_seconds: config.count_in_seconds,
    }
}

pub fn derive(config: &Config) -> Derived {
    let mut derived: Derived = Derived {
        destination_name: None,
        destination_problem: None,
        session_name: None,
        session_problem: None,
        next_take_name: None,
    };
    let destination: Option<PathBuf> = match &config.output_directory {
        None => {
            derived.destination_problem = Some(Code::DestinationUnset);
            None
        }
        Some(directory) => {
            derived.destination_name = directory
                .file_name()
                .map(|n: &std::ffi::OsStr| -> String { n.to_string_lossy().into_owned() });
            match validate_directory(directory) {
                Ok(canonical) => Some(canonical),
                Err(error) => {
                    derived.destination_problem =
                        Some(classify(&error, Code::DestinationUnwritable));
                    None
                }
            }
        }
    };
    match config.session_name() {
        Ok(name) => derived.session_name = Some(name),
        Err(error) => {
            let code: Code = classify(&error, Code::SessionInvalid);
            // Without a folder the automatic name is simply not known yet.
            if code != Code::DestinationUnset {
                derived.session_problem = Some(code);
            }
        }
    }
    if let (Some(directory), Some(session)) = (&destination, &derived.session_name) {
        derived.next_take_name = next_take_name(directory, session).ok();
    }
    derived
}

pub fn document(loaded: &Loaded) -> SettingsDocument {
    let (state, problem, config): (&'static str, Option<ProblemBody>, Option<&Config>) =
        match loaded {
            Loaded::Ok(config) => ("ok", None, Some(config)),
            Loaded::Missing => ("missing", None, None),
            Loaded::Broken(message) => (
                "broken",
                Some(ProblemBody {
                    code: Code::ConfigBroken,
                    message: message.clone(),
                }),
                None,
            ),
        };
    let defaults: Config = Config::default();
    let shown: Option<&Config> = match loaded {
        Loaded::Missing => Some(&defaults),
        Loaded::Ok(_) | Loaded::Broken(_) => config,
    };
    SettingsDocument {
        schema: "onetake-config",
        schema_version: "1.0",
        state,
        problem,
        config: shown.map(view),
        derived: shown.map(derive),
    }
}

/// Applies `KEY=VALUE` pairs to a copy; the original is untouched unless every pair is valid.
pub fn apply(
    config: &Config,
    pairs: &[(String, String)],
    inputs: &dyn Fn() -> anyhow::Result<Vec<InputDetails>>,
) -> Result<Config, CliError> {
    let mut next: Config = config.clone();
    for (key, value) in pairs {
        apply_one(&mut next, key, value, inputs)?;
    }
    next.validate()
        .map_err(|error: anyhow::Error| -> CliError {
            CliError::new(classify(&error, Code::Internal), format!("{error:#}"))
        })?;
    Ok(next)
}

fn apply_one(
    config: &mut Config,
    key: &str,
    value: &str,
    inputs: &dyn Fn() -> anyhow::Result<Vec<InputDetails>>,
) -> Result<(), CliError> {
    match key {
        "output_directory" => {
            if value.trim().is_empty() {
                return Err(CliError::new(
                    Code::DestinationUnset,
                    "output_directory needs a folder",
                ));
            }
            let requested: PathBuf = super::absolute(Path::new(value));
            let mut scrubber: Scrubber = Scrubber::default();
            scrubber.add(&requested);
            let directory: PathBuf =
                validate_directory(&requested).map_err(|error: anyhow::Error| -> CliError {
                    CliError::new(
                        classify(&error, Code::DestinationUnwritable),
                        scrubber.describe(&error),
                    )
                })?;
            config.output_directory = Some(directory);
        }
        "session_name_override" => {
            config.session_name_override = if value.is_empty() {
                None
            } else {
                validate_session_name(value).map_err(|error: anyhow::Error| -> CliError {
                    CliError::new(Code::SessionInvalid, format!("{error:#}"))
                })?;
                Some(value.to_owned())
            };
        }
        "pinned_input" => {
            config.pinned_input = if value == "default" {
                None
            } else {
                let listed: Vec<InputDetails> =
                    inputs().map_err(|error: anyhow::Error| -> CliError {
                        CliError::new(
                            classify(&error, Code::InputOpenFailed),
                            format!("{error:#}"),
                        )
                    })?;
                let found: &InputDetails = listed
                    .iter()
                    .find(|input: &&InputDetails| -> bool { input.device_id == value })
                    .ok_or_else(|| -> CliError {
                        CliError::new(
                            Code::InputPinnedMissing,
                            "No connected input has that key; list them with inputs",
                        )
                    })?;
                Some(PinnedInput {
                    host: found.host.clone(),
                    name: found.name.clone(),
                    device_id: Some(found.device_id.clone()),
                })
            };
        }
        "mono_channel" => {
            config.mono_channel = value
                .trim()
                .parse::<u16>()
                .ok()
                .filter(|channel: &u16| -> bool { *channel >= 1 })
                .ok_or_else(|| -> CliError {
                    CliError::new(Code::InputChannelInvalid, "mono_channel is 1 to 65535")
                })?;
        }
        "channel_mode" => {
            config.channel_mode = match value.trim() {
                "mono" => ChannelMode::Mono,
                "stereo" => ChannelMode::Stereo,
                _ => {
                    return Err(CliError::new(
                        Code::InputChannelInvalid,
                        "channel_mode is mono or stereo",
                    ));
                }
            };
        }
        "timer_enabled" => {
            config.timer_enabled = match value.trim() {
                "true" => true,
                "false" => false,
                _ => {
                    return Err(CliError::new(
                        Code::TimerInvalid,
                        "timer_enabled is true or false",
                    ));
                }
            };
        }
        "timer_seconds" => {
            let seconds: &str = value.trim();
            validate_duration(seconds).map_err(|error: anyhow::Error| -> CliError {
                CliError::new(Code::TimerInvalid, format!("{error:#}"))
            })?;
            config.timer_seconds = seconds.to_owned();
        }
        "count_in_seconds" => {
            config.count_in_seconds = value
                .trim()
                .parse::<u32>()
                .ok()
                .filter(|seconds: &u32| -> bool { *seconds <= 30 })
                .ok_or_else(|| -> CliError {
                    CliError::new(Code::TimerInvalid, "count_in_seconds is 0 to 30")
                })?;
        }
        other => {
            return Err(CliError::new(
                Code::Usage,
                format!("Unknown settings key {other}"),
            ));
        }
    }
    Ok(())
}

/// Saves settings, creating the settings folder when needed.
pub fn write(path: &Path, config: &Config) -> Result<(), CliError> {
    let unwritable = |error: String| -> CliError { CliError::new(Code::ConfigUnwritable, error) };
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).map_err(|error: std::io::Error| -> CliError {
            unwritable(format!("Cannot create the settings folder: {error}"))
        })?;
    }
    let mut scrubber: Scrubber = Scrubber::default();
    scrubber.add(path);
    config
        .save(path)
        .map_err(|error: anyhow::Error| -> CliError { unwritable(scrubber.describe(&error)) })
}

pub fn set(path: &Path, pairs: &[(String, String)]) -> Result<SettingsDocument, CliError> {
    let config: Config = current(path)?;
    let next: Config = apply(&config, pairs, &crate::audio::list_input_details)?;
    write(path, &next)?;
    Ok(document(&Loaded::Ok(next)))
}

/// Moves a broken file aside and writes defaults; other states are left as they are.
pub fn reset(path: &Path) -> Result<SettingsDocument, CliError> {
    if let Loaded::Broken(_) = load(path) {
        let name: String = path
            .file_name()
            .map(|n: &std::ffi::OsStr| -> String { n.to_string_lossy().into_owned() })
            .unwrap_or_else(|| -> String { "config.yaml".into() });
        let minute: String = chrono::Local::now().format("%m%d%y%H%M").to_string();
        let mut moved: bool = false;
        let mut last: Option<std::io::Error> = None;
        for attempt in 1_u32..=100 {
            let suffix: String = if attempt == 1 {
                format!("{name}.broken-{minute}")
            } else {
                format!("{name}.broken-{minute}-{attempt}")
            };
            let target: PathBuf = path.with_file_name(suffix);
            match target.try_exists() {
                Ok(true) => continue,
                Ok(false) => {}
                Err(error) => {
                    last = Some(error);
                    break;
                }
            }
            match rename_without_replace(path, &target) {
                Ok(()) => {
                    moved = true;
                    break;
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => {
                    last = Some(error);
                    break;
                }
            }
        }
        if !moved {
            return Err(CliError::new(
                Code::ConfigUnwritable,
                match last {
                    Some(error) => format!("Cannot move the broken settings aside: {error}"),
                    None => "Cannot find a free name for the broken settings".to_owned(),
                },
            ));
        }
        write(path, &Config::default())?;
    }
    Ok(document(&load(path)))
}

fn print_human(path: &Path, document: &SettingsDocument) -> () {
    println!("Settings file: {} ({})", path.display(), document.state);
    if let Some(problem) = &document.problem {
        println!("The settings file is broken: {}", problem.message);
        println!("Fix it in a text editor, or run onetake-cli config reset.");
        return;
    }
    let (Some(config), Some(derived)): (Option<&ConfigView>, Option<&Derived>) =
        (document.config.as_ref(), document.derived.as_ref())
    else {
        return;
    };
    println!(
        "Output folder: {}",
        config.output_directory.as_deref().unwrap_or("not chosen")
    );
    if let Some(problem) = derived.destination_problem {
        println!("  Problem: {}", problem.as_str());
    }
    println!(
        "Session name: {}{}",
        derived.session_name.as_deref().unwrap_or("not known yet"),
        if config.session_name_override.is_some() {
            ""
        } else {
            " (from the folder)"
        }
    );
    if let Some(problem) = derived.session_problem {
        println!("  Problem: {}", problem.as_str());
    }
    match &config.pinned_input {
        Some(pin) => println!("Input: {} (pinned)", pin.name),
        None => println!("Input: the system default"),
    }
    match config.channel_mode {
        ChannelMode::Mono => println!("Channel: mono, input channel {}", config.mono_channel),
        ChannelMode::Stereo => println!("Channel: stereo"),
    }
    if config.timer_enabled {
        println!("Timer: {} s", config.timer_seconds);
    } else {
        println!("Timer: off ({} s when on)", config.timer_seconds);
    }
    println!("Count-in: {} s", config.count_in_seconds);
    if let Some(name) = &derived.next_take_name {
        println!("Next take: {name}");
    }
}

fn answer(path: &Path, mode: Mode, result: Result<SettingsDocument, CliError>) -> ExitCode {
    match result {
        Ok(document) => {
            match mode {
                Mode::Human => print_human(path, &document),
                Mode::Json | Mode::Events => print_json(&document),
            }
            ExitCode::SUCCESS
        }
        Err(error) => fail(mode, &error),
    }
}

pub fn run_get(path: &Path, mode: Mode) -> ExitCode {
    answer(path, mode, Ok(document(&load(path))))
}

pub fn run_set(path: &Path, pairs: &[(String, String)], mode: Mode) -> ExitCode {
    let result: Result<SettingsDocument, CliError> = set(path, pairs);
    if mode == Mode::Human && result.is_ok() {
        println!("Saved the settings.");
    }
    answer(path, mode, result)
}

pub fn run_reset(path: &Path, mode: Mode) -> ExitCode {
    let broken: bool = matches!(load(path), Loaded::Broken(_));
    let result: Result<SettingsDocument, CliError> = reset(path);
    if mode == Mode::Human && result.is_ok() {
        if broken {
            println!("Moved the broken settings aside and wrote defaults.");
        } else {
            println!("The settings file is not broken; nothing was changed.");
        }
    }
    answer(path, mode, result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_inputs() -> anyhow::Result<Vec<InputDetails>> {
        Ok(vec![InputDetails {
            host: "WASAPI".into(),
            name: "Desk mic".into(),
            device_id: "wasapi:{desk}".into(),
            is_default: true,
            channels: Some(2),
            sample_rate: Some(48_000),
        }])
    }

    fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
        items
            .iter()
            .map(|(k, v): &(&str, &str)| -> (String, String) { ((*k).into(), (*v).into()) })
            .collect()
    }

    #[test]
    fn several_keys_apply_together() -> () {
        let folder: tempfile::TempDir = tempfile::tempdir().unwrap();
        let applied: Config = apply(
            &Config::default(),
            &pairs(&[
                ("output_directory", folder.path().to_str().unwrap()),
                ("session_name_override", "Narration"),
                ("pinned_input", "wasapi:{desk}"),
                ("mono_channel", "2"),
                ("channel_mode", "stereo"),
                ("timer_enabled", "true"),
                ("timer_seconds", "3600"),
                ("count_in_seconds", "30"),
            ]),
            &no_inputs,
        )
        .unwrap();
        assert_eq!(
            applied.output_directory,
            Some(dunce::canonicalize(folder.path()).unwrap())
        );
        assert_eq!(applied.session_name_override.as_deref(), Some("Narration"));
        assert_eq!(
            applied.pinned_input,
            Some(PinnedInput {
                host: "WASAPI".into(),
                name: "Desk mic".into(),
                device_id: Some("wasapi:{desk}".into()),
            })
        );
        assert_eq!(applied.mono_channel, 2);
        assert_eq!(applied.channel_mode, ChannelMode::Stereo);
        assert!(applied.timer_enabled);
        assert_eq!(applied.timer_seconds, "3600");
        assert_eq!(applied.count_in_seconds, 30);
        let back: Config = apply(
            &applied,
            &pairs(&[("pinned_input", "default"), ("session_name_override", "")]),
            &no_inputs,
        )
        .unwrap();
        assert!(back.pinned_input.is_none() && back.session_name_override.is_none());
    }

    #[test]
    fn refused_values_name_their_code() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let missing: String = temp.path().join("gone").display().to_string();
        let cases: [(&str, &str, Code); 13] = [
            (
                "output_directory",
                missing.as_str(),
                Code::DestinationMissing,
            ),
            ("output_directory", "", Code::DestinationUnset),
            ("session_name_override", "bad/name", Code::SessionInvalid),
            ("session_name_override", "NUL", Code::SessionInvalid),
            ("pinned_input", "wasapi:{nope}", Code::InputPinnedMissing),
            ("mono_channel", "0", Code::InputChannelInvalid),
            ("mono_channel", "65536", Code::InputChannelInvalid),
            ("channel_mode", "surround", Code::InputChannelInvalid),
            ("timer_enabled", "yes", Code::TimerInvalid),
            ("timer_seconds", "3600.5", Code::TimerInvalid),
            ("timer_seconds", "0", Code::TimerInvalid),
            ("count_in_seconds", "31", Code::TimerInvalid),
            ("volume", "11", Code::Usage),
        ];
        for (key, value, code) in cases {
            let error: CliError =
                apply(&Config::default(), &pairs(&[(key, value)]), &no_inputs).unwrap_err();
            assert_eq!(error.code, code, "{key}={value}");
            assert!(!error.message.contains(&missing), "{}", error.message);
        }
    }

    #[test]
    fn a_refused_value_writes_nothing_and_keeps_earlier_pairs_unapplied() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let path: PathBuf = temp.path().join("config.yaml");
        let original: Config = Config {
            output_directory: Some(dunce::canonicalize(temp.path()).unwrap()),
            ..Config::default()
        };
        original.save(&path).unwrap();
        let before: Vec<u8> = std::fs::read(&path).unwrap();
        let error: CliError = set(
            &path,
            &pairs(&[("count_in_seconds", "5"), ("timer_seconds", "never")]),
        )
        .unwrap_err();
        assert_eq!(error.code, Code::TimerInvalid);
        assert_eq!(std::fs::read(&path).unwrap(), before);
        let missing: PathBuf = temp.path().join("fresh").join("config.yaml");
        assert_eq!(
            set(&missing, &pairs(&[("mono_channel", "x")]))
                .unwrap_err()
                .code,
            Code::InputChannelInvalid
        );
        assert!(!missing.exists() && !missing.parent().unwrap().exists());
    }

    #[test]
    fn set_without_keys_writes_first_run_defaults_and_refuses_a_broken_file() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let path: PathBuf = temp.path().join("OneTake").join("config.yaml");
        let written: SettingsDocument = set(&path, &[]).unwrap();
        assert_eq!(written.state, "ok");
        assert!(matches!(load(&path), Loaded::Ok(_)));
        std::fs::write(&path, "schema_version: [").unwrap();
        assert_eq!(set(&path, &[]).unwrap_err().code, Code::ConfigBroken);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "schema_version: [");
    }

    #[test]
    fn documents_report_missing_broken_and_derived_state() -> () {
        let missing: SettingsDocument = document(&Loaded::Missing);
        assert_eq!(missing.state, "missing");
        assert!(missing.config.as_ref().unwrap().output_directory.is_none());
        let derived: &Derived = missing.derived.as_ref().unwrap();
        assert_eq!(derived.destination_problem, Some(Code::DestinationUnset));
        assert_eq!(derived.session_problem, None);
        let broken: SettingsDocument = document(&Loaded::Broken("Invalid YAML".into()));
        assert!(broken.config.is_none() && broken.derived.is_none());
        let json: serde_json::Value = serde_json::to_value(&broken).unwrap();
        assert_eq!(json["problem"]["code"], "CONFIG_BROKEN");
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let folder: PathBuf = temp.path().join("Takes");
        std::fs::create_dir(&folder).unwrap();
        let ok: SettingsDocument = document(&Loaded::Ok(Config {
            output_directory: Some(folder),
            ..Config::default()
        }));
        let derived: &Derived = ok.derived.as_ref().unwrap();
        assert_eq!(derived.destination_name.as_deref(), Some("Takes"));
        assert_eq!(derived.session_name.as_deref(), Some("Takes"));
        let next: &str = derived.next_take_name.as_deref().unwrap();
        assert!(
            next.starts_with("Takes-") && next.ends_with("-1.wav"),
            "{next}"
        );
        let json: serde_json::Value = serde_json::to_value(&ok).unwrap();
        assert_eq!(json["schema"], "onetake-config");
        assert_eq!(json["config"]["timer_seconds"], "5.25");
        assert_eq!(json["config"]["channel_mode"], "mono");
    }

    #[test]
    fn reset_moves_only_a_broken_file_aside() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let path: PathBuf = temp.path().join("config.yaml");
        std::fs::write(&path, "not: [yaml").unwrap();
        let first: SettingsDocument = reset(&path).unwrap();
        assert_eq!(first.state, "ok");
        std::fs::write(&path, "still: [broken").unwrap();
        reset(&path).unwrap();
        let mut aside: Vec<String> = std::fs::read_dir(temp.path())
            .unwrap()
            .map(|e: std::io::Result<std::fs::DirEntry>| -> String {
                e.unwrap().file_name().to_string_lossy().into_owned()
            })
            .filter(|n: &String| -> bool { n.starts_with("config.yaml.broken-") })
            .collect();
        aside.sort();
        assert_eq!(aside.len(), 2, "{aside:?}");
        let contents: Vec<String> = aside
            .iter()
            .map(|n: &String| -> String { std::fs::read_to_string(temp.path().join(n)).unwrap() })
            .collect();
        assert!(contents.contains(&"not: [yaml".to_owned()));
        assert!(contents.contains(&"still: [broken".to_owned()));
        let before: Vec<u8> = std::fs::read(&path).unwrap();
        assert_eq!(reset(&path).unwrap().state, "ok");
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}
