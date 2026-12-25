use std::path::Path;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc,
};
use std::thread;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use cpal::{
    FromSample, SampleFormat, SizedSample,
    traits::{DeviceTrait, HostTrait, StreamTrait},
};
use crossbeam_queue::ArrayQueue;

struct Shared {
    stop: AtomicBool,
    done: AtomicBool,
    rendered: AtomicBool,
    fault: AtomicBool,
    position: AtomicU64,
    errors: ArrayQueue<cpal::Error>,
}

/// Playback reads the saved WAV. Output-only rate conversion allows review through a
/// differently configured speaker device; the captured WAV is never changed.
pub struct Playback {
    shared: Arc<Shared>,
}

impl Playback {
    pub fn start(path: &Path) -> Result<Self> {
        let path: std::path::PathBuf = path.to_owned();
        let shared: Arc<Shared> = Arc::new(Shared {
            stop: AtomicBool::new(false),
            done: AtomicBool::new(false),
            rendered: AtomicBool::new(false),
            fault: AtomicBool::new(false),
            position: AtomicU64::new(0),
            errors: ArrayQueue::new(4),
        });
        let worker: Arc<Shared> = Arc::clone(&shared);
        let (tx, rx): (mpsc::SyncSender<Result<()>>, mpsc::Receiver<Result<()>>) =
            mpsc::sync_channel(1);
        // The detached owner releases its stream before publishing the done signal.
        let _: thread::JoinHandle<()> = thread::Builder::new()
            .name("onetake-playback".into())
            .spawn(move || -> () {
                match prepare(&path, Arc::clone(&worker)) {
                    Ok(stream) => {
                        if tx.send(Ok(())).is_err() {
                            worker.stop.store(true, Ordering::Release);
                        }
                        while !worker.stop.load(Ordering::Acquire)
                            && !worker.rendered.load(Ordering::Acquire)
                            && !worker.fault.load(Ordering::Acquire)
                        {
                            thread::sleep(Duration::from_millis(5));
                        }
                        drop(stream);
                        worker.done.store(true, Ordering::Release);
                    }
                    Err(error) => {
                        // No recipient remains if the startup caller has disappeared.
                        let _ = tx.send(Err(error));
                        worker.done.store(true, Ordering::Release);
                    }
                }
            })
            .context("Cannot start playback worker")?;
        rx.recv()
            .context("Playback worker stopped during startup")??;
        Ok(Self { shared })
    }

    pub fn stop(&mut self) -> () {
        self.shared.stop.store(true, Ordering::Release);
    }
    /// Source frames handed to the device so far.
    pub fn frames_played(&self) -> u64 {
        self.shared.position.load(Ordering::Relaxed)
    }
    pub fn is_finished(&self) -> bool {
        self.shared.done.load(Ordering::Acquire)
    }
    pub fn error(&self) -> Option<String> {
        self.shared
            .errors
            .pop()
            .map(|error: cpal::Error| -> String { format!("Playback failed: {error}") })
            .or_else(|| -> Option<String> {
                self.shared
                    .fault
                    .load(Ordering::Acquire)
                    .then(|| -> String {
                        "Playback device failed; the saved recording remains available".into()
                    })
            })
    }
}

impl Drop for Playback {
    fn drop(&mut self) -> () {
        self.stop();
    }
}

struct Audio {
    samples: Vec<f32>,
    channels: usize,
    rate: u32,
}

fn read_wav(path: &Path) -> Result<Audio> {
    let mut reader: hound::WavReader<std::io::BufReader<std::fs::File>> =
        hound::WavReader::open(path).context("Cannot open the saved recording for playback")?;
    let spec: hound::WavSpec = reader.spec();
    if !matches!(spec.channels, 1 | 2) || spec.sample_rate == 0 || reader.duration() == 0 {
        bail!("Playback needs a nonempty mono or stereo WAV");
    }
    if reader.len() > 128 * 1024 * 1024 {
        bail!("This WAV is too large for in-memory playback");
    }
    let samples: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader.samples::<f32>().collect::<Result<Vec<_>, _>>()?,
        hound::SampleFormat::Int => {
            if spec.bits_per_sample == 0 || spec.bits_per_sample > 32 {
                bail!("Unsupported WAV bit depth");
            }
            let scale: f32 = 2.0_f32.powi(i32::from(spec.bits_per_sample) - 1);
            reader
                .samples::<i32>()
                .map(|s: std::result::Result<i32, hound::Error>| -> std::result::Result<f32, hound::Error> { s.map(|s: i32| -> f32 { s as f32 / scale }) })
                .collect::<Result<Vec<_>, _>>()?
        }
    };
    if samples.iter().any(|s: &f32| -> bool { !s.is_finite() })
        || !samples.len().is_multiple_of(usize::from(spec.channels))
    {
        bail!("The saved recording has invalid sample data");
    }
    Ok(Audio {
        samples,
        channels: usize::from(spec.channels),
        rate: spec.sample_rate,
    })
}

fn prepare(path: &Path, shared: Arc<Shared>) -> Result<cpal::Stream> {
    let audio: Audio = read_wav(path)?;
    let device: cpal::Device = cpal::default_host()
        .default_output_device()
        .context("No OS default playback device is available")?;
    let supported: cpal::SupportedStreamConfig = device
        .default_output_config()
        .context("Cannot read speaker operating format")?;
    let config: cpal::StreamConfig = supported.config();
    if config.channels == 0 || config.sample_rate == 0 {
        bail!("Playback device has an invalid format");
    }
    macro_rules! open {
        ($ty:ty) => {
            open_stream::<$ty>(&device, config, audio, shared)
        };
    }
    let stream: cpal::Stream = match supported.sample_format() {
        SampleFormat::F32 => open!(f32),
        SampleFormat::F64 => open!(f64),
        SampleFormat::I8 => open!(i8),
        SampleFormat::I16 => open!(i16),
        SampleFormat::I24 => open!(cpal::I24),
        SampleFormat::I32 => open!(i32),
        SampleFormat::I64 => open!(i64),
        SampleFormat::U8 => open!(u8),
        SampleFormat::U16 => open!(u16),
        SampleFormat::U24 => open!(cpal::U24),
        SampleFormat::U32 => open!(u32),
        SampleFormat::U64 => open!(u64),
        format => bail!("Playback device sample format {format} is unsupported"),
    }
    .context("Cannot open playback device")?;
    stream.play().context("Cannot begin playback")?;
    Ok(stream)
}

fn open_stream<T: SizedSample + FromSample<f32>>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    audio: Audio,
    shared: Arc<Shared>,
) -> Result<cpal::Stream> {
    let errors: Arc<Shared> = Arc::clone(&shared);
    let mut position: f64 = 0.0_f64;
    let step: f64 = f64::from(audio.rate) / f64::from(config.sample_rate);
    let mut audible_until: Option<cpal::StreamInstant> = None;
    Ok(device.build_output_stream::<T, _, _>(
        config,
        move |output: &mut [T], info: &cpal::OutputCallbackInfo| -> () {
            let time: cpal::OutputStreamTimestamp = info.timestamp();
            if audible_until
                .is_some_and(|end: cpal::StreamInstant| -> bool { time.callback >= end })
            {
                shared.rendered.store(true, Ordering::Release);
            }
            let total: usize = audio.samples.len() / audio.channels;
            let mut played: i32 = 0;
            for frame in output.chunks_exact_mut(usize::from(config.channels)) {
                let active: bool = !shared.stop.load(Ordering::Relaxed) && position < total as f64;
                for (channel, sample) in frame.iter_mut().enumerate() {
                    let value: f32 = if active {
                        interpolate(&audio, position, channel, config.channels)
                    } else {
                        0.0
                    };
                    *sample = T::from_sample(value.clamp(-1.0, 1.0));
                }
                if active {
                    position += step;
                    played += 1;
                }
            }
            shared
                .position
                .store((position as u64).min(total as u64), Ordering::Relaxed);
            if position >= total as f64 && audible_until.is_none() {
                // Keep the stream alive until the final submitted samples reach the DAC.
                audible_until = time.playback.checked_add(Duration::from_secs_f64(
                    played as f64 / f64::from(config.sample_rate),
                ));
                if audible_until.is_none() {
                    shared.fault.store(true, Ordering::Release);
                }
            }
        },
        move |error: cpal::Error| -> () {
            // The fault flag stays authoritative if this bounded diagnostic queue is full.
            let _ = errors.errors.push(error);
            errors.fault.store(true, Ordering::Release);
        },
        None,
    )?)
}

fn interpolate(audio: &Audio, position: f64, channel: usize, output_channels: u16) -> f32 {
    if channel >= 2 {
        return 0.0;
    }
    let total: usize = audio.samples.len() / audio.channels;
    let first: usize = (position as usize).min(total - 1);
    let next: usize = (first + 1).min(total - 1);
    let fraction: f32 = (position - first as f64) as f32;
    let at = |frame: usize| -> f32 {
        if audio.channels == 2 && output_channels == 1 {
            (audio.samples[frame * 2] + audio.samples[frame * 2 + 1]) * 0.5
        } else {
            audio.samples[frame * audio.channels + channel.min(audio.channels - 1)]
        }
    };
    at(first) + (at(next) - at(first)) * fraction
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_resampling_keeps_channels_and_mono_output_averages() -> () {
        let audio: Audio = Audio {
            samples: vec![0.2, -0.4, 0.8, -0.8],
            channels: 2,
            rate: 48_000,
        };
        assert!((interpolate(&audio, 0.5, 0, 2) - 0.5).abs() < 0.00001);
        assert!((interpolate(&audio, 0.5, 1, 2) + 0.6).abs() < 0.00001);
        assert!((interpolate(&audio, 0.0, 0, 1) + 0.1).abs() < 0.00001);
        assert_eq!(interpolate(&audio, 0.0, 2, 6), 0.0);
        let mono: Audio = Audio {
            samples: vec![0.5],
            channels: 1,
            rate: 48_000,
        };
        assert_eq!(interpolate(&mono, 0.0, 0, 6), 0.5);
        assert_eq!(interpolate(&mono, 0.0, 1, 6), 0.5);
        assert_eq!(interpolate(&mono, 0.0, 2, 6), 0.0);
    }
}
