use std::fs;
#[cfg(unix)]
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Deserializer, Serialize};

use crate::problem::{Problem, ProblemError};
use crate::timing::validate_duration;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChannelMode {
    #[default]
    Mono,
    Stereo,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PinnedInput {
    pub host: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub schema_version: u32,
    #[serde(deserialize_with = "required_option")]
    pub output_directory: Option<PathBuf>,
    #[serde(deserialize_with = "required_option")]
    pub session_name_override: Option<String>,
    #[serde(deserialize_with = "required_option")]
    pub pinned_input: Option<PinnedInput>,
    pub mono_channel: u16,
    pub channel_mode: ChannelMode,
    pub timer_enabled: bool,
    pub timer_seconds: String,
    pub count_in_seconds: u32,
}

// Nullable preferences require an explicit YAML null, never an omitted key.
fn required_option<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<T>, D::Error> {
    Option::deserialize(deserializer)
}

impl Default for Config {
    fn default() -> Self {
        Self {
            schema_version: 1,
            output_directory: None,
            session_name_override: None,
            pinned_input: None,
            mono_channel: 1,
            channel_mode: ChannelMode::Mono,
            timer_enabled: false,
            timer_seconds: "5.25".into(),
            count_in_seconds: 0,
        }
    }
}

impl Config {
    pub fn load(path: &Path) -> Result<Self> {
        let source: String = fs::read_to_string(path)
            .with_context(|| -> String { format!("Cannot read config {}", path.display()) })?;
        let config: Self = serde_yaml_ng::from_str(&source).with_context(|| -> String {
            format!(
                "Invalid YAML in {}; repair it with Open Config",
                path.display()
            )
        })?;
        config
            .validate()
            .with_context(|| -> String { format!("Invalid config {}", path.display()) })?;
        Ok(config)
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        self.validate()?;
        let parent: &Path = path
            .parent()
            .filter(|p: &&Path| -> bool { !p.as_os_str().is_empty() })
            .unwrap_or_else(|| -> &Path { Path::new(".") });
        let mut temporary: tempfile::NamedTempFile = tempfile::Builder::new()
            .prefix(".onetake-config-")
            .tempfile_in(parent)
            .with_context(|| -> String {
                format!("Cannot write config folder {}", parent.display())
            })?;
        let yaml: String = serde_yaml_ng::to_string(self).context("Cannot encode config")?;
        temporary
            .write_all(yaml.as_bytes())
            .context("Cannot write config")?;
        temporary
            .as_file()
            .sync_all()
            .context("Cannot flush config")?;
        temporary
            .persist(path)
            .with_context(|| -> String { format!("Cannot replace config {}", path.display()) })?;
        #[cfg(unix)]
        File::open(parent)?.sync_all()?;
        Ok(())
    }

    pub fn validate(&self) -> Result<()> {
        if self.schema_version != 1 {
            bail!(
                "Unsupported config schema {}; expected 1",
                self.schema_version
            );
        }
        if let Some(path) = &self.output_directory
            && !path.is_absolute()
        {
            return Err(ProblemError::new(
                Problem::DestinationMissing,
                "Output directory must be an absolute path",
            )
            .into());
        }
        if let Some(name) = &self.session_name_override {
            validate_session_name(name)?;
        }
        if self.mono_channel == 0 {
            return Err(ProblemError::new(
                Problem::InputChannelInvalid,
                "Mono source channel starts at 1",
            )
            .into());
        }
        if self.count_in_seconds > 30 {
            return Err(ProblemError::new(
                Problem::TimerInvalid,
                "Count-in must be between 0 and 30 seconds",
            )
            .into());
        }
        if self.timer_enabled {
            validate_duration(&self.timer_seconds)?;
        }
        if let Some(pin) = &self.pinned_input
            && (pin.host.trim().is_empty()
                || pin.name.trim().is_empty()
                || pin
                    .device_id
                    .as_ref()
                    .is_some_and(|id: &String| -> bool { id.trim().is_empty() }))
        {
            return Err(ProblemError::new(
                Problem::InputPinnedMissing,
                "Pinned input identity must not be empty; deliberately choose an input again",
            )
            .into());
        }
        Ok(())
    }

    pub fn session_name(&self) -> Result<String> {
        let name: String = if let Some(name) = &self.session_name_override {
            name.clone()
        } else {
            self.output_directory
                .as_ref()
                .ok_or_else(|| -> ProblemError {
                    ProblemError::new(
                        Problem::DestinationUnset,
                        "Confirm an output directory first",
                    )
                })?
                .file_name()
                .and_then(std::ffi::OsStr::to_str)
                .ok_or_else(|| -> ProblemError {
                    ProblemError::new(
                        Problem::SessionInvalid,
                        "This directory has no usable name; choose a custom session name",
                    )
                })?
                .to_owned()
        };
        validate_session_name(&name)?;
        Ok(name)
    }
}

pub fn validate_session_name(name: &str) -> Result<()> {
    if name.trim().is_empty()
        || name.encode_utf16().count() > 80
        || name.ends_with([' ', '.'])
        || name
            .chars()
            .any(|c: char| -> bool { c.is_control() || "<>:\"/\\|?*".contains(c) })
    {
        return Err(ProblemError::new(
            Problem::SessionInvalid,
            "Session name must be 1-80 characters without path separators, reserved symbols, or trailing dots/spaces",
        )
        .into());
    }
    let stem: String = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ((stem.starts_with("COM") || stem.starts_with("LPT"))
        && matches!(
            &stem[3..],
            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "\u{b9}" | "\u{b2}" | "\u{b3}"
        ))
    {
        return Err(ProblemError::new(
            Problem::SessionInvalid,
            "Session name is reserved by Windows",
        )
        .into());
    }
    Ok(())
}

pub fn validate_destination(directory: &Path) -> Result<()> {
    crate::platform::validate_directory(directory).map(|_: PathBuf| -> () { () })
}

pub fn config_path() -> Result<PathBuf> {
    crate::platform::config_path()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persisted_directory_and_session_intent_survive_restart() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let path: PathBuf = temp.path().join("config.yaml");
        let mut config: Config = Config {
            output_directory: Some(temp.path().to_path_buf()),
            ..Config::default()
        };
        config.save(&path).unwrap();
        let loaded: Config = Config::load(&path).unwrap();
        assert_eq!(loaded.output_directory, config.output_directory);
        assert_eq!(
            loaded.session_name().unwrap(),
            temp.path().file_name().unwrap().to_str().unwrap()
        );
        config.session_name_override = Some("custom".into());
        config.output_directory = Some(temp.path().join("another"));
        config.save(&path).unwrap();
        assert_eq!(
            Config::load(&path).unwrap().session_name().unwrap(),
            "custom"
        );
    }

    #[test]
    fn corrupt_config_is_preserved_without_resetting_identity() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let path: PathBuf = temp.path().join("config.yaml");
        let original: &str = "schema_version: [broken YAML";
        fs::write(&path, original).unwrap();
        assert!(Config::load(&path).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), original);
        assert!(serde_yaml_ng::from_str::<Config>("schema_version: 1").is_err());
    }

    #[test]
    fn nullable_preferences_require_explicit_keys_and_preserve_invalid_source() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let path: PathBuf = temp.path().join("config.yaml");
        let config: Config = Config {
            output_directory: Some(temp.path().to_owned()),
            session_name_override: Some("narration".into()),
            pinned_input: Some(PinnedInput {
                host: "WASAPI".into(),
                name: "Selected microphone".into(),
                device_id: Some("stable-device-id".into()),
            }),
            ..Config::default()
        };
        for field in ["output_directory", "session_name_override", "pinned_input"] {
            let mut yaml: serde_yaml_ng::Value = serde_yaml_ng::to_value(&config).unwrap();
            yaml.as_mapping_mut()
                .unwrap()
                .remove(serde_yaml_ng::Value::String(field.into()));
            let source: String = serde_yaml_ng::to_string(&yaml).unwrap();
            fs::write(&path, &source).unwrap();
            assert!(
                Config::load(&path).is_err(),
                "Missing {field} must fail closed"
            );
            assert_eq!(fs::read_to_string(&path).unwrap(), source);
        }
        Config::default().save(&path).unwrap();
        let explicit_nulls: Config = Config::load(&path).unwrap();
        assert!(explicit_nulls.output_directory.is_none());
        assert!(explicit_nulls.session_name_override.is_none());
        assert!(explicit_nulls.pinned_input.is_none());
    }

    #[test]
    fn timer_config_does_not_assume_a_sample_rate() -> () {
        let config: Config = Config {
            timer_enabled: true,
            timer_seconds: ".000003".into(),
            ..Config::default()
        };
        assert!(config.validate().is_ok());
        assert_eq!(
            crate::timing::target_frames(&config.timer_seconds, 192_000).unwrap(),
            1
        );
        assert!(crate::timing::target_frames(&config.timer_seconds, 48_000).is_err());
    }

    #[test]
    fn names_paths_and_schema_fail_closed() -> () {
        for name in [
            "",
            "..",
            "bad/path",
            "bad\\path",
            "NUL",
            "con.txt",
            "LPT9",
            "trailing.",
            "line\nfeed",
        ] {
            assert!(validate_session_name(name).is_err(), "{name:?}");
        }
        assert!(validate_session_name("Narration - take 2").is_ok());
        assert!(
            Config {
                schema_version: 2,
                ..Config::default()
            }
            .validate()
            .is_err()
        );
        assert!(
            Config {
                output_directory: Some(PathBuf::from("relative")),
                ..Config::default()
            }
            .validate()
            .is_err()
        );
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        assert!(validate_destination(&temp.path().join("missing")).is_err());
    }
}
