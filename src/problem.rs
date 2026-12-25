//! Typed problem kinds carried inside `anyhow` errors.
//!
//! The recorder core keeps returning `anyhow::Result`, with the same English messages as
//! before. Where a failure belongs to a category the shell must act on (choose a folder, pick
//! another input), the error carries a [`ProblemError`] so callers classify it by type instead
//! of by its text.

use std::fmt::{self, Display, Formatter};

/// A failure category the shell can act on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Problem {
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
    WriteFailed,
}

/// An error tagged with a [`Problem`].
///
/// A wrapped error stays transparent: it displays as the wrapped error's outermost message and
/// reports the wrapped error's causes as its own, so `{:#}` prints exactly what it printed
/// before the tag was added.
#[derive(Debug)]
pub struct ProblemError {
    problem: Problem,
    message: String,
    inner: Option<anyhow::Error>,
}

impl ProblemError {
    pub fn new(problem: Problem, message: impl Into<String>) -> Self {
        Self {
            problem,
            message: message.into(),
            inner: None,
        }
    }

    pub fn wrap(problem: Problem, error: anyhow::Error) -> Self {
        Self {
            problem,
            message: String::new(),
            inner: Some(error),
        }
    }

    pub fn problem(&self) -> Problem {
        self.problem
    }
}

impl Display for ProblemError {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        match &self.inner {
            Some(inner) => write!(f, "{inner}"),
            None => f.write_str(&self.message),
        }
    }
}

impl std::error::Error for ProblemError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.inner.as_ref().and_then(
            |inner: &anyhow::Error| -> Option<&(dyn std::error::Error + 'static)> {
                inner.source()
            },
        )
    }
}

/// The most specific problem recorded anywhere in the error's chain.
pub fn problem_of(error: &anyhow::Error) -> Option<Problem> {
    error
        .chain()
        .filter_map(
            |cause: &(dyn std::error::Error + 'static)| -> Option<Problem> {
                cause
                    .downcast_ref::<ProblemError>()
                    .map(ProblemError::problem)
            },
        )
        .last()
}

/// True when the chain holds an audio backend's permission refusal.
pub fn permission_denied(error: &anyhow::Error) -> bool {
    error
        .chain()
        .any(|cause: &(dyn std::error::Error + 'static)| -> bool {
            cause
                .downcast_ref::<cpal::Error>()
                .is_some_and(|e: &cpal::Error| -> bool {
                    e.kind() == cpal::ErrorKind::PermissionDenied
                })
        })
}

/// Tags an error with a problem unless it already carries a more specific one.
pub fn tag(error: anyhow::Error, problem: Problem) -> anyhow::Error {
    if problem_of(&error).is_some() {
        error
    } else {
        ProblemError::wrap(problem, error).into()
    }
}

/// An input failure: a permission refusal when the backend says so, otherwise "could not open".
pub fn input_failure(error: anyhow::Error) -> anyhow::Error {
    if problem_of(&error).is_some() {
        error
    } else if permission_denied(&error) {
        ProblemError::wrap(Problem::InputPermission, error).into()
    } else {
        ProblemError::wrap(Problem::InputOpenFailed, error).into()
    }
}

pub trait Classify {
    /// Tags the error, keeping a more specific problem when one is already present.
    fn classify(self, problem: Problem) -> Self;
}

impl<T> Classify for anyhow::Result<T> {
    fn classify(self, problem: Problem) -> Self {
        self.map_err(|error: anyhow::Error| -> anyhow::Error { tag(error, problem) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::Context;

    #[test]
    fn wrapping_keeps_the_original_text_and_the_innermost_problem_wins() -> () {
        let base: anyhow::Result<()> = Err(anyhow::anyhow!("disk gone")).context("Cannot write");
        let before: String = format!("{:#}", base.as_ref().unwrap_err());
        let tagged: anyhow::Result<()> = base.classify(Problem::WriteFailed);
        let error: anyhow::Error = tagged.unwrap_err();
        assert_eq!(format!("{error:#}"), before);
        assert_eq!(problem_of(&error), Some(Problem::WriteFailed));
        let inner: anyhow::Error = ProblemError::new(Problem::DestinationMissing, "gone").into();
        let outer: anyhow::Error = tag(inner.context("Cannot reserve take"), Problem::WriteFailed);
        assert_eq!(problem_of(&outer), Some(Problem::DestinationMissing));
        assert_eq!(format!("{outer:#}"), "Cannot reserve take: gone");
        assert_eq!(problem_of(&anyhow::anyhow!("plain")), None);
    }

    #[test]
    fn backend_permission_refusals_are_recognised_by_kind() -> () {
        let denied: anyhow::Error =
            anyhow::Error::new(cpal::Error::new(cpal::ErrorKind::PermissionDenied))
                .context("Cannot open microphone");
        assert_eq!(
            problem_of(&input_failure(denied)),
            Some(Problem::InputPermission)
        );
        let busy: anyhow::Error = anyhow::Error::new(cpal::Error::new(cpal::ErrorKind::DeviceBusy));
        assert_eq!(
            problem_of(&input_failure(busy)),
            Some(Problem::InputOpenFailed)
        );
    }
}
