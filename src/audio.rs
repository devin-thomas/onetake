use std::path::PathBuf;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicU64, Ordering},
    mpsc,
};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use cpal::{
    FromSample, Sample, SampleFormat, SizedSample,
    traits::{DeviceTrait, HostTrait, StreamTrait},
};
use crossbeam_queue::ArrayQueue;

use crate::{
    config::{ChannelMode, Config},
    problem::{Classify, Problem, ProblemError, input_failure},
    routing::ChannelRoute,
    storage::TakeWriter,
    timing::target_frames,
};

#[derive(Clone, Debug)]
pub struct InputDeviceInfo {
    pub host: String,
    pub name: String,
    pub device_id: Option<String>,
}

#[derive(Clone, Debug)]
pub struct InputInfo {
    pub name: String,
    pub sample_rate: u32,
    pub input_channels: u16,
    pub output_channels: u16,
}

pub fn list_inputs() -> Result<Vec<InputDeviceInfo>> {
    let mut devices: Vec<InputDeviceInfo> = Vec::new();
    for host_id in input_hosts()? {
        let host: cpal::Host = cpal::host_from_id(host_id).context("Cannot open audio host")?;
        for device in host
            .input_devices()
            .context("Cannot enumerate microphone inputs")?
        {
            let name: String = device
                .description()
                .context("Cannot identify microphone")?
                .name()
                .to_owned();
            let id: cpal::DeviceId = device
                .id()
                .context("Cannot get microphone's stable identity")?;
            devices.push(InputDeviceInfo {
                host: host_id.name().into(),
                name,
                device_id: Some(id.to_string()),
            });
        }
    }
    Ok(devices)
}

fn input_hosts() -> Result<Vec<cpal::HostId>> {
    let hosts: Vec<cpal::HostId> = cpal::available_hosts();
    #[cfg(target_os = "linux")]
    {
        let pulse: cpal::HostId = hosts.into_iter().find(|host: &cpal::HostId| -> bool { host.name() == "PulseAudio" })
            .context("Cannot connect to native PulseAudio; start your PulseAudio or PipeWire-Pulse service before recording")?;
        Ok(vec![pulse])
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(hosts)
    }
}

#[cfg(any(target_os = "linux", test))]
fn validate_linux_input_host(host: &str) -> Result<()> {
    if host != "PulseAudio" {
        bail!(
            "This Linux release requires native PulseAudio input identities; the saved {host} microphone pin is unsupported. Deliberately select the microphone again in Settings"
        );
    }
    Ok(())
}

fn default_input_host() -> Result<cpal::Host> {
    #[cfg(target_os = "linux")]
    {
        let host_id: cpal::HostId = input_hosts()?
            .into_iter()
            .next()
            .context("Native PulseAudio is unavailable")?;
        cpal::host_from_id(host_id)
            .context("Cannot connect to native PulseAudio; no ALSA input fallback is used")
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(cpal::default_host())
    }
}

fn resolve_input(config: &Config) -> Result<cpal::Device> {
    resolve_pinned_or_default(config).map_err(input_failure)
}

fn pinned_missing(message: String) -> anyhow::Error {
    ProblemError::new(Problem::InputPinnedMissing, message).into()
}

fn resolve_pinned_or_default(config: &Config) -> Result<cpal::Device> {
    let Some(pin): &Option<crate::config::PinnedInput> = &config.pinned_input else {
        return default_input_host()?
            .default_input_device()
            .ok_or_else(|| -> anyhow::Error {
                ProblemError::new(
                    Problem::InputNone,
                    "No OS default microphone is available; choose an input in Settings",
                )
                .into()
            });
    };
    #[cfg(target_os = "linux")]
    validate_linux_input_host(&pin.host).classify(Problem::InputPinnedMissing)?;
    #[cfg(target_os = "windows")]
    if pin.device_id.is_none() {
        return Err(pinned_missing(format!(
            "Pinned microphone '{}' has no stable Windows device identity; choose it again in Settings",
            pin.name
        )));
    }
    let host_id: cpal::HostId = input_hosts()?
        .into_iter()
        .find(|id: &cpal::HostId| -> bool { id.name() == pin.host })
        .ok_or_else(|| -> anyhow::Error {
            pinned_missing(
                "The pinned audio host is unavailable; choose an input explicitly".to_owned(),
            )
        })?;
    let host: cpal::Host = cpal::host_from_id(host_id)?;
    let mut matches: Vec<cpal::Device> = Vec::new();
    for device in host.input_devices()? {
        let matches_pin: bool = if let Some(id) = &pin.device_id {
            device
                .id()
                .context("Cannot verify microphone identity")?
                .to_string()
                == *id
        } else {
            // Legacy name-only pins are accepted only when unambiguous. New pins always use IDs.
            device.description()?.name() == pin.name
        };
        if matches_pin {
            matches.push(device);
        }
    }
    if matches.len() != 1 {
        return Err(pinned_missing(format!(
            "Pinned microphone '{}' is missing or ambiguous; choose an input explicitly",
            pin.name
        )));
    }
    Ok(matches.remove(0))
}

pub fn inspect_input(config: &Config) -> Result<InputInfo> {
    let device: cpal::Device = resolve_input(config)?;
    let supported: cpal::SupportedStreamConfig = device
        .default_input_config()
        .context("Cannot read microphone operating format")
        .map_err(input_failure)?;
    let route: ChannelRoute = ChannelRoute::new(
        supported.channels(),
        config.channel_mode,
        config.mono_channel,
    )?;
    Ok(InputInfo {
        name: device
            .description()
            .map_err(anyhow::Error::from)
            .map_err(input_failure)?
            .name()
            .into(),
        sample_rate: supported.sample_rate(),
        input_channels: supported.channels(),
        output_channels: route.output_channels(),
    })
}

/// One input as listed for a picker, with its operating format when it can be read.
#[derive(Clone, Debug)]
pub struct InputDetails {
    pub host: String,
    pub name: String,
    pub device_id: String,
    pub is_default: bool,
    pub channels: Option<u16>,
    pub sample_rate: Option<u32>,
}

pub fn list_input_details() -> Result<Vec<InputDetails>> {
    let default_id: Option<String> = default_input_host()
        .ok()
        .and_then(|host: cpal::Host| -> Option<cpal::Device> { host.default_input_device() })
        .and_then(|device: cpal::Device| -> Option<cpal::DeviceId> { device.id().ok() })
        .map(|id: cpal::DeviceId| -> String { id.to_string() });
    let mut inputs: Vec<InputDetails> = Vec::new();
    for host_id in input_hosts().map_err(input_failure)? {
        let host: cpal::Host = cpal::host_from_id(host_id)
            .context("Cannot open audio host")
            .map_err(input_failure)?;
        for device in host
            .input_devices()
            .context("Cannot enumerate microphone inputs")
            .map_err(input_failure)?
        {
            let name: String = device
                .description()
                .context("Cannot identify microphone")
                .map_err(input_failure)?
                .name()
                .to_owned();
            let device_id: String = device
                .id()
                .context("Cannot get microphone's stable identity")
                .map_err(input_failure)?
                .to_string();
            let format: Option<cpal::SupportedStreamConfig> = device.default_input_config().ok();
            inputs.push(InputDetails {
                host: host_id.name().into(),
                is_default: default_id.as_deref() == Some(device_id.as_str()),
                name,
                device_id,
                channels: format
                    .as_ref()
                    .map(|f: &cpal::SupportedStreamConfig| -> u16 { f.channels() }),
                sample_rate: format
                    .as_ref()
                    .map(|f: &cpal::SupportedStreamConfig| -> u32 { f.sample_rate() }),
            });
        }
    }
    Ok(inputs)
}

/// The input the settings select, and why it cannot be used when it cannot.
#[derive(Debug)]
pub struct SelectedInput {
    pub device_id: Option<String>,
    pub name: Option<String>,
    pub channels: Option<u16>,
    pub sample_rate: Option<u32>,
    pub problem: Option<anyhow::Error>,
}

pub fn inspect_selection(config: &Config) -> SelectedInput {
    let mut selected: SelectedInput = SelectedInput {
        device_id: config.pinned_input.as_ref().and_then(
            |pin: &crate::config::PinnedInput| -> Option<String> { pin.device_id.clone() },
        ),
        name: config
            .pinned_input
            .as_ref()
            .map(|pin: &crate::config::PinnedInput| -> String { pin.name.clone() }),
        channels: None,
        sample_rate: None,
        problem: None,
    };
    let device: cpal::Device = match resolve_input(config) {
        Ok(device) => device,
        Err(error) => {
            selected.problem = Some(error);
            return selected;
        }
    };
    if let Ok(id) = device.id() {
        selected.device_id = Some(id.to_string());
    }
    if let Ok(description) = device.description() {
        selected.name = Some(description.name().to_owned());
    }
    match device
        .default_input_config()
        .context("Cannot read microphone operating format")
    {
        Ok(supported) => {
            selected.channels = Some(supported.channels());
            selected.sample_rate = Some(supported.sample_rate());
            selected.problem = ChannelRoute::new(
                supported.channels(),
                config.channel_mode,
                config.mono_channel,
            )
            .err();
        }
        Err(error) => selected.problem = Some(input_failure(error)),
    }
    selected
}

/// The audio host recording would use, and whether it can enumerate devices at all.
pub fn audio_host_status() -> (String, bool) {
    match default_input_host() {
        Ok(host) => (host.id().name().to_owned(), host.devices().is_ok()),
        Err(_) => (
            cpal::available_hosts()
                .first()
                .map(|id: &cpal::HostId| -> String { id.name().to_owned() })
                .unwrap_or_else(|| -> String { "none".to_owned() }),
            false,
        ),
    }
}

#[derive(Debug)]
pub enum RecordingResult {
    Saved {
        path: PathBuf,
        frames: u64,
        sample_rate: u32,
        channels: u16,
    },
    Incomplete {
        path: Option<PathBuf>,
        error: String,
    },
}

/// Why a take ended as Incomplete.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum CaptureFailure {
    /// The input stopped or supplied invalid data, or the take was abandoned.
    Interrupted = 1,
    /// The writer fell behind and captured frames were dropped.
    Overflow = 2,
    /// Writing, checkpointing, padding or promoting the file failed.
    WriteFailed = 3,
    /// Nothing was captured before the take ended.
    NoFrames = 4,
    /// The capture worker disappeared or reported an impossible state.
    Internal = 5,
}

impl CaptureFailure {
    fn encode(self) -> u8 {
        // Explicit u8 discriminants keep the outcome atomic's protocol stable.
        self as u8
    }

    fn decode(code: u8) -> Option<Self> {
        match code {
            1 => Some(Self::Interrupted),
            2 => Some(Self::Overflow),
            3 => Some(Self::WriteFailed),
            4 => Some(Self::NoFrames),
            5 => Some(Self::Internal),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Frame([f32; 2]);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
enum CaptureFault {
    Clear = 0,
    QueueOverflow = 1,
    StreamFailure = 2,
    InvalidSamples = 3,
}

impl CaptureFault {
    fn encode(self) -> u8 {
        // Explicit u8 discriminants preserve the callback's existing atomic protocol.
        self as u8
    }

    fn decode(code: u8) -> std::result::Result<Self, u8> {
        match code {
            0 => Ok(Self::Clear),
            1 => Ok(Self::QueueOverflow),
            2 => Ok(Self::StreamFailure),
            3 => Ok(Self::InvalidSamples),
            unknown => Err(unknown),
        }
    }
}

struct Shared {
    queue: ArrayQueue<Frame>,
    errors: ArrayQueue<cpal::Error>,
    stop: AtomicBool,
    abandoned: AtomicBool,
    fault: AtomicU8,
    captured: AtomicU64,
    level: AtomicU32,
    peak_hold: AtomicU32,
    clipped: AtomicBool,
    closed: AtomicBool,
    outcome: AtomicU8,
    target: Option<u64>,
}

impl Shared {
    fn new(capacity: usize, target: Option<u64>) -> Self {
        Self {
            queue: ArrayQueue::new(capacity),
            errors: ArrayQueue::new(4),
            stop: AtomicBool::new(false),
            abandoned: AtomicBool::new(false),
            fault: AtomicU8::new(CaptureFault::Clear.encode()),
            captured: AtomicU64::new(0),
            level: AtomicU32::new(0),
            peak_hold: AtomicU32::new(0),
            clipped: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            outcome: AtomicU8::new(0),
            target,
        }
    }

    // The callback touches only preallocated queues and atomics. A frame is pushed atomically,
    // so overflow can never leave a half-written stereo frame.
    fn capture<T: Sample + Copy>(
        &self,
        input: &[T],
        input_channels: u16,
        first: usize,
        channels: u16,
    ) -> ()
    where
        f32: FromSample<T>,
    {
        if self.stop.load(Ordering::Acquire)
            || self.fault.load(Ordering::Acquire) != CaptureFault::Clear.encode()
        {
            return;
        }
        if !input.len().is_multiple_of(usize::from(input_channels)) {
            self.fault
                .store(CaptureFault::InvalidSamples.encode(), Ordering::Release);
            return;
        }
        let mut captured: u64 = self.captured.load(Ordering::Relaxed);
        let mut peak: f32 = 0.0_f32;
        for source in input.chunks_exact(usize::from(input_channels)) {
            if self.stop.load(Ordering::Acquire)
                || self.fault.load(Ordering::Acquire) != CaptureFault::Clear.encode()
            {
                break;
            }
            if self
                .target
                .is_some_and(|target: u64| -> bool { captured >= target })
            {
                break;
            }
            let left: f32 = f32::from_sample(source[first]);
            let right: f32 = if channels == 2 {
                f32::from_sample(source[1])
            } else {
                0.0
            };
            if !left.is_finite() || !right.is_finite() {
                self.fault
                    .store(CaptureFault::InvalidSamples.encode(), Ordering::Release);
                break;
            }
            peak = peak.max(left.abs()).max(right.abs());
            if self.queue.push(Frame([left, right])).is_err() {
                self.fault
                    .store(CaptureFault::QueueOverflow.encode(), Ordering::Release);
                break;
            }
            captured += 1;
        }
        self.captured.store(captured, Ordering::Release);
        self.level.store(peak.to_bits(), Ordering::Relaxed);
        // Finite non-negative f32 values order the same as their bit patterns.
        self.peak_hold.fetch_max(peak.to_bits(), Ordering::Relaxed);
        // 0.999 is near full scale (approximately -0.009 dBFS).
        if peak >= 0.999 {
            self.clipped.store(true, Ordering::Relaxed);
        }
    }
}

/// A Send handle; the native stream and WAV writer stay on their owner thread.
pub struct Recording {
    shared: Arc<Shared>,
    result: mpsc::Receiver<RecordingResult>,
    sample_rate: u32,
    channels: u16,
    source: StreamSource,
    finished: bool,
    lost_worker: bool,
}

/// What the opened stream reads from and where its take will be saved.
#[derive(Clone, Debug)]
struct StreamSource {
    input_name: String,
    source_channels: u16,
    take_path: PathBuf,
}

type CaptureStartup = Result<(Arc<Shared>, u32, u16, StreamSource)>;

impl Recording {
    /// Opens the input before returning. Call on a startup worker to keep the UI responsive.
    /// Count-in belongs to the UI and must elapse before calling this function.
    pub fn start(config: &Config) -> Result<Self> {
        Self::start_with_tap(config, None)
    }

    /// As `start`, and offers each drained block to `tap` for live transcription.
    pub fn start_with_tap(config: &Config, tap: Option<crate::transcript::Tap>) -> Result<Self> {
        config.validate()?;
        let config: Config = config.clone();
        let (init_tx, init_rx): (
            mpsc::SyncSender<CaptureStartup>,
            mpsc::Receiver<CaptureStartup>,
        ) = mpsc::sync_channel(1);
        let (result_tx, result): (
            mpsc::Sender<RecordingResult>,
            mpsc::Receiver<RecordingResult>,
        ) = mpsc::channel();
        // This worker is deliberately detached; the result channel confirms file completion.
        let _: thread::JoinHandle<()> = thread::Builder::new()
            .name("onetake-capture".into())
            .spawn(move || -> () {
                match prepare(&config) {
                    Ok((stream, writer, shared, rate, channels, source)) => {
                        if init_tx
                            .send(Ok((Arc::clone(&shared), rate, channels, source)))
                            .is_err()
                        {
                            shared.abandoned.store(true, Ordering::Release);
                            shared.stop.store(true, Ordering::Release);
                        }
                        let outcome: RecordingResult =
                            write_capture(stream, writer, &shared, rate, channels, tap);
                        // A dropped receiver means the UI is gone; the file is already finalized.
                        let _ = result_tx.send(outcome);
                    }
                    Err(error) => {
                        // Startup failures have no recipient after the startup caller disappears.
                        let _ = init_tx.send(Err(error));
                    }
                }
            })
            .context("Cannot start capture worker")?;
        let (shared, sample_rate, channels, source): (Arc<Shared>, u32, u16, StreamSource) =
            init_rx
                .recv()
                .context("Capture worker stopped during startup")??;
        Ok(Self {
            shared,
            result,
            sample_rate,
            channels,
            source,
            finished: false,
            lost_worker: false,
        })
    }

    pub fn stop(&mut self) -> () {
        self.shared.stop.store(true, Ordering::Release);
    }
    pub fn interrupt(&mut self) -> () {
        self.shared.abandoned.store(true, Ordering::Release);
        self.shared.stop.store(true, Ordering::Release);
    }
    pub fn level(&self) -> f32 {
        f32::from_bits(self.shared.level.load(Ordering::Relaxed))
    }
    pub fn clipped(&self) -> bool {
        self.shared.clipped.load(Ordering::Relaxed)
    }
    pub fn frames(&self) -> u64 {
        self.shared.captured.load(Ordering::Acquire)
    }
    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }
    pub fn channels(&self) -> u16 {
        self.channels
    }
    /// The opened input's name.
    pub fn input_name(&self) -> &str {
        &self.source.input_name
    }
    /// Channels the input stream delivers, before routing to the file.
    pub fn source_channels(&self) -> u16 {
        self.source.source_channels
    }
    /// The reserved take's final `.wav` path.
    pub fn take_path(&self) -> &std::path::Path {
        &self.source.take_path
    }
    /// The highest peak since the previous call; each call starts a new window.
    pub fn take_peak(&self) -> f32 {
        f32::from_bits(self.shared.peak_hold.swap(0, Ordering::Relaxed))
    }
    /// True once the input stream is closed, so `frames` is final.
    pub fn capture_closed(&self) -> bool {
        self.shared.closed.load(Ordering::Acquire)
    }
    /// Why the take ended Incomplete, once `poll` has returned that result.
    pub fn failure(&self) -> Option<CaptureFailure> {
        if self.lost_worker {
            return Some(CaptureFailure::Internal);
        }
        CaptureFailure::decode(self.shared.outcome.load(Ordering::Acquire))
    }
    pub fn poll(&mut self) -> Option<RecordingResult> {
        if self.finished {
            return None;
        }
        match self.result.try_recv() {
            Ok(result) => {
                self.finished = true;
                Some(result)
            }
            Err(mpsc::TryRecvError::Empty) => None,
            Err(mpsc::TryRecvError::Disconnected) => {
                self.finished = true;
                self.lost_worker = true;
                Some(RecordingResult::Incomplete { path: None, error: "Capture worker stopped unexpectedly; inspect the output folder for a partial WAV".into() })
            }
        }
    }
}

impl Drop for Recording {
    fn drop(&mut self) -> () {
        if !self.finished {
            self.shared.abandoned.store(true, Ordering::Release);
            self.shared.stop.store(true, Ordering::Release);
        }
    }
}

type Prepared = (
    cpal::Stream,
    TakeWriter,
    Arc<Shared>,
    u32,
    u16,
    StreamSource,
);

fn prepare(config: &Config) -> Result<Prepared> {
    crate::platform::ensure_microphone_permission().classify(Problem::InputPermission)?;
    let device: cpal::Device = resolve_input(config)?;
    let supported: cpal::SupportedStreamConfig = device
        .default_input_config()
        .context("Cannot read microphone operating format")
        .map_err(input_failure)?;
    let rate: u32 = supported.sample_rate();
    let route: ChannelRoute = ChannelRoute::new(
        supported.channels(),
        config.channel_mode,
        config.mono_channel,
    )?;
    let channels: u16 = route.output_channels();
    let target: Option<u64> = if config.timer_enabled {
        Some(target_frames(&config.timer_seconds, rate)?)
    } else {
        None
    };
    // Two seconds of frame capacity, allocated before input starts.
    let shared: Arc<Shared> = Arc::new(Shared::new(
        usize::try_from(rate)?
            .checked_mul(2)
            .context("Input rate exceeds queue capacity")?,
        target,
    ));
    let input_name: String = device
        .description()
        .map_err(anyhow::Error::from)
        .map_err(input_failure)?
        .name()
        .to_owned();
    let stream_config: cpal::StreamConfig = supported.config();
    #[cfg(target_os = "windows")]
    let stream_config: cpal::StreamConfig = if device
        .id()
        .map_err(anyhow::Error::from)
        .map_err(input_failure)?
        .host()
        .name()
        == "WASAPI"
    {
        wasapi_capture_buffer(stream_config)
    } else {
        stream_config
    };
    let first: usize = if config.channel_mode == ChannelMode::Mono {
        usize::from(config.mono_channel - 1)
    } else {
        0
    };
    macro_rules! open {
        ($ty:ty) => {
            open_stream::<$ty>(&device, stream_config, Arc::clone(&shared), first, channels)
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
        format => bail!("Microphone sample format {format} is unsupported"),
    }
    .context("Cannot open the selected microphone; check its connection and microphone permissions")
    .map_err(input_failure)?;
    let directory: &std::path::Path =
        config
            .output_directory
            .as_deref()
            .ok_or_else(|| -> ProblemError {
                ProblemError::new(
                    Problem::DestinationUnset,
                    "Confirm an output directory before recording",
                )
            })?;
    let writer: TakeWriter = TakeWriter::create(directory, &config.session_name()?, rate, channels)
        .classify(Problem::WriteFailed)?;
    if let Err(error) = stream.play() {
        let problem: Problem = if error.kind() == cpal::ErrorKind::PermissionDenied {
            Problem::InputPermission
        } else {
            Problem::InputOpenFailed
        };
        let path: PathBuf = writer.partial_path().to_owned();
        let salvage: Result<PathBuf> = writer.incomplete();
        return Err(ProblemError::new(
            problem,
            format!(
                "Cannot start microphone: {error}. Partial: {}. Recovery: {}",
                path.display(),
                salvage
                    .map(|_: PathBuf| -> String { "header finalized".to_owned() })
                    .unwrap_or_else(|e: anyhow::Error| -> String { e.to_string() })
            ),
        )
        .into());
    }
    let source: StreamSource = StreamSource {
        input_name,
        source_channels: supported.channels(),
        take_path: writer.completed_path().to_owned(),
    };
    Ok((stream, writer, shared, rate, channels, source))
}

/// WASAPI's default asks for the smallest endpoint ring. Retain the native format
/// and engine callback period, but allow 100 ms of scheduling headroom before
/// unread capture packets are overwritten. This is capacity, not an input delay.
#[cfg(any(target_os = "windows", test))]
fn wasapi_capture_buffer(mut config: cpal::StreamConfig) -> cpal::StreamConfig {
    config.buffer_size = cpal::BufferSize::Fixed(config.sample_rate.div_ceil(10));
    config
}

fn open_stream<T: SizedSample + Copy>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    shared: Arc<Shared>,
    first: usize,
    channels: u16,
) -> Result<cpal::Stream>
where
    f32: FromSample<T>,
{
    let errors: Arc<Shared> = Arc::clone(&shared);
    Ok(device.build_input_stream::<T, _, _>(
        config,
        move |data: &[T], _: &cpal::InputCallbackInfo| -> () {
            shared.capture(data, config.channels, first, channels)
        },
        move |error: cpal::Error| -> () {
            // The fault flag stays authoritative if this bounded diagnostic queue is full.
            let _ = errors.errors.push(error);
            errors
                .fault
                .store(CaptureFault::StreamFailure.encode(), Ordering::Release);
        },
        None,
    )?)
}

fn drain(
    writer: &mut TakeWriter,
    shared: &Shared,
    rate: u32,
    channels: u16,
    tap: Option<&crate::transcript::Tap>,
) -> Result<()> {
    let mut samples: [f32; 2048] = [0.0_f32; 2048];
    loop {
        let mut used: usize = 0;
        while used + usize::from(channels) <= samples.len() {
            let Some(frame): Option<Frame> = shared.queue.pop() else {
                break;
            };
            samples[used] = frame.0[0];
            if channels == 2 {
                samples[used + 1] = frame.0[1];
            }
            used += usize::from(channels);
        }
        if used == 0 {
            return Ok(());
        }
        writer.write_interleaved(&samples[..used])?;
        // The copy comes after the write and never waits, so it cannot cost the take a frame.
        if let Some(tap) = tap {
            tap.offer(rate, &samples[..used], channels);
        }
    }
}

fn write_capture(
    stream: cpal::Stream,
    mut writer: TakeWriter,
    shared: &Shared,
    rate: u32,
    channels: u16,
    tap: Option<crate::transcript::Tap>,
) -> RecordingResult {
    let mut checkpoint: Instant = Instant::now();
    let mut failure: Option<(CaptureFailure, String)> = None;
    loop {
        if let Err(error) = drain(&mut writer, shared, rate, channels, tap.as_ref()) {
            failure = Some((CaptureFailure::WriteFailed, error.to_string()));
            break;
        }
        if checkpoint.elapsed() >= Duration::from_millis(500) {
            if let Err(error) = writer.checkpoint() {
                failure = Some((CaptureFailure::WriteFailed, error.to_string()));
                break;
            }
            checkpoint = Instant::now();
        }
        if shared.stop.load(Ordering::Acquire)
            || shared.fault.load(Ordering::Acquire) != CaptureFault::Clear.encode()
            || shared
                .target
                .is_some_and(|t: u64| -> bool { shared.captured.load(Ordering::Acquire) >= t })
        {
            break;
        }
        thread::sleep(Duration::from_millis(2));
    }
    // Stop callbacks completely before the final drain. Otherwise the tail could arrive after
    // the queue looked empty, causing lost frames or incorrect manual-stop padding.
    drop(stream);
    shared.closed.store(true, Ordering::Release);
    // The tail drained during finalization still reaches the transcriber; then the copy closes.
    let result: RecordingResult =
        finalize_capture(writer, shared, rate, channels, failure, tap.as_ref());
    drop(tap);
    result
}

fn interrupted() -> (CaptureFailure, String) {
    (
        CaptureFailure::Interrupted,
        "Recording was interrupted before saving completed".into(),
    )
}

fn finalize_capture(
    writer: TakeWriter,
    shared: &Shared,
    rate: u32,
    channels: u16,
    failure: Option<(CaptureFailure, String)>,
    tap: Option<&crate::transcript::Tap>,
) -> RecordingResult {
    let (result, outcome): (RecordingResult, Option<CaptureFailure>) =
        finalize_take(writer, shared, rate, channels, failure, tap);
    shared
        .outcome
        .store(outcome.map_or(0, CaptureFailure::encode), Ordering::Release);
    result
}

fn finalize_take(
    mut writer: TakeWriter,
    shared: &Shared,
    rate: u32,
    channels: u16,
    mut failure: Option<(CaptureFailure, String)>,
    tap: Option<&crate::transcript::Tap>,
) -> (RecordingResult, Option<CaptureFailure>) {
    if failure.is_none() {
        failure = drain(&mut writer, shared, rate, channels, tap).err().map(
            |e: anyhow::Error| -> (CaptureFailure, String) {
                (CaptureFailure::WriteFailed, e.to_string())
            },
        );
    }
    if failure.is_none() {
        let fault: std::result::Result<CaptureFault, u8> =
            CaptureFault::decode(shared.fault.load(Ordering::Acquire));
        failure = match fault {
            Ok(CaptureFault::QueueOverflow) => Some((
                CaptureFailure::Overflow,
                "Audio queue overflowed; some input frames were lost".into(),
            )),
            Ok(CaptureFault::StreamFailure) => Some((
                CaptureFailure::Interrupted,
                shared
                    .errors
                    .pop()
                    .map(|e: cpal::Error| -> String { format!("Microphone stream failed: {e}") })
                    .unwrap_or_else(|| -> String { "Microphone stream failed".into() }),
            )),
            Ok(CaptureFault::InvalidSamples) => Some((
                CaptureFailure::Interrupted,
                "Microphone supplied invalid sample frames".into(),
            )),
            Ok(CaptureFault::Clear) => None,
            Err(code) => Some((
                CaptureFailure::Internal,
                format!("Internal capture fault encoding {code} is invalid"),
            )),
        };
    }
    if failure.is_none() && shared.abandoned.load(Ordering::Acquire) {
        failure = Some(interrupted());
    }
    if failure.is_none() && writer.frames() == 0 {
        failure = Some((
            CaptureFailure::NoFrames,
            "No audio frames were captured".into(),
        ));
    }
    if failure.is_none()
        && let Some(target) = shared.target
    {
        let silence: [f32; 2048] = [0.0_f32; 2048];
        while writer.frames() < target {
            if shared.abandoned.load(Ordering::Acquire) {
                failure = Some(interrupted());
                break;
            }
            let frames: u64 =
                (target - writer.frames()).min((silence.len() / usize::from(channels)) as u64);
            if let Err(error) =
                writer.write_interleaved(&silence[..frames as usize * usize::from(channels)])
            {
                failure = Some((CaptureFailure::WriteFailed, error.to_string()));
                break;
            }
        }
    }
    if failure.is_none() && shared.abandoned.load(Ordering::Acquire) {
        failure = Some(interrupted());
    }
    let partial: PathBuf = writer.partial_path().to_owned();
    if let Some((kind, mut error)) = failure {
        if let Err(salvage) = writer.incomplete() {
            error.push_str(&format!("; partial-header recovery failed: {salvage}"));
        }
        (
            RecordingResult::Incomplete {
                path: Some(partial),
                error,
            },
            Some(kind),
        )
    } else {
        let frames: u64 = writer.frames();
        match writer.finish() {
            Ok(path) => (
                RecordingResult::Saved {
                    path,
                    frames,
                    sample_rate: rate,
                    channels,
                },
                None,
            ),
            Err(error) => (
                RecordingResult::Incomplete {
                    path: Some(partial),
                    error: error.to_string(),
                },
                Some(CaptureFailure::WriteFailed),
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_pins_require_a_native_pulse_identity_without_alias_fallback() -> () {
        assert!(validate_linux_input_host("PulseAudio").is_ok());
        for host in ["ALSA", "PipeWire", "JACK", ""] {
            let error: String = validate_linux_input_host(host).unwrap_err().to_string();
            assert!(error.contains("Deliberately select"));
            assert!(error.contains("PulseAudio"));
        }
    }

    #[test]
    fn wasapi_headroom_preserves_the_native_rate_and_channel_topology() -> () {
        for (rate, frames) in [(44_100, 4_410), (48_000, 4_800), (11_025, 1_103)] {
            let original: cpal::StreamConfig = cpal::StreamConfig {
                channels: 4,
                sample_rate: rate,
                buffer_size: cpal::BufferSize::Default,
            };
            let buffered: cpal::StreamConfig = wasapi_capture_buffer(original);
            assert_eq!(buffered.sample_rate, rate);
            assert_eq!(buffered.channels, 4);
            assert_eq!(buffered.buffer_size, cpal::BufferSize::Fixed(frames));
        }
    }

    #[test]
    fn callback_selects_one_physical_channel_and_exact_target() -> () {
        let state: Shared = Shared::new(16, Some(2));
        state.capture(
            &[
                0.1_f32, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 0.2, 0.3,
            ],
            4,
            1,
            1,
        );
        assert_eq!(state.captured.load(Ordering::Relaxed), 2);
        assert_eq!(state.queue.pop().unwrap().0, [0.2, 0.0]);
        assert_eq!(state.queue.pop().unwrap().0, [0.6, 0.0]);
        assert!(state.queue.is_empty());
    }

    #[test]
    fn stereo_overflow_and_bad_data_fail_without_partial_frames() -> () {
        let state: Shared = Shared::new(1, None);
        state.capture(&[0.2_f32, 0.3, 0.4, 0.5], 2, 0, 2);
        assert_eq!(state.fault.load(Ordering::Relaxed), 1);
        assert_eq!(state.captured.load(Ordering::Relaxed), 1);
        assert_eq!(state.queue.pop().unwrap().0, [0.2, 0.3]);
        let bad: Shared = Shared::new(10, None);
        bad.capture(&[f32::NAN], 1, 0, 1);
        assert_eq!(bad.fault.load(Ordering::Relaxed), 3);
        assert!(bad.queue.is_empty());
        let truncated: Shared = Shared::new(10, None);
        truncated.capture(&[1_f32], 2, 0, 2);
        assert_eq!(truncated.fault.load(Ordering::Relaxed), 3);
    }

    #[test]
    fn peak_hold_keeps_the_window_maximum_until_taken() -> () {
        let state: Shared = Shared::new(16, None);
        state.capture(&[0.5_f32, -0.25], 1, 0, 1);
        state.capture(&[0.125_f32], 1, 0, 1);
        assert_eq!(f32::from_bits(state.level.load(Ordering::Relaxed)), 0.125);
        assert_eq!(
            f32::from_bits(state.peak_hold.swap(0, Ordering::Relaxed)),
            0.5
        );
        assert_eq!(state.peak_hold.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn incomplete_outcomes_are_typed() -> () {
        let dir: tempfile::TempDir = tempfile::tempdir().unwrap();
        let empty: Shared = Shared::new(16, None);
        let writer: TakeWriter = TakeWriter::create(dir.path(), "none", 48_000, 1).unwrap();
        finalize_capture(writer, &empty, 48_000, 1, None, None);
        assert_eq!(
            CaptureFailure::decode(empty.outcome.load(Ordering::Relaxed)),
            Some(CaptureFailure::NoFrames)
        );
        let overflow: Shared = Shared::new(1, None);
        overflow.capture(&[0.1_f32, 0.2], 1, 0, 1);
        let writer: TakeWriter = TakeWriter::create(dir.path(), "over", 48_000, 1).unwrap();
        finalize_capture(writer, &overflow, 48_000, 1, None, None);
        assert_eq!(
            CaptureFailure::decode(overflow.outcome.load(Ordering::Relaxed)),
            Some(CaptureFailure::Overflow)
        );
        let saved: Shared = Shared::new(4, None);
        saved.capture(&[0.1_f32], 1, 0, 1);
        let writer: TakeWriter = TakeWriter::create(dir.path(), "kept", 48_000, 1).unwrap();
        assert!(matches!(
            finalize_capture(writer, &saved, 48_000, 1, None, None),
            RecordingResult::Saved { .. }
        ));
        assert_eq!(
            CaptureFailure::decode(saved.outcome.load(Ordering::Relaxed)),
            None
        );
    }

    #[test]
    fn manual_stop_accepts_no_further_frames_and_clip_latches() -> () {
        let state: Shared = Shared::new(10, None);
        state.capture(&[0.999_f32], 1, 0, 1);
        assert!(state.clipped.load(Ordering::Relaxed));
        state.stop.store(true, Ordering::Release);
        state.capture(&[0.5_f32], 1, 0, 1);
        assert_eq!(state.captured.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn manual_early_stop_pads_only_timed_valid_capture() -> () {
        let dir: tempfile::TempDir = tempfile::tempdir().unwrap();
        let timed: Shared = Shared::new(16, Some(5));
        timed.capture(&[0.25_f32, -0.25], 1, 0, 1);
        timed.stop.store(true, Ordering::Release);
        let writer: TakeWriter = TakeWriter::create(dir.path(), "timed", 48_000, 1).unwrap();
        let RecordingResult::Saved { path, frames, .. }: RecordingResult =
            finalize_capture(writer, &timed, 48_000, 1, None, None)
        else {
            panic!("expected saved timed take");
        };
        assert_eq!(frames, 5);
        let mut reader: hound::WavReader<std::io::BufReader<std::fs::File>> =
            hound::WavReader::open(path).unwrap();
        let data: Vec<i32> = reader.samples::<i32>().collect::<Result<_, _>>().unwrap();
        assert_eq!(data.len(), 5);
        assert_ne!(data[0], 0);
        assert_eq!(&data[2..], &[0, 0, 0]);
        let untimed: Shared = Shared::new(16, None);
        untimed.capture(&[0.25_f32, -0.25], 1, 0, 1);
        let writer: TakeWriter = TakeWriter::create(dir.path(), "untimed", 44_100, 1).unwrap();
        let RecordingResult::Saved {
            frames,
            sample_rate,
            ..
        }: RecordingResult = finalize_capture(writer, &untimed, 44_100, 1, None, None)
        else {
            panic!("expected saved untimed take");
        };
        assert_eq!((frames, sample_rate), (2, 44_100));
    }

    #[test]
    fn callback_failure_never_pads_and_zero_capture_is_incomplete() -> () {
        let dir: tempfile::TempDir = tempfile::tempdir().unwrap();
        let state: Shared = Shared::new(16, Some(100));
        state.capture(&[0.25_f32, -0.25], 1, 0, 1);
        state
            .fault
            .store(CaptureFault::StreamFailure.encode(), Ordering::Release);
        let writer: TakeWriter = TakeWriter::create(dir.path(), "failed", 48_000, 1).unwrap();
        let RecordingResult::Incomplete {
            path: Some(path), ..
        }: RecordingResult = finalize_capture(writer, &state, 48_000, 1, None, None)
        else {
            panic!("failure must remain incomplete");
        };
        assert!(path.to_string_lossy().ends_with(".partial.wav"));
        assert_eq!(hound::WavReader::open(path).unwrap().duration(), 2);
        let empty: Shared = Shared::new(16, Some(100));
        let writer: TakeWriter = TakeWriter::create(dir.path(), "empty", 48_000, 1).unwrap();
        assert!(matches!(
            finalize_capture(writer, &empty, 48_000, 1, None, None),
            RecordingResult::Incomplete { .. }
        ));
    }
}
