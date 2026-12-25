//! `recover`: repairs `.partial.wav` files a crash left in the output folder.

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use serde::Serialize;

use super::args::Mode;
use super::codes::Code;
use super::{CliError, Scrubber, fail, print_json};
use crate::config::Config;
use crate::storage::{RecoveryReport, RecoveryStatus, recover_partials};

#[derive(Debug, Default, Serialize)]
pub struct RecoveryDocument {
    schema: &'static str,
    schema_version: &'static str,
    pub repaired: Vec<String>,
    pub active: Vec<String>,
    pub unrecoverable: Vec<Unrecoverable>,
}

#[derive(Debug, Serialize)]
pub struct Unrecoverable {
    pub name: String,
    pub code: Code,
}

fn name(path: &Path) -> String {
    path.file_name()
        .map(|n: &std::ffi::OsStr| -> String { n.to_string_lossy().into_owned() })
        .unwrap_or_default()
}

pub fn recover(config: &Config) -> Result<RecoveryDocument, CliError> {
    let mut document: RecoveryDocument = RecoveryDocument {
        schema: "onetake-recovery",
        schema_version: "1.0",
        ..RecoveryDocument::default()
    };
    let Some(directory): Option<&PathBuf> = config.output_directory.as_ref() else {
        return Ok(document);
    };
    if !directory.is_dir() {
        return Ok(document);
    }
    let mut scrubber: Scrubber = Scrubber::default();
    scrubber.add(directory);
    let reports: Vec<RecoveryReport> =
        recover_partials(directory).map_err(|error: anyhow::Error| -> CliError {
            CliError::new(Code::RecoveryFailed, scrubber.describe(&error))
        })?;
    for report in reports {
        match report.status {
            RecoveryStatus::Repaired => document.repaired.push(name(&report.path)),
            RecoveryStatus::Active => document.active.push(name(&report.path)),
            RecoveryStatus::Unrecoverable(_) => document.unrecoverable.push(Unrecoverable {
                name: name(&report.path),
                code: Code::RecoveryFailed,
            }),
        }
    }
    Ok(document)
}

pub fn run(path: &Path, mode: Mode) -> ExitCode {
    let result: Result<RecoveryDocument, CliError> = super::settings::current(path)
        .and_then(|config: Config| -> Result<RecoveryDocument, CliError> { recover(&config) });
    match result {
        Ok(document) => {
            match mode {
                Mode::Human => {
                    if document.repaired.is_empty()
                        && document.active.is_empty()
                        && document.unrecoverable.is_empty()
                    {
                        println!("No unfinished takes were found.");
                    }
                    for name in &document.repaired {
                        println!("Repaired {name}; it stays as an incomplete take.");
                    }
                    for name in &document.active {
                        println!("{name} is still being recorded; left alone.");
                    }
                    for entry in &document.unrecoverable {
                        println!("Could not repair {}; it was left as it was.", entry.name);
                    }
                }
                Mode::Json | Mode::Events => print_json(&document),
            }
            ExitCode::SUCCESS
        }
        Err(error) => fail(mode, &error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unset_or_missing_folders_give_three_empty_lists() -> () {
        let unset: RecoveryDocument = recover(&Config::default()).unwrap();
        let json: serde_json::Value = serde_json::to_value(&unset).unwrap();
        assert_eq!(
            json,
            serde_json::json!({"schema":"onetake-recovery","schema_version":"1.0",
                               "repaired":[],"active":[],"unrecoverable":[]})
        );
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let gone: RecoveryDocument = recover(&Config {
            output_directory: Some(temp.path().join("gone")),
            ..Config::default()
        })
        .unwrap();
        assert!(gone.repaired.is_empty() && gone.unrecoverable.is_empty());
    }

    #[test]
    fn names_are_reported_without_folders() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("Takes-1127261432-3.partial.wav"), b"junk").unwrap();
        let document: RecoveryDocument = recover(&Config {
            output_directory: Some(temp.path().to_owned()),
            ..Config::default()
        })
        .unwrap();
        let json: String = serde_json::to_string(&document).unwrap();
        assert!(json.contains("\"name\":\"Takes-1127261432-3.partial.wav\""));
        assert!(json.contains("RECOVERY_FAILED"));
        assert!(!json.contains(&temp.path().display().to_string().replace('\\', "\\\\")));
    }
}
