use anyhow::{Context, Result, bail};
use std::path::{Path, PathBuf};

use crate::problem::{Classify, Problem, ProblemError};
use std::process::Command;

#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "macos")]
pub(crate) use macos::{QuitHandler, install_quit_handler};

pub fn ensure_microphone_permission() -> Result<()> {
    #[cfg(target_os = "macos")]
    return macos::ensure_microphone_permission();
    #[cfg(not(target_os = "macos"))]
    Ok(())
}

pub fn config_path() -> Result<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let home: std::ffi::OsString =
            std::env::var_os("HOME").context("Cannot locate your home directory")?;
        let directory: PathBuf = PathBuf::from(home).join("Library/Application Support/OneTake");
        std::fs::create_dir_all(&directory).context("Cannot create OneTake settings directory")?;
        Ok(directory.join("config.yaml"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let executable: PathBuf =
            std::env::current_exe().context("Cannot locate OneTake executable")?;
        let parent: &Path = executable
            .parent()
            .context("Executable has no parent directory")?;
        Ok(parent.join("config.yaml"))
    }
}

pub fn validate_directory(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() {
        return Err(ProblemError::new(
            Problem::DestinationMissing,
            "Choose an absolute output directory",
        )
        .into());
    }
    let directory: PathBuf = match dunce::canonicalize(path) {
        Ok(directory) => directory,
        Err(error) => {
            let problem: Problem = if error.kind() == std::io::ErrorKind::NotFound {
                Problem::DestinationMissing
            } else {
                Problem::DestinationUnwritable
            };
            let error: anyhow::Error = anyhow::Error::new(error).context(format!(
                "Output directory is unavailable: {}",
                path.display()
            ));
            return Err(ProblemError::wrap(problem, error).into());
        }
    };
    if !directory.is_dir() {
        return Err(ProblemError::new(
            Problem::DestinationMissing,
            format!("Output destination is not a directory: {}", path.display()),
        )
        .into());
    }
    let probe: tempfile::NamedTempFile = tempfile::Builder::new()
        .prefix(".onetake-write-check-")
        .tempfile_in(&directory)
        .with_context(|| -> String {
            format!("Output directory is not writable: {}", path.display())
        })
        .classify(Problem::DestinationUnwritable)?;
    probe
        .as_file()
        .sync_all()
        .context("Cannot flush output directory write check")
        .classify(Problem::DestinationUnwritable)?;
    probe
        .close()
        .context("Cannot remove output directory write check")
        .classify(Problem::DestinationUnwritable)?;
    Ok(directory)
}

/// Launch the OS viewer. Success confirms process creation, not viewer completion.
pub fn open_path(path: &Path) -> Result<()> {
    if !path.exists() {
        bail!("Location is unavailable: {}", path.display());
    }
    #[cfg(target_os = "windows")]
    let mut command: Command = {
        let mut command: Command = if path.is_file()
            && path
                .extension()
                .is_some_and(|ext: &std::ffi::OsStr| -> bool { ext == "yaml" })
        {
            Command::new("notepad.exe")
        } else {
            Command::new("explorer.exe")
        };
        command.arg(path);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command: Command = {
        let mut command: Command = Command::new("open");
        if path.is_file()
            && path
                .extension()
                .is_some_and(|ext: &std::ffi::OsStr| -> bool { ext == "yaml" })
        {
            command.arg("-e");
        }
        command.arg(path);
        command
    };
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let mut command: Command = {
        if std::env::var_os("WSL_DISTRO_NAME").is_some() {
            let translated: std::process::Output = Command::new("wslpath")
                .arg("-w")
                .arg(path)
                .output()
                .context("Cannot translate this WSL location for Windows")?;
            if !translated.status.success() {
                bail!(
                    "Cannot translate this WSL location: {}",
                    String::from_utf8_lossy(&translated.stderr).trim()
                );
            }
            let windows_path: String = String::from_utf8(translated.stdout)
                .context("WSL returned a location that is not UTF-8")?;
            let windows_path: &str = windows_path.trim_end_matches(['\r', '\n']);
            if windows_path.is_empty() {
                bail!("WSL returned an empty location");
            }
            let executable: &str = if path.is_file()
                && path
                    .extension()
                    .is_some_and(|ext: &std::ffi::OsStr| -> bool { ext == "yaml" })
            {
                "notepad.exe"
            } else {
                "explorer.exe"
            };
            let mut command: Command = Command::new(executable);
            command.arg(windows_path);
            command
        } else {
            let mut command: Command = Command::new("xdg-open");
            command.arg(path);
            command
        }
    };
    // Native viewers belong to the user's desktop after launch; dropping Child does not stop them.
    let _viewer: std::process::Child = command
        .spawn()
        .with_context(|| -> String { format!("Cannot open {}", path.display()) })?;
    Ok(())
}

pub fn trash_file(path: &Path) -> Result<()> {
    let metadata: std::fs::Metadata = std::fs::symlink_metadata(path)
        .with_context(|| -> String { format!("Cannot find saved take: {}", path.display()) })?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        bail!("Only a saved audio file can be moved to the Recycle Bin");
    }
    recycle_file(path).with_context(|| -> String {
        format!(
            "Cannot move take to the Recycle Bin. The file has been retained: {}",
            path.display()
        )
    })?;
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn recycle_file(path: &Path) -> Result<()> {
    trash::delete(path)?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn recycle_file(path: &Path) -> Result<()> {
    macos::recycle_file(path)
}

#[cfg(windows)]
#[allow(unsafe_code)] // This adapter owns Win32's COM apartment and shell-item pointer contracts.
fn recycle_file(path: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::System::Com::{
        CLSCTX_ALL, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
    };
    use windows::Win32::UI::Shell::{
        FOF_NO_UI, FOF_WANTNUKEWARNING, FOFX_EARLYFAILURE, FOFX_RECYCLEONDELETE, FileOperation,
        IFileOperation, IShellItem, SHCreateItemFromParsingName,
    };
    use windows::core::PCWSTR;

    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) -> () {
            // SAFETY: this guard exists only after successful initialization on this same thread.
            unsafe { CoUninitialize() };
        }
    }

    let path: PathBuf = dunce::canonicalize(path).context("Cannot resolve saved take")?;
    let name: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: COM stays initialized on this thread until the guard drops. Typed interfaces
    // retain their objects, and the owned, NUL-terminated UTF-16 name lives through every call.
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .context("Cannot initialize Windows Recycle Bin")?;
        let _apartment: Apartment = Apartment;
        let operation: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL)?;
        // Explicit recycling is stronger than the legacy best-effort ALLOWUNDO flag.
        operation.SetOperationFlags(
            FOF_NO_UI | FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE | FOF_WANTNUKEWARNING,
        )?;
        let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(name.as_ptr()), None)?;
        operation.DeleteItem(&item, None)?;
        operation.PerformOperations()?;
        if operation.GetAnyOperationsAborted()?.as_bool() {
            bail!("Windows could not recycle this take");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_destination_is_not_created_or_replaced() -> () {
        let root: tempfile::TempDir = tempfile::tempdir().unwrap();
        let missing: PathBuf = root.path().join("missing");
        let error: anyhow::Error = validate_directory(&missing).unwrap_err();
        assert_eq!(
            crate::problem::problem_of(&error),
            Some(Problem::DestinationMissing)
        );
        assert!(!missing.exists());
        let file: PathBuf = root.path().join("file.txt");
        std::fs::write(&file, b"not a folder").unwrap();
        assert_eq!(
            crate::problem::problem_of(&validate_directory(&file).unwrap_err()),
            Some(Problem::DestinationMissing)
        );
    }

    #[test]
    fn writable_directory_probe_leaves_no_files() -> () {
        let root: tempfile::TempDir = tempfile::tempdir().unwrap();
        assert!(validate_directory(root.path()).is_ok());
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[test]
    fn trash_rejects_directories_without_touching_them() -> () {
        let root: tempfile::TempDir = tempfile::tempdir().unwrap();
        let evidence: PathBuf = root.path().join("keep.txt");
        std::fs::write(&evidence, b"retained").unwrap();
        assert!(trash_file(root.path()).is_err());
        assert_eq!(std::fs::read(&evidence).unwrap(), b"retained");
    }

    #[cfg(windows)]
    #[test]
    fn recycle_failure_retains_locked_file_and_reports_error() -> () {
        use std::os::windows::fs::OpenOptionsExt;
        let root: tempfile::TempDir = tempfile::tempdir().unwrap();
        let path: PathBuf = root.path().join("locked.wav");
        std::fs::write(&path, b"retain this take").unwrap();
        let _lock: std::fs::File = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&path)
            .unwrap();
        assert!(trash_file(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"retain this take");
    }
}
