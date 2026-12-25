use anyhow::{Context, Result, bail};

use crate::problem::{Classify, Problem};

pub const MAX_SECONDS: u32 = 3600;

fn decimal_duration(seconds: &str) -> Result<(u128, u128)> {
    let value: &str = seconds.trim();
    let mut parts: std::str::Split<'_, char> = value.split('.');
    let whole: &str = parts.next().unwrap_or_default();
    let fraction: Option<&str> = parts.next();
    if parts.next().is_some()
        || (whole.is_empty() && fraction.is_none_or(str::is_empty))
        || !whole.bytes().all(|c: u8| -> bool { c.is_ascii_digit() })
        || fraction.is_some_and(|f: &str| -> bool {
            !f.bytes().all(|c: u8| -> bool { c.is_ascii_digit() })
        })
    {
        bail!("Enter a positive decimal duration in seconds (maximum {MAX_SECONDS})");
    }
    let whole: u128 = if whole.is_empty() {
        0
    } else {
        whole.parse().context("Duration is too large")?
    };
    let fraction: &str = fraction.unwrap_or_default();
    if fraction.len() > 24 {
        bail!("Use no more than 24 decimal places for the duration");
    }
    let denominator: u128 = 10_u128.pow(fraction.len() as u32);
    let fractional: u128 = if fraction.is_empty() {
        0
    } else {
        fraction.parse()?
    };
    let numerator: u128 = whole
        .checked_mul(denominator)
        .and_then(|n: u128| -> Option<u128> { n.checked_add(fractional) })
        .context("Duration is too large")?;
    if numerator == 0 || numerator > u128::from(MAX_SECONDS) * denominator {
        bail!("Duration must be greater than zero and no more than {MAX_SECONDS} seconds");
    }
    Ok((numerator, denominator))
}

/// Validate numeric duration bounds before an input stream's rate is known.
pub fn validate_duration(seconds: &str) -> Result<()> {
    decimal_duration(seconds)
        .map(|_: (u128, u128)| -> () { () })
        .classify(Problem::TimerInvalid)
}

/// Convert a decimal duration to frames without binary floating-point rounding.
pub fn target_frames(seconds: &str, sample_rate: u32) -> Result<u64> {
    exact_frames(seconds, sample_rate).classify(Problem::TimerInvalid)
}

fn exact_frames(seconds: &str, sample_rate: u32) -> Result<u64> {
    if sample_rate == 0 {
        bail!("The input sample rate must be positive");
    }
    let (numerator, denominator): (u128, u128) = decimal_duration(seconds)?;
    let scaled: u128 = numerator
        .checked_mul(u128::from(sample_rate))
        .context("Duration cannot be represented at this sample rate")?;
    let frames: u128 = (scaled + denominator / 2) / denominator;
    if frames == 0 {
        bail!("Duration is shorter than one representable audio frame");
    }
    u64::try_from(frames).context("Frame count is too large")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_decimal_frames_and_half_up() -> () {
        assert_eq!(target_frames("5.25", 48_000).unwrap(), 252_000);
        assert_eq!(target_frames("5.25", 44_100).unwrap(), 231_525);
        assert_eq!(target_frames("0.0005", 1_000).unwrap(), 1);
        assert_eq!(target_frames("0.0015", 1_000).unwrap(), 2);
        assert_eq!(
            target_frames("0.001499999999999999999999", 1_000).unwrap(),
            1
        );
        assert_eq!(target_frames("120", 48_000).unwrap(), 5_760_000);
        assert_eq!(target_frames("3600", 48_000).unwrap(), 172_800_000);
        assert_eq!(target_frames(".5", 48_000).unwrap(), 24_000);
        assert_eq!(target_frames("1.", 48_000).unwrap(), 48_000);
    }

    #[test]
    fn invalid_durations_are_explicit_errors() -> () {
        for value in [
            "",
            "0",
            "-1",
            "NaN",
            "inf",
            "1e2",
            "3600.01",
            "1.2.3",
            ".",
            "0.0000001",
        ] {
            assert!(target_frames(value, 48_000).is_err(), "{value}");
        }
        assert!(target_frames("1", 0).is_err());
    }

    #[test]
    fn representability_depends_on_the_opened_sample_rate() -> () {
        assert!(validate_duration(".000003").is_ok());
        assert_eq!(target_frames(".000003", 192_000).unwrap(), 1);
        assert!(target_frames(".000003", 48_000).is_err());
        assert!(validate_duration("0").is_err());
        assert!(validate_duration("3600.000001").is_err());
        assert_eq!(
            crate::problem::problem_of(&validate_duration("0").unwrap_err()),
            Some(Problem::TimerInvalid)
        );
    }
}
