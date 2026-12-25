//! The contract's stable error codes and how core failures map onto them.

use serde::{Serialize, Serializer};

use crate::audio::CaptureFailure;
use crate::problem::{Problem, permission_denied, problem_of};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Code {
    ConfigBroken,
    ConfigUnwritable,
    DestinationUnset,
    DestinationMissing,
    DestinationUnwritable,
    SessionInvalid,
    TimerInvalid,
    InputNone,
    InputPinnedMissing,
    InputChannelInvalid,
    InputOpenFailed,
    InputPermission,
    CaptureInterrupted,
    CaptureOverflow,
    WriteFailed,
    PlaybackFailed,
    TakeMissing,
    RecoveryFailed,
    /// No transcription model is installed, or this build has no transcription.
    TranscriptionUnavailable,
    TranscriptionFailed,
    /// A file the tool did not write already has the name of the take's transcript.
    TranscriptExists,
    /// A speech model's file is not the pinned one (size or SHA-256), so it is not loaded.
    ModelDamaged,
    /// The models could not be fetched: no network, a refusal, an HTTP error, a cut-off transfer.
    DownloadFailed,
    /// What was downloaded is not the pinned file; it was discarded.
    DownloadMismatch,
    /// The drive has too little free space for the download.
    ModelsNoSpace,
    /// The models folder cannot be created or written.
    ModelsUnwritable,
    /// Another onetake-cli is downloading the same model.
    ModelsBusy,
    Internal,
    /// The arguments could not be understood. Not in the contract's table; exit code 2.
    Usage,
}

impl Code {
    pub const ALL: [Code; 29] = [
        Code::ConfigBroken,
        Code::ConfigUnwritable,
        Code::DestinationUnset,
        Code::DestinationMissing,
        Code::DestinationUnwritable,
        Code::SessionInvalid,
        Code::TimerInvalid,
        Code::InputNone,
        Code::InputPinnedMissing,
        Code::InputChannelInvalid,
        Code::InputOpenFailed,
        Code::InputPermission,
        Code::CaptureInterrupted,
        Code::CaptureOverflow,
        Code::WriteFailed,
        Code::PlaybackFailed,
        Code::TakeMissing,
        Code::RecoveryFailed,
        Code::TranscriptionUnavailable,
        Code::TranscriptionFailed,
        Code::TranscriptExists,
        Code::ModelDamaged,
        Code::DownloadFailed,
        Code::DownloadMismatch,
        Code::ModelsNoSpace,
        Code::ModelsUnwritable,
        Code::ModelsBusy,
        Code::Internal,
        Code::Usage,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Code::ConfigBroken => "CONFIG_BROKEN",
            Code::ConfigUnwritable => "CONFIG_UNWRITABLE",
            Code::DestinationUnset => "DESTINATION_UNSET",
            Code::DestinationMissing => "DESTINATION_MISSING",
            Code::DestinationUnwritable => "DESTINATION_UNWRITABLE",
            Code::SessionInvalid => "SESSION_INVALID",
            Code::TimerInvalid => "TIMER_INVALID",
            Code::InputNone => "INPUT_NONE",
            Code::InputPinnedMissing => "INPUT_PINNED_MISSING",
            Code::InputChannelInvalid => "INPUT_CHANNEL_INVALID",
            Code::InputOpenFailed => "INPUT_OPEN_FAILED",
            Code::InputPermission => "INPUT_PERMISSION",
            Code::CaptureInterrupted => "CAPTURE_INTERRUPTED",
            Code::CaptureOverflow => "CAPTURE_OVERFLOW",
            Code::WriteFailed => "WRITE_FAILED",
            Code::PlaybackFailed => "PLAYBACK_FAILED",
            Code::TakeMissing => "TAKE_MISSING",
            Code::RecoveryFailed => "RECOVERY_FAILED",
            Code::TranscriptionUnavailable => "TRANSCRIPTION_UNAVAILABLE",
            Code::TranscriptionFailed => "TRANSCRIPTION_FAILED",
            Code::TranscriptExists => "TRANSCRIPT_EXISTS",
            Code::ModelDamaged => "MODEL_DAMAGED",
            Code::DownloadFailed => "DOWNLOAD_FAILED",
            Code::DownloadMismatch => "DOWNLOAD_MISMATCH",
            Code::ModelsNoSpace => "MODELS_NO_SPACE",
            Code::ModelsUnwritable => "MODELS_UNWRITABLE",
            Code::ModelsBusy => "MODELS_BUSY",
            Code::Internal => "INTERNAL",
            Code::Usage => "USAGE",
        }
    }

    /// The process exit code that accompanies this code's error.
    pub fn exit_code(self) -> u8 {
        if self == Code::Usage { 2 } else { 1 }
    }
}

impl Serialize for Code {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl From<Problem> for Code {
    fn from(problem: Problem) -> Self {
        match problem {
            Problem::DestinationUnset => Code::DestinationUnset,
            Problem::DestinationMissing => Code::DestinationMissing,
            Problem::DestinationUnwritable => Code::DestinationUnwritable,
            Problem::SessionInvalid => Code::SessionInvalid,
            Problem::TimerInvalid => Code::TimerInvalid,
            Problem::InputNone => Code::InputNone,
            Problem::InputPinnedMissing => Code::InputPinnedMissing,
            Problem::InputChannelInvalid => Code::InputChannelInvalid,
            Problem::InputOpenFailed => Code::InputOpenFailed,
            Problem::InputPermission => Code::InputPermission,
            Problem::WriteFailed => Code::WriteFailed,
        }
    }
}

impl From<CaptureFailure> for Code {
    fn from(failure: CaptureFailure) -> Self {
        match failure {
            CaptureFailure::Interrupted | CaptureFailure::NoFrames => Code::CaptureInterrupted,
            CaptureFailure::Overflow => Code::CaptureOverflow,
            CaptureFailure::WriteFailed => Code::WriteFailed,
            CaptureFailure::Internal => Code::Internal,
        }
    }
}

/// The code for a core error: its typed problem, a backend permission refusal, or `fallback`.
pub fn classify(error: &anyhow::Error, fallback: Code) -> Code {
    if let Some(problem) = problem_of(error) {
        // An open failure caused by a permission refusal is the more useful answer.
        if problem == Problem::InputOpenFailed && permission_denied(error) {
            return Code::InputPermission;
        }
        return problem.into();
    }
    if permission_denied(error) {
        return Code::InputPermission;
    }
    fallback
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::problem::ProblemError;

    #[test]
    fn every_code_has_its_contract_spelling_once() -> () {
        let mut names: Vec<&str> = Code::ALL
            .iter()
            .map(|c: &Code| -> &str { c.as_str() })
            .collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), Code::ALL.len());
        for code in Code::ALL {
            let json: String = serde_json::to_string(&code).unwrap();
            assert_eq!(json, format!("\"{}\"", code.as_str()));
            assert!(
                code.as_str()
                    .bytes()
                    .all(|b: u8| -> bool { b.is_ascii_uppercase() || b == b'_' })
            );
            assert_eq!(code.exit_code(), if code == Code::Usage { 2 } else { 1 });
        }
    }

    #[test]
    fn core_problems_and_capture_failures_map_to_the_table() -> () {
        let cases: [(Problem, &str); 11] = [
            (Problem::DestinationUnset, "DESTINATION_UNSET"),
            (Problem::DestinationMissing, "DESTINATION_MISSING"),
            (Problem::DestinationUnwritable, "DESTINATION_UNWRITABLE"),
            (Problem::SessionInvalid, "SESSION_INVALID"),
            (Problem::TimerInvalid, "TIMER_INVALID"),
            (Problem::InputNone, "INPUT_NONE"),
            (Problem::InputPinnedMissing, "INPUT_PINNED_MISSING"),
            (Problem::InputChannelInvalid, "INPUT_CHANNEL_INVALID"),
            (Problem::InputOpenFailed, "INPUT_OPEN_FAILED"),
            (Problem::InputPermission, "INPUT_PERMISSION"),
            (Problem::WriteFailed, "WRITE_FAILED"),
        ];
        for (problem, name) in cases {
            let error: anyhow::Error = ProblemError::new(problem, "x").into();
            assert_eq!(
                classify(&error.context("outer"), Code::Internal).as_str(),
                name
            );
        }
        assert_eq!(Code::from(CaptureFailure::Overflow), Code::CaptureOverflow);
        assert_eq!(
            Code::from(CaptureFailure::Interrupted),
            Code::CaptureInterrupted
        );
        assert_eq!(Code::from(CaptureFailure::WriteFailed), Code::WriteFailed);
        assert_eq!(Code::from(CaptureFailure::Internal), Code::Internal);
        assert_eq!(
            classify(&anyhow::anyhow!("plain"), Code::Internal),
            Code::Internal
        );
    }

    #[test]
    fn a_permission_refusal_beats_a_generic_open_failure() -> () {
        let denied: anyhow::Error =
            anyhow::Error::new(cpal::Error::new(cpal::ErrorKind::PermissionDenied));
        let tagged: anyhow::Error =
            crate::problem::tag(denied.context("Cannot open"), Problem::InputOpenFailed);
        assert_eq!(classify(&tagged, Code::Internal), Code::InputPermission);
        let bare: anyhow::Error =
            anyhow::Error::new(cpal::Error::new(cpal::ErrorKind::PermissionDenied));
        assert_eq!(
            classify(&bare, Code::InputOpenFailed),
            Code::InputPermission
        );
    }
}
