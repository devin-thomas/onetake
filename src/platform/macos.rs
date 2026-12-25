// Narrow native adapter exception; ownership/ABI decisions are maintained privately.
#![allow(unsafe_code)]

use std::path::Path;
use std::sync::mpsc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use block2::RcBlock;
use objc2::rc::{AutoreleasePool, Retained, autoreleasepool};
use objc2::runtime::{AnyObject, Bool, Sel};
use objc2::{DefinedClass, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{NSApplication, NSMenu, NSMenuItem};
use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeAudio};
use objc2_foundation::{
    MainThreadMarker, NSBundle, NSObject, NSObjectProtocol, NSString, ns_string,
};
use trash::macos::{DeleteMethod, TrashContextExtMacos};

const PERMISSION_WAIT: Duration = Duration::from_secs(60);

fn already_authorized(status: AVAuthorizationStatus) -> Result<bool> {
    match status {
        AVAuthorizationStatus::Authorized => Ok(true),
        AVAuthorizationStatus::NotDetermined => Ok(false),
        AVAuthorizationStatus::Denied => bail!(
            "Microphone access is denied. Enable OneTake in System Settings > Privacy & Security > Microphone, then retry Record."
        ),
        AVAuthorizationStatus::Restricted => bail!(
            "Microphone access is restricted by macOS policy. Check your device restrictions or contact its administrator."
        ),
        _ => bail!("macOS returned an unknown microphone permission status: {status:?}"),
    }
}

/// Called by the capture worker before opening an input stream or reserving a WAV.
pub(super) fn ensure_microphone_permission() -> Result<()> {
    autoreleasepool(|_pool: AutoreleasePool<'_>| -> Result<()> {
        // SAFETY: On supported macOS versions this framework-owned immutable NSString
        // is valid for process lifetime; None is handled without dereferencing it.
        let media_type: &NSString =
            unsafe { AVMediaTypeAudio }.context("macOS audio permission API is unavailable")?;
        // SAFETY: The media type is AVFoundation's audio constant. This class method
        // is thread-safe and returns a value; it retains no borrowed Rust memory.
        let status: AVAuthorizationStatus =
            unsafe { AVCaptureDevice::authorizationStatusForMediaType(media_type) };
        if already_authorized(status)? {
            return Ok(());
        }

        let usage: Option<Retained<AnyObject>> = NSBundle::mainBundle()
            .objectForInfoDictionaryKey(ns_string!("NSMicrophoneUsageDescription"));
        if !usage
            .as_ref()
            .and_then(|value: &Retained<AnyObject>| -> Option<&NSString> {
                value.downcast_ref::<NSString>()
            })
            .is_some_and(|description: &NSString| -> bool { !description.is_empty() })
        {
            bail!(
                "Microphone permission needs the packaged OneTake.app with its usage description. Launch OneTake.app from Finder, then retry Record."
            );
        }

        let (sender, receiver): (mpsc::Sender<bool>, mpsc::Receiver<bool>) = mpsc::channel();
        let completion: RcBlock<dyn Fn(Bool) -> ()> = RcBlock::new(move |granted: Bool| -> () {
            // A response arriving after a timeout is deliberately ignored; Retry checks OS state again.
            let _ = sender.send(granted.as_bool());
        });
        // SAFETY: The bundle has a nonempty usage description and the audio constant
        // is valid. AVFoundation copies this BOOL block for asynchronous execution;
        // its owned Sender remains valid even when this worker's bounded wait ends.
        unsafe {
            AVCaptureDevice::requestAccessForMediaType_completionHandler(media_type, &completion);
        }
        match receiver.recv_timeout(PERMISSION_WAIT) {
            Ok(true) => Ok(()),
            Ok(false) => bail!(
                "Microphone access was not granted. Enable OneTake in System Settings > Privacy & Security > Microphone, then retry Record."
            ),
            Err(mpsc::RecvTimeoutError::Timeout) => bail!(
                "Waiting for macOS microphone permission timed out. Respond to OneTake's permission prompt, then retry Record."
            ),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                bail!("macOS did not return a microphone permission result. Retry Record.")
            }
        }
    })
}

pub(super) fn recycle_file(path: &Path) -> Result<()> {
    autoreleasepool(|_pool: AutoreleasePool<'_>| -> Result<()> {
        let mut trash: trash::TrashContext = trash::TrashContext::default();
        // Finder automation adds an unrelated permission prompt and can hang a locked session.
        trash.set_delete_method(DeleteMethod::NsFileManager);
        trash
            .delete(path)
            .context("macOS could not move the take to Trash")
    })
}

define_class!(
    // SAFETY: NSObject has no additional subclass initialization requirements.
    // The macro owns/destroys the Rust ivars, and MainThreadOnly enforces affinity.
    #[unsafe(super = NSObject)]
    #[thread_kind = MainThreadOnly]
    #[ivars = Box<dyn Fn() -> ()>]
    struct OneTakeQuitTarget;

    // SAFETY: NSObjectProtocol adds no invariants beyond the NSObject superclass.
    unsafe impl NSObjectProtocol for OneTakeQuitTarget {}

    impl OneTakeQuitTarget {
        #[unsafe(method(requestOneTakeQuit:))]
        // SAFETY: AppKit actions take one optional object sender and return void.
        fn request_quit(&self, _sender: Option<&AnyObject>) -> () {
            // objc2 emits C-unwind methods. A Rust programming defect must not unwind
            // through AppKit, and catching it does not establish safe recorder recovery.
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> () { (self.ivars())() })).is_err() {
                eprintln!("Unexpected panic in native Quit callback; aborting OneTake");
                std::process::abort();
            }
        }
    }
);

pub(crate) struct QuitHandler {
    item: Retained<NSMenuItem>,
    _target: Retained<OneTakeQuitTarget>,
    original_target: Option<Retained<AnyObject>>,
    original_action: Option<Sel>,
}

impl Drop for QuitHandler {
    fn drop(&mut self) -> () {
        // SAFETY: MainThreadOnly retained fields prevent this guard from moving to
        // another thread. Both original values were read together from this item;
        // restore them before releasing the weakly referenced command target.
        unsafe {
            self.item.setTarget(self.original_target.as_deref());
            self.item.setAction(self.original_action);
        }
    }
}

fn quit_item(menu: &NSMenu) -> Option<Retained<NSMenuItem>> {
    for item in menu.itemArray() {
        // Also recognize the stock Cmd-Q item if a backend uses its own action selector.
        if item.action() == Some(sel!(terminate:)) || item.keyEquivalent().to_string() == "q" {
            return Some(item);
        }
        if let Some(submenu) = item.submenu()
            && let Some(item) = quit_item(&submenu)
        {
            return Some(item);
        }
    }
    None
}

/// Route the existing native Quit menu and Cmd-Q through the recorder's close policy.
pub(crate) fn install_quit_handler(
    callback: impl Fn() -> () + 'static,
) -> Result<Option<QuitHandler>> {
    let main_thread: MainThreadMarker =
        MainThreadMarker::new().context("Quit handler must run on the main thread")?;
    let Some(menu): Option<Retained<NSMenu>> =
        NSApplication::sharedApplication(main_thread).mainMenu()
    else {
        return Ok(None);
    };
    let Some(item): Option<Retained<NSMenuItem>> = quit_item(&menu) else {
        return Ok(None);
    };
    let target: objc2::rc::PartialInit<OneTakeQuitTarget> =
        OneTakeQuitTarget::alloc(main_thread).set_ivars(Box::new(callback));
    // SAFETY: The newly allocated NSObject subclass has initialized Rust ivars;
    // NSObject init consumes this uninitialized object and returns its owned instance.
    let target: Retained<OneTakeQuitTarget> = unsafe { msg_send![super(target), init] };
    let handler: QuitHandler = QuitHandler {
        original_target: item.target(),
        original_action: item.action(),
        item,
        _target: target,
    };
    // SAFETY: The target implements exactly this one-object action selector and
    // is retained by the returned guard for as long as the weak menu target is set.
    unsafe {
        handler.item.setTarget(Some(&handler._target));
        handler.item.setAction(Some(sel!(requestOneTakeQuit:)));
    }
    Ok(Some(handler))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn microphone_denial_and_restriction_never_look_authorized() -> () {
        assert!(already_authorized(AVAuthorizationStatus::Authorized).unwrap());
        assert!(!already_authorized(AVAuthorizationStatus::NotDetermined).unwrap());
        let denied: String = already_authorized(AVAuthorizationStatus::Denied)
            .unwrap_err()
            .to_string();
        assert!(denied.contains("denied") && denied.contains("System Settings"));
        let restricted: String = already_authorized(AVAuthorizationStatus::Restricted)
            .unwrap_err()
            .to_string();
        assert!(restricted.contains("restricted"));
        assert!(already_authorized(AVAuthorizationStatus(99)).is_err());
    }
}
