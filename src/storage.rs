use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use chrono::Local;
use fs2::FileExt;

use crate::config::{validate_destination, validate_session_name};

const HEADER_LENGTH: u64 = 44;
const MAX_DATA_LENGTH: u64 = u32::MAX as u64 - 37;

pub struct TakeWriter {
    file: File,
    partial: PathBuf,
    completed: PathBuf,
    sample_rate: u32,
    channels: u16,
    samples_written: u64,
    failure: Option<String>,
}

impl TakeWriter {
    pub fn create(
        directory: &Path,
        session: &str,
        sample_rate: u32,
        channels: u16,
    ) -> Result<Self> {
        Self::create_at(
            directory,
            session,
            sample_rate,
            channels,
            &Local::now().format("%m%d%y%H%M").to_string(),
        )
    }

    fn create_at(
        directory: &Path,
        session: &str,
        sample_rate: u32,
        channels: u16,
        minute: &str,
    ) -> Result<Self> {
        validate_session_name(session)?;
        validate_destination(directory)?;
        if sample_rate == 0
            || !matches!(channels, 1 | 2)
            || sample_rate.checked_mul(u32::from(channels) * 3).is_none()
        {
            bail!("WAV requires a valid sample rate and one or two output channels");
        }
        for counter in 1_u64.. {
            let stem: String = format!("{session}-{minute}-{counter}");
            let completed: PathBuf = directory.join(format!("{stem}.wav"));
            let partial: PathBuf = directory.join(format!("{stem}.partial.wav"));
            if completed.try_exists()? || transcript_taken(directory, &stem)? {
                continue;
            }
            let mut file: File = match OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(&partial)
            {
                Ok(file) => file,
                Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
                Err(error) => {
                    return Err(error).with_context(|| -> String {
                        format!("Cannot reserve take in {}", directory.display())
                    });
                }
            };
            FileExt::try_lock_exclusive(&file).with_context(|| -> String {
                format!("Cannot lock incomplete take {}", partial.display())
            })?;
            // The partial name acts as the reservation for both possible suffixes.
            if completed.try_exists()? {
                drop(file);
                fs::remove_file(&partial)?;
                continue;
            }
            file.write_all(&header(sample_rate, channels, 0))
                .with_context(|| -> String {
                    format!("Cannot initialize incomplete take {}", partial.display())
                })?;
            file.sync_all().with_context(|| -> String {
                format!("Cannot flush incomplete take {}", partial.display())
            })?;
            return Ok(Self {
                file,
                partial,
                completed,
                sample_rate,
                channels,
                samples_written: 0,
                failure: None,
            });
        }
        bail!("No available take counter")
    }

    pub fn write_interleaved(&mut self, samples: &[f32]) -> Result<()> {
        let result: Result<()> = self.write_samples(samples);
        if let Err(error) = &result {
            self.failure = Some(format!("{error:#}"));
        }
        result.with_context(|| -> String {
            format!("Incomplete take preserved at {}", self.partial.display())
        })
    }

    fn write_samples(&mut self, samples: &[f32]) -> Result<()> {
        if let Some(failure) = &self.failure {
            bail!("Writer has failed: {failure}");
        }
        if !samples.len().is_multiple_of(usize::from(self.channels)) {
            bail!("Audio data ended in an incomplete sample frame");
        }
        if samples
            .iter()
            .any(|sample: &f32| -> bool { !sample.is_finite() })
        {
            bail!("Input contains invalid non-finite audio samples");
        }
        let new_samples: u64 = self
            .samples_written
            .checked_add(samples.len() as u64)
            .context("WAV is too large")?;
        if new_samples.checked_mul(3).context("WAV is too large")? > MAX_DATA_LENGTH {
            bail!("Take exceeds the PCM WAV size limit");
        }
        let mut bytes: Vec<u8> = Vec::with_capacity(samples.len() * 3);
        for &sample in samples {
            // Positive and negative full scale map to their respective PCM24 limits.
            let quantized: i32 = (f64::from(sample.clamp(-1.0, 1.0)) * 8_388_608.0)
                .round()
                .clamp(-8_388_608.0, 8_388_607.0) as i32;
            bytes.extend_from_slice(&quantized.to_le_bytes()[..3]);
        }
        self.file
            .write_all(&bytes)
            .context("Cannot write captured audio")?;
        self.samples_written = new_samples;
        Ok(())
    }

    pub fn checkpoint(&mut self) -> Result<()> {
        let result: Result<()> = self.checkpoint_inner();
        if let Err(error) = &result {
            self.failure = Some(format!("{error:#}"));
        }
        result.with_context(|| -> String {
            format!("Incomplete take preserved at {}", self.partial.display())
        })
    }

    fn checkpoint_inner(&mut self) -> Result<()> {
        self.file.seek(SeekFrom::Start(0))?;
        self.file.write_all(&header(
            self.sample_rate,
            self.channels,
            self.samples_written * 3,
        ))?;
        self.file.seek(SeekFrom::End(0))?;
        self.file
            .sync_all()
            .context("Cannot flush captured audio")?;
        Ok(())
    }

    pub fn frames(&self) -> u64 {
        self.samples_written / u64::from(self.channels)
    }
    pub fn partial_path(&self) -> &Path {
        &self.partial
    }
    /// The name the take will have once it is complete.
    pub fn completed_path(&self) -> &Path {
        &self.completed
    }

    pub fn finish(mut self) -> Result<PathBuf> {
        if let Some(failure) = &self.failure {
            bail!(
                "Cannot complete failed recording: {failure}. Incomplete take: {}",
                self.partial.display()
            );
        }
        self.checkpoint()?;
        if !(self.samples_written * 3).is_multiple_of(2) {
            self.file.write_all(&[0]).with_context(|| -> String {
                format!(
                    "Cannot finish WAV alignment; incomplete take: {}",
                    self.partial.display()
                )
            })?;
            self.file
                .seek(SeekFrom::Start(4))
                .with_context(|| -> String {
                    format!(
                        "Cannot finalize WAV header; incomplete take: {}",
                        self.partial.display()
                    )
                })?;
            self.file
                .write_all(&(37 + self.samples_written as u32 * 3).to_le_bytes())
                .with_context(|| -> String {
                    format!(
                        "Cannot finalize WAV header; incomplete take: {}",
                        self.partial.display()
                    )
                })?;
            self.file.sync_all().with_context(|| -> String {
                format!(
                    "Cannot flush WAV alignment; incomplete take: {}",
                    self.partial.display()
                )
            })?;
        }
        promote_without_replace(&self.partial, &self.completed).with_context(|| -> String {
            format!(
                "Cannot finalize take; incomplete audio remains at {}",
                self.partial.display()
            )
        })?;
        Ok(self.completed)
    }

    pub fn incomplete(mut self) -> Result<PathBuf> {
        // Derive the salvageable size from disk, including a partially completed write.
        repair_file(&mut self.file).with_context(|| -> String {
            format!(
                "Cannot repair incomplete take {}; original audio remains in place",
                self.partial.display()
            )
        })?;
        Ok(self.partial)
    }
}

/// The file name the next take in this folder would get this minute, without reserving it.
pub fn next_take_name(directory: &Path, session: &str) -> Result<String> {
    validate_session_name(session)?;
    let minute: String = Local::now().format("%m%d%y%H%M").to_string();
    for counter in 1_u64.. {
        let stem: String = format!("{session}-{minute}-{counter}");
        let completed: String = format!("{stem}.wav");
        if directory.join(&completed).try_exists()?
            || directory.join(format!("{stem}.partial.wav")).try_exists()?
            || transcript_taken(directory, &stem)?
        {
            continue;
        }
        return Ok(completed);
    }
    bail!("No available take counter")
}

/// Whether a file already has the name of this stem's transcript (`.txt`, `.words.json`): a take
/// is never given a name whose transcript files it would not own (src/transcript/sidecars.rs).
fn transcript_taken(directory: &Path, stem: &str) -> std::io::Result<bool> {
    Ok(directory.join(format!("{stem}.txt")).try_exists()?
        || directory.join(format!("{stem}.words.json")).try_exists()?)
}

/// Renames a file, failing instead of replacing an existing destination.
pub fn rename_without_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    promote_without_replace(from, to)
}

fn header(sample_rate: u32, channels: u16, data_length: u64) -> [u8; 44] {
    let mut bytes: [u8; 44] = [0_u8; 44];
    bytes[..4].copy_from_slice(b"RIFF");
    bytes[4..8].copy_from_slice(&(36 + data_length as u32).to_le_bytes());
    bytes[8..12].copy_from_slice(b"WAVE");
    bytes[12..16].copy_from_slice(b"fmt ");
    bytes[16..20].copy_from_slice(&16_u32.to_le_bytes());
    bytes[20..22].copy_from_slice(&1_u16.to_le_bytes());
    bytes[22..24].copy_from_slice(&channels.to_le_bytes());
    bytes[24..28].copy_from_slice(&sample_rate.to_le_bytes());
    bytes[28..32].copy_from_slice(&(sample_rate * u32::from(channels) * 3).to_le_bytes());
    bytes[32..34].copy_from_slice(&(channels * 3).to_le_bytes());
    bytes[34..36].copy_from_slice(&24_u16.to_le_bytes());
    bytes[36..40].copy_from_slice(b"data");
    bytes[40..44].copy_from_slice(&(data_length as u32).to_le_bytes());
    bytes
}

#[cfg(windows)]
#[allow(unsafe_code)] // Win32 supplies the required non-replacing, write-through rename.
fn promote_without_replace(partial: &Path, completed: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }
    let from: Vec<u16> = partial.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = completed.as_os_str().encode_wide().chain(Some(0)).collect();
    // WRITE_THROUGH without REPLACE_EXISTING: an existing destination is an error.
    // SAFETY: both buffers are live, NUL-terminated UTF-16 paths, read synchronously
    // through const pointers. The system ABI matches Win32; ownership stays with Rust.
    let result: i32 = unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0x8) };
    if result == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn promote_without_replace(partial: &Path, completed: &Path) -> std::io::Result<()> {
    promote_unix_in_stages(|stage: PromotionStage| -> std::io::Result<()> {
        match stage {
            PromotionStage::Publish => fs::hard_link(partial, completed),
            PromotionStage::SyncDirectory => {
                let directory: &Path = completed.parent().ok_or_else(|| -> std::io::Error {
                    std::io::Error::new(ErrorKind::InvalidInput, "Take has no output directory")
                })?;
                File::open(directory)?.sync_all()
            }
            PromotionStage::RemovePartial => fs::remove_file(partial),
        }
    })
}

#[cfg(any(not(windows), test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PromotionStage {
    Publish,
    SyncDirectory,
    RemovePartial,
}

#[cfg(any(not(windows), test))]
fn promote_unix_in_stages(
    mut operation: impl FnMut(PromotionStage) -> std::io::Result<()>,
) -> std::io::Result<()> {
    operation(PromotionStage::Publish)?;
    // Persist the completed name while its partial alias still provides recovery on error.
    operation(PromotionStage::SyncDirectory)?;
    // No fallible operation follows unlink: an error must always retain the partial path.
    // A crash may resurrect this alias, but cannot remove the already-synced completed name.
    operation(PromotionStage::RemovePartial)
}

#[derive(Debug)]
pub struct RecoveryReport {
    pub path: PathBuf,
    pub status: RecoveryStatus,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RecoveryStatus {
    Repaired,
    Active,
    Unrecoverable(String),
}

pub fn recover_partials(directory: &Path) -> Result<Vec<RecoveryReport>> {
    let mut reports: Vec<RecoveryReport> = Vec::new();
    for entry in fs::read_dir(directory).with_context(|| -> String {
        format!("Cannot inspect incomplete takes in {}", directory.display())
    })? {
        let entry: fs::DirEntry = entry?;
        if !entry.file_type()?.is_file() || !is_owned_partial(&entry.file_name().to_string_lossy())
        {
            continue;
        }
        let path: PathBuf = entry.path();
        let status: RecoveryStatus = recover_partial(&path);
        reports.push(RecoveryReport { path, status });
    }
    reports.sort_by(
        |a: &RecoveryReport, b: &RecoveryReport| -> std::cmp::Ordering { a.path.cmp(&b.path) },
    );
    Ok(reports)
}

fn is_owned_partial(name: &str) -> bool {
    let Some(stem): Option<&str> = name.strip_suffix(".partial.wav") else {
        return false;
    };
    let mut parts: std::str::RSplitN<'_, char> = stem.rsplitn(3, '-');
    let counter: &str = parts.next().unwrap_or_default();
    let minute: &str = parts.next().unwrap_or_default();
    let session: &str = parts.next().unwrap_or_default();
    counter
        .parse::<u64>()
        .is_ok_and(|counter: u64| -> bool { counter > 0 })
        && minute.len() == 10
        && minute.bytes().all(|b: u8| -> bool { b.is_ascii_digit() })
        && validate_session_name(session).is_ok()
}

fn recover_partial(path: &Path) -> RecoveryStatus {
    let result: Result<RecoveryStatus> = (|| -> Result<RecoveryStatus> {
        let mut file: File = OpenOptions::new().read(true).write(true).open(path)?;
        match FileExt::try_lock_exclusive(&file) {
            Ok(()) => {}
            Err(error)
                if error.kind() == ErrorKind::WouldBlock
                    || error.raw_os_error() == fs2::lock_contended_error().raw_os_error() =>
            {
                return Ok(RecoveryStatus::Active);
            }
            Err(error) => return Err(error).context("Cannot lock incomplete take"),
        }
        repair_file(&mut file)?;
        Ok(RecoveryStatus::Repaired)
    })();
    match result {
        Ok(status) => status,
        Err(error) => RecoveryStatus::Unrecoverable(format!("{error:#}")),
    }
}

fn repair_file(file: &mut File) -> Result<()> {
    let mut bytes: [u8; 44] = [0_u8; 44];
    file.seek(SeekFrom::Start(0))?;
    file.read_exact(&mut bytes)
        .context("Incomplete WAV header cannot be identified safely")?;
    let channels: u16 = u16::from_le_bytes([bytes[22], bytes[23]]);
    let sample_rate: u32 = u32::from_le_bytes(bytes[24..28].try_into()?);
    let byte_rate: u32 = u32::from_le_bytes(bytes[28..32].try_into()?);
    let block_align: u16 = u16::from_le_bytes([bytes[32], bytes[33]]);
    if &bytes[..4] != b"RIFF"
        || &bytes[8..16] != b"WAVEfmt "
        || bytes[16..22] != [16, 0, 0, 0, 1, 0]
        || bytes[34..40] != [24, 0, b'd', b'a', b't', b'a']
        || !matches!(channels, 1 | 2)
        || sample_rate == 0
        || block_align != channels * 3
        || sample_rate.checked_mul(u32::from(channels) * 3) != Some(byte_rate)
    {
        bail!("Unrecognized WAV format; original file was left untouched");
    }
    let available: u64 = file
        .metadata()?
        .len()
        .checked_sub(HEADER_LENGTH)
        .context("Incomplete WAV is too short")?;
    let data_length: u64 = available / u64::from(block_align) * u64::from(block_align);
    if data_length > MAX_DATA_LENGTH {
        bail!("Incomplete WAV exceeds its size limit; original file was left untouched");
    }
    let padding: u64 = data_length % 2;
    if padding != 0 && available == data_length {
        file.seek(SeekFrom::End(0))?;
        file.write_all(&[0])?;
    }
    // Only update length fields; retain all audio bytes, even a trailing broken frame.
    file.seek(SeekFrom::Start(4))?;
    file.write_all(&(36 + (data_length + padding) as u32).to_le_bytes())?;
    file.seek(SeekFrom::Start(40))?;
    file.write_all(&(data_length as u32).to_le_bytes())?;
    file.sync_all()
        .context("Cannot flush repaired incomplete WAV")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    const MINUTE: &str = "1022261321";

    #[test]
    fn pcm24_preserves_rate_channels_and_full_scale() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let mut writer: TakeWriter =
            TakeWriter::create_at(temp.path(), "session", 44_100, 2, MINUTE).unwrap();
        writer.write_interleaved(&[-1.0, 1.0, 0.0, 0.5]).unwrap();
        assert_eq!(writer.frames(), 2);
        let path: PathBuf = writer.finish().unwrap();
        assert_eq!(path.file_name().unwrap(), "session-1022261321-1.wav");
        let mut reader: hound::WavReader<std::io::BufReader<std::fs::File>> =
            hound::WavReader::open(&path).unwrap();
        assert_eq!(reader.spec().sample_rate, 44_100);
        assert_eq!(reader.spec().channels, 2);
        assert_eq!(reader.spec().bits_per_sample, 24);
        assert_eq!(
            reader
                .samples::<i32>()
                .map(|sample: std::result::Result<i32, hound::Error>| -> i32 { sample.unwrap() })
                .collect::<Vec<_>>(),
            [-8_388_608, 8_388_607, 0, 4_194_304]
        );
    }

    #[test]
    fn next_take_name_skips_both_suffixes_without_reserving() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let first: String = next_take_name(temp.path(), "session").unwrap();
        assert!(first.starts_with("session-") && first.ends_with("-1.wav"));
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 0);
        let stem: &str = first.strip_suffix("-1.wav").unwrap();
        fs::write(temp.path().join(&first), b"taken").unwrap();
        fs::write(temp.path().join(format!("{stem}-2.partial.wav")), b"crash").unwrap();
        assert_eq!(
            next_take_name(temp.path(), "session").unwrap(),
            format!("{stem}-3.wav")
        );
        assert!(next_take_name(temp.path(), "bad/name").is_err());
    }

    #[test]
    fn a_take_never_gets_a_name_whose_transcript_files_exist() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("session-1022261321-1.txt"), b"notes").unwrap();
        fs::write(temp.path().join("session-1022261321-2.words.json"), b"{}").unwrap();
        let writer: TakeWriter =
            TakeWriter::create_at(temp.path(), "session", 48_000, 1, MINUTE).unwrap();
        assert!(
            writer
                .partial_path()
                .ends_with("session-1022261321-3.partial.wav")
        );
    }

    #[test]
    fn rename_without_replace_refuses_an_existing_destination() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let from: PathBuf = temp.path().join("from");
        let to: PathBuf = temp.path().join("to");
        fs::write(&from, b"moving").unwrap();
        fs::write(&to, b"keep").unwrap();
        assert!(rename_without_replace(&from, &to).is_err());
        assert_eq!(fs::read(&to).unwrap(), b"keep");
        fs::remove_file(&to).unwrap();
        rename_without_replace(&from, &to).unwrap();
        assert_eq!(fs::read(&to).unwrap(), b"moving");
        assert!(!from.exists());
    }

    #[test]
    fn odd_mono_payload_has_a_riff_padding_byte() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let mut writer: TakeWriter =
            TakeWriter::create_at(temp.path(), "session", 48_000, 1, MINUTE).unwrap();
        writer.write_interleaved(&[0.25]).unwrap();
        let path: PathBuf = writer.finish().unwrap();
        let bytes: Vec<u8> = fs::read(&path).unwrap();
        assert_eq!(bytes.len(), 48);
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 40);
        assert_eq!(u32::from_le_bytes(bytes[40..44].try_into().unwrap()), 3);
        assert_eq!(hound::WavReader::open(path).unwrap().duration(), 1);
    }

    #[test]
    fn checkpoints_do_not_add_frames_or_interrupt_following_writes() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let mut writer: TakeWriter =
            TakeWriter::create_at(temp.path(), "session", 48_000, 1, MINUTE).unwrap();
        writer.write_interleaved(&[0.25]).unwrap();
        writer.checkpoint().unwrap();
        writer.write_interleaved(&[-0.5, 0.75]).unwrap();
        writer.checkpoint().unwrap();
        let path: PathBuf = writer.finish().unwrap();
        let mut reader: hound::WavReader<std::io::BufReader<std::fs::File>> =
            hound::WavReader::open(path).unwrap();
        assert_eq!(reader.duration(), 3);
        assert_eq!(
            reader
                .samples::<i32>()
                .map(|sample: std::result::Result<i32, hound::Error>| -> i32 { sample.unwrap() })
                .collect::<Vec<_>>(),
            [2_097_152, -4_194_304, 6_291_456]
        );
    }

    #[test]
    fn counter_skips_both_suffixes_and_never_replaces_final() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("session-1022261321-1.wav"), b"existing").unwrap();
        fs::write(
            temp.path().join("session-1022261321-2.partial.wav"),
            b"incomplete",
        )
        .unwrap();
        let mut writer: TakeWriter =
            TakeWriter::create_at(temp.path(), "session", 48_000, 1, MINUTE).unwrap();
        assert!(
            writer
                .partial_path()
                .ends_with("session-1022261321-3.partial.wav")
        );
        writer.write_interleaved(&[0.25]).unwrap();
        let partial: PathBuf = writer.partial_path().to_owned();
        let completed: PathBuf = temp.path().join("session-1022261321-3.wav");
        fs::write(&completed, b"external race").unwrap();
        assert!(writer.finish().is_err());
        assert_eq!(fs::read(completed).unwrap(), b"external race");
        assert!(partial.exists());
        assert_eq!(
            fs::read(temp.path().join("session-1022261321-1.wav")).unwrap(),
            b"existing"
        );
    }

    #[test]
    fn simultaneous_reservations_are_unique() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let barrier: Arc<Barrier> = Arc::new(Barrier::new(8));
        let threads: Vec<std::thread::JoinHandle<PathBuf>> = (0..8)
            .map(|_: i32| -> std::thread::JoinHandle<PathBuf> {
                let directory: PathBuf = temp.path().to_owned();
                let barrier: Arc<Barrier> = Arc::clone(&barrier);
                std::thread::spawn(move || -> PathBuf {
                    barrier.wait();
                    TakeWriter::create_at(&directory, "same", 48_000, 1, MINUTE)
                        .unwrap()
                        .finish()
                        .unwrap()
                })
            })
            .collect();
        let mut paths: Vec<PathBuf> = threads
            .into_iter()
            .map(|t: std::thread::JoinHandle<PathBuf>| -> PathBuf { t.join().unwrap() })
            .collect();
        paths.sort();
        paths.dedup();
        assert_eq!(paths.len(), 8);
    }

    #[test]
    fn unix_promotion_failure_at_every_stage_preserves_a_real_partial_path() -> () {
        for failed_stage in [
            PromotionStage::Publish,
            PromotionStage::SyncDirectory,
            PromotionStage::RemovePartial,
        ] {
            let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
            let partial: PathBuf = temp.path().join("session-1022261321-1.partial.wav");
            let completed: PathBuf = temp.path().join("session-1022261321-1.wav");
            fs::write(&partial, b"preserved audio").unwrap();
            let mut stages: Vec<PromotionStage> = Vec::new();
            let result: std::io::Result<()> =
                promote_unix_in_stages(|stage: PromotionStage| -> std::io::Result<()> {
                    stages.push(stage);
                    if stage == failed_stage {
                        return Err(std::io::Error::other("injected filesystem failure"));
                    }
                    match stage {
                        PromotionStage::Publish => fs::hard_link(&partial, &completed),
                        PromotionStage::SyncDirectory => Ok(()),
                        PromotionStage::RemovePartial => fs::remove_file(&partial),
                    }
                });
            assert!(result.is_err(), "{failed_stage:?}");
            assert_eq!(stages.last(), Some(&failed_stage));
            assert!(
                partial.exists(),
                "{failed_stage:?} must retain the reported path"
            );
            assert_eq!(fs::read(&partial).unwrap(), b"preserved audio");
            if completed.exists() {
                assert_eq!(fs::read(&completed).unwrap(), b"preserved audio");
            }
        }
    }

    #[test]
    fn unix_promotion_syncs_completed_name_before_removing_partial() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let partial: PathBuf = temp.path().join("session-1022261321-1.partial.wav");
        let completed: PathBuf = temp.path().join("session-1022261321-1.wav");
        fs::write(&partial, b"completed audio").unwrap();
        promote_unix_in_stages(|stage: PromotionStage| -> std::io::Result<()> {
            match stage {
                PromotionStage::Publish => fs::hard_link(&partial, &completed),
                PromotionStage::SyncDirectory => {
                    assert!(partial.exists());
                    assert_eq!(fs::read(&completed).unwrap(), b"completed audio");
                    Ok(())
                }
                PromotionStage::RemovePartial => fs::remove_file(&partial),
            }
        })
        .unwrap();
        assert!(!partial.exists());
        assert_eq!(fs::read(&completed).unwrap(), b"completed audio");
    }

    #[test]
    fn recovery_skips_active_writer_and_repairs_crash_header() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let mut writer: TakeWriter =
            TakeWriter::create_at(temp.path(), "session", 48_000, 1, MINUTE).unwrap();
        writer.write_interleaved(&[0.25, -0.5, 0.0]).unwrap();
        let partial: PathBuf = writer.partial_path().to_owned();
        assert_eq!(
            recover_partials(temp.path()).unwrap()[0].status,
            RecoveryStatus::Active
        );
        drop(writer);
        assert_eq!(hound::WavReader::open(&partial).unwrap().duration(), 0);
        assert_eq!(
            recover_partials(temp.path()).unwrap()[0].status,
            RecoveryStatus::Repaired
        );
        assert_eq!(hound::WavReader::open(&partial).unwrap().duration(), 3);
        assert!(partial.exists());
    }

    #[test]
    fn invalid_input_cannot_be_reported_complete_or_padded() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let mut writer: TakeWriter =
            TakeWriter::create_at(temp.path(), "session", 48_000, 2, MINUTE).unwrap();
        writer.write_interleaved(&[0.25, 0.5]).unwrap();
        let partial: PathBuf = writer.partial_path().to_owned();
        assert!(writer.write_interleaved(&[1.0]).is_err());
        assert!(writer.finish().is_err());
        assert_eq!(
            recover_partials(temp.path()).unwrap()[0].status,
            RecoveryStatus::Repaired
        );
        assert_eq!(hound::WavReader::open(&partial).unwrap().duration(), 1);
        let mut next: TakeWriter =
            TakeWriter::create_at(temp.path(), "session", 48_000, 1, MINUTE).unwrap();
        assert!(next.write_interleaved(&[f32::NAN]).is_err());
        assert!(next.finish().is_err());
    }

    #[test]
    fn failed_disk_checkpoint_latches_failure_and_preserves_audio() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let mut writer: TakeWriter =
            TakeWriter::create_at(temp.path(), "session", 48_000, 2, MINUTE).unwrap();
        writer.write_interleaved(&[0.25, -0.25, 0.5, -0.5]).unwrap();
        let partial: PathBuf = writer.partial_path().to_owned();
        // Replace the writable handle with a read-only one to exercise a real OS write error.
        writer.file = File::open(&partial).unwrap();
        let original: Vec<u8> = fs::read(&partial).unwrap();
        let error: anyhow::Error = writer.checkpoint().unwrap_err();
        assert!(format!("{error:#}").contains(&partial.display().to_string()));
        assert!(writer.write_interleaved(&[0.75, -0.75]).is_err());
        assert!(writer.finish().is_err());
        assert_eq!(fs::read(&partial).unwrap(), original);
        assert!(!temp.path().join("session-1022261321-1.wav").exists());
        assert_eq!(
            recover_partials(temp.path()).unwrap()[0].status,
            RecoveryStatus::Repaired
        );
        assert_eq!(hound::WavReader::open(&partial).unwrap().duration(), 2);
        assert_eq!(&fs::read(&partial).unwrap()[44..], &original[44..]);
    }

    #[cfg(windows)]
    #[test]
    fn read_only_partial_recovery_retains_original_file() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let mut writer: TakeWriter =
            TakeWriter::create_at(temp.path(), "session", 44_100, 1, MINUTE).unwrap();
        writer.write_interleaved(&[0.25, -0.5]).unwrap();
        let partial: PathBuf = writer.partial_path().to_owned();
        drop(writer);
        let original: Vec<u8> = fs::read(&partial).unwrap();
        let original_permissions: fs::Permissions = fs::metadata(&partial).unwrap().permissions();
        let mut read_only: fs::Permissions = original_permissions.clone();
        read_only.set_readonly(true);
        fs::set_permissions(&partial, read_only).unwrap();
        let reports: Result<Vec<RecoveryReport>> = recover_partials(temp.path());
        let retained: std::io::Result<Vec<u8>> = fs::read(&partial);
        fs::set_permissions(&partial, original_permissions).unwrap();
        let reports: Vec<RecoveryReport> = reports.unwrap();
        assert_eq!(reports.len(), 1);
        assert!(matches!(
            reports[0].status,
            RecoveryStatus::Unrecoverable(_)
        ));
        assert_eq!(retained.unwrap(), original);
        assert!(partial.exists());
    }

    #[test]
    fn corrupt_and_unowned_files_are_untouched() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let corrupt: PathBuf = temp.path().join("session-1022261321-1.partial.wav");
        fs::write(&corrupt, b"do not alter").unwrap();
        fs::write(temp.path().join("unowned.partial.wav"), b"user file").unwrap();
        let reports: Vec<RecoveryReport> = recover_partials(temp.path()).unwrap();
        assert_eq!(reports.len(), 1);
        assert!(matches!(
            reports[0].status,
            RecoveryStatus::Unrecoverable(_)
        ));
        assert_eq!(fs::read(corrupt).unwrap(), b"do not alter");
    }

    #[test]
    fn recovery_keeps_torn_audio_tail_but_exposes_only_complete_frames() -> () {
        let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
        let mut writer: TakeWriter =
            TakeWriter::create_at(temp.path(), "session", 44_100, 2, MINUTE).unwrap();
        writer.write_interleaved(&[0.25, -0.25]).unwrap();
        let path: PathBuf = writer.partial_path().to_owned();
        drop(writer);
        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(&[0x11, 0x22])
            .unwrap();
        let original_audio: Vec<u8> = fs::read(&path).unwrap()[44..].to_vec();
        assert_eq!(
            recover_partials(temp.path()).unwrap()[0].status,
            RecoveryStatus::Repaired
        );
        assert_eq!(&fs::read(&path).unwrap()[44..], &original_audio);
        assert_eq!(hound::WavReader::open(path).unwrap().duration(), 1);
    }
}
