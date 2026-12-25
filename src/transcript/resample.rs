//! Streaming windowed-sinc resampler for the recognizer's 16 kHz mono copy.
//!
//! The take keeps the input's native rate; only the transcription copy is resampled.

use std::f64::consts::PI;

/// Zero crossings on each side of the kernel centre.
const HALF_TAPS: usize = 16;

pub struct Resampler {
    step: f64,
    cutoff: f64,
    buf: Vec<f32>,
    pos: f64,
}

impl Resampler {
    pub fn new(input_rate: u32, output_rate: u32) -> Self {
        let step: f64 = f64::from(input_rate) / f64::from(output_rate);
        // Stop just below the output Nyquist frequency when downsampling.
        let cutoff: f64 = (1.0 / step).min(1.0) * 0.94;
        Self {
            step,
            cutoff,
            buf: vec![0.0; HALF_TAPS],
            pos: HALF_TAPS as f64,
        }
    }

    /// Appends resampled output for `input` to `out`.
    pub fn push(&mut self, input: &[f32], out: &mut Vec<f32>) -> () {
        self.buf.extend_from_slice(input);
        let half: f64 = HALF_TAPS as f64;
        while self.pos + half < self.buf.len() as f64 {
            out.push(self.sample_at(self.pos));
            self.pos += self.step;
        }
        let consumed: usize = (self.pos.floor() as usize).saturating_sub(HALF_TAPS);
        if consumed > 0 {
            self.buf.drain(..consumed);
            self.pos -= consumed as f64;
        }
    }

    /// Flushes the tail by padding with silence.
    pub fn finish(&mut self, out: &mut Vec<f32>) -> () {
        let pad: Vec<f32> = vec![0.0; HALF_TAPS * 2 + self.step.ceil() as usize];
        self.push(&pad, out);
    }

    fn sample_at(&self, t: f64) -> f32 {
        let centre: isize = t.floor() as isize;
        let half: isize = HALF_TAPS as isize;
        let mut acc: f64 = 0.0;
        for k in (centre - half + 1)..=(centre + half) {
            let Some(&sample): Option<&f32> = usize::try_from(k)
                .ok()
                .and_then(|i: usize| -> Option<&f32> { self.buf.get(i) })
            else {
                continue;
            };
            acc += f64::from(sample) * self.kernel(t - k as f64);
        }
        acc as f32
    }

    fn kernel(&self, x: f64) -> f64 {
        let half: f64 = HALF_TAPS as f64;
        if x.abs() >= half {
            return 0.0;
        }
        let arg: f64 = PI * self.cutoff * x;
        let sinc: f64 = if arg.abs() < 1e-9 {
            1.0
        } else {
            arg.sin() / arg
        };
        // Blackman window over the kernel span.
        let w: f64 = 0.42 + 0.5 * (PI * x / half).cos() + 0.08 * (2.0 * PI * x / half).cos();
        self.cutoff * sinc * w
    }
}

#[cfg(test)]
mod tests {
    use super::Resampler;

    #[test]
    fn three_to_one_keeps_length_and_a_low_tone() -> () {
        let rate_in: u32 = 48_000;
        let tone: Vec<f32> = (0..rate_in)
            .map(|i: u32| -> f32 {
                (2.0 * std::f32::consts::PI * 440.0 * i as f32 / rate_in as f32).sin()
            })
            .collect();
        let mut r: Resampler = Resampler::new(rate_in, 16_000);
        let mut out: Vec<f32> = Vec::new();
        for chunk in tone.chunks(480) {
            r.push(chunk, &mut out);
        }
        r.finish(&mut out);
        assert!((out.len() as i64 - 16_000).abs() <= 24, "len {}", out.len());
        let peak: f32 = out[1000..15000]
            .iter()
            .fold(0.0_f32, |m: f32, s: &f32| -> f32 { m.max(s.abs()) });
        assert!((0.95..1.05).contains(&peak), "peak {peak}");
    }

    #[test]
    fn three_to_one_rejects_a_tone_above_the_new_nyquist() -> () {
        let rate_in: u32 = 48_000;
        let tone: Vec<f32> = (0..rate_in)
            .map(|i: u32| -> f32 {
                (2.0 * std::f32::consts::PI * 12_000.0 * i as f32 / rate_in as f32).sin()
            })
            .collect();
        let mut r: Resampler = Resampler::new(rate_in, 16_000);
        let mut out: Vec<f32> = Vec::new();
        r.push(&tone, &mut out);
        let peak: f32 = out[1000..15000]
            .iter()
            .fold(0.0_f32, |m: f32, s: &f32| -> f32 { m.max(s.abs()) });
        assert!(peak < 0.02, "alias peak {peak}");
    }
}
