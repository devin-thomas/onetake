use anyhow::{Result, bail};

use crate::config::ChannelMode;
use crate::problem::{Problem, ProblemError};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChannelRoute {
    input_channels: u16,
    first: usize,
    output_channels: u16,
}

impl ChannelRoute {
    pub fn new(input_channels: u16, mode: ChannelMode, mono_channel: u16) -> Result<Self> {
        if input_channels == 0 {
            return Err(ProblemError::new(
                Problem::InputOpenFailed,
                "The input stream has no channels",
            )
            .into());
        }
        let (first, output_channels): (usize, u16) = match mode {
            ChannelMode::Mono => {
                if mono_channel == 0 || mono_channel > input_channels {
                    return Err(ProblemError::new(
                        Problem::InputChannelInvalid,
                        format!(
                            "Input channel {mono_channel} is unavailable on this {input_channels}-channel stream"
                        ),
                    )
                    .into());
                }
                (usize::from(mono_channel - 1), 1)
            }
            ChannelMode::Stereo => {
                if input_channels < 2 {
                    return Err(ProblemError::new(
                        Problem::InputChannelInvalid,
                        "Stereo requires two real input channels",
                    )
                    .into());
                }
                (0, 2)
            }
        };
        Ok(Self {
            input_channels,
            first,
            output_channels,
        })
    }

    pub fn input_channels(self) -> u16 {
        self.input_channels
    }
    pub fn output_channels(self) -> u16 {
        self.output_channels
    }

    /// Calls `emit` once per selected sample, without allocating or downmixing.
    pub fn route<T: Copy>(self, input: &[T], mut emit: impl FnMut(T) -> ()) -> Result<()> {
        if !input.len().is_multiple_of(usize::from(self.input_channels)) {
            bail!("Input callback ended in an incomplete sample frame");
        }
        for frame in input.chunks_exact(usize::from(self.input_channels)) {
            emit(frame[self.first]);
            if self.output_channels == 2 {
                emit(frame[1]);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn physical_channels_are_selected_without_summing() -> () {
        let input: [i32; 8] = [1, 2, 3, 4, 5, 6, 7, 8];
        let mut output: Vec<i32> = Vec::new();
        ChannelRoute::new(4, ChannelMode::Mono, 2)
            .unwrap()
            .route(&input, |s: i32| -> () { output.push(s) })
            .unwrap();
        assert_eq!(output, [2, 6]);
        output.clear();
        ChannelRoute::new(4, ChannelMode::Stereo, 1)
            .unwrap()
            .route(&input, |s: i32| -> () { output.push(s) })
            .unwrap();
        assert_eq!(output, [1, 2, 5, 6]);
        assert!(ChannelRoute::new(1, ChannelMode::Stereo, 1).is_err());
        assert!(ChannelRoute::new(4, ChannelMode::Mono, 5).is_err());
        assert!(ChannelRoute::new(4, ChannelMode::Mono, 0).is_err());
        assert!(
            ChannelRoute::new(4, ChannelMode::Mono, 1)
                .unwrap()
                .route(&[1, 2], |_: i32| -> () {})
                .is_err()
        );
    }
}
