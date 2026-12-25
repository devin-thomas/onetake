// The stand-in for the desktop shell. It implements DesktopBridge in a plain browser so the page,
// the headless audit and the screenshot script can reach every state without Electron or the
// tool. It is loaded only when `window.desktop` is absent (src/desktop.ts), as its own chunk.
//
// The parts every stand-in needs (call log, menu hook, storage, timers, address options) come
// from @uppercut-labs/electron-bridge-test-double; this file holds OneTake's fixtures.
//
// The scenario comes from the address's fragment, so every state can be opened directly:
//
//   #fixture=default
//   #fixture=record-failed-CAPTURE_INTERRUPTED&platform=macos
//
// Fixtures. A take in the stand-in follows the tool's stages (docs/TOOL-CONTRACT.md): preparing,
// the count-in when it is above 0, opening (80 ms), recording with a level every 33 ms, finalizing
// (120 ms) and saved. An untimed take runs until Stop; a timed one ends at its length.
//
//   default              settings ok, the folder "Takes", the system default microphone (stereo
//                        possible), mono, timer off at 5.25 s, no count-in
//   first-run            no settings file yet; "Use this folder" confirms "OneTake"
//   first-run-refused    as first-run, and confirming the folder is refused (DESTINATION_UNWRITABLE)
//   broken               the settings file is not valid; after Open settings file, Reload finds it fixed
//   loading              nothing cached and the settings take 2.5 s to arrive
//   count-in             a 3 second count-in
//   opening-slow         opening the microphone takes 900 ms
//   timed                the timer is on at 3 seconds
//   clipped              the take reaches full scale
//   stalled              the recorder stops sending levels 0.6 s into the take
//   stereo               the take is stereo
//   mono-input           the only microphone has one channel
//   recovery             a crash left a take that was repaired and one that could not be
//   dense                a 200-character take name, a very long microphone name, a 20,000-character cue
//   launch               launched with a cue, a 30 second timer for this launch, and record
//   unwritable           every change to the settings is refused (CONFIG_UNWRITABLE)
//   inputs-failed        the list of microphones cannot be read
//   damaged[-<CODE>]     the tool did not answer at launch (TOOL_NOT_FOUND unless a code is named)
//   tool-check-failed    the window opens before the tool's first check (tool 'checking', the last
//                        settings cached), and the settings then answer broken with TOOL_NOT_FOUND
//   folder-<CODE>        the folder has a problem: DESTINATION_UNSET, DESTINATION_MISSING,
//                        DESTINATION_UNWRITABLE
//   input-<CODE>         the microphone has a problem: INPUT_NONE, INPUT_PINNED_MISSING (Use the
//                        system default fixes it), INPUT_CHANNEL_INVALID, INPUT_OPEN_FAILED,
//                        INPUT_PERMISSION
//   session-invalid      the custom take name cannot be a file name (SESSION_INVALID)
//   record-failed-<CODE> a take fails with this code. CAPTURE_INTERRUPTED, CAPTURE_OVERFLOW and
//                        WRITE_FAILED fail 0.6 s into the take with the audio so far kept;
//                        WRITE_FAILED-NONE keeps nothing; every other code (USAGE, INTERNAL, TOOL_*, ...) fails
//                        before capture
//   play-failed          playing a take fails (PLAYBACK_FAILED)
//   play-missing         the take is gone when it is played (TAKE_MISSING)
//   trash-failed         the Recycle Bin refuses the take (TRASH_FAILED)
//   trash-missing        the take is gone when it is moved (TAKE_MISSING)
//   folder-gone          opening the folder finds it gone (DESTINATION_MISSING)
//   transcript           live words arrive about three a second while a take records, and the
//                        saved take has them as its text
//
// Every fixture above has both speech models installed. These have them missing:
//
//   models-missing       neither is installed (1.4 GB); a download takes about 1.2 s and succeeds
//   models-damaged       the second-pass model is damaged (705 MB to download again)
//   models-slow          as models-missing, and the download takes 40 s (with still=1 it stops a
//                        third of the way, after 1 s), so its progress can be seen and cancelled
//   models-failed-<CODE> as models-missing, and the download fails 0.3 s in with this code:
//                        DOWNLOAD_FAILED, DOWNLOAD_MISMATCH, MODELS_NO_SPACE, MODELS_UNWRITABLE,
//                        MODELS_BUSY
//
// Options, added with `&`:
//
//   platform=windows|macos|linux   what bootstrap() reports (default windows)
//   hold=<ms>                      every call after bootstrap answers <ms> later; a call that
//                                  returns nothing runs <ms> later; `window.__heldCalls()` counts
//                                  the calls still held
//   stillSeconds=<s>               with still=1, a take stops at <s> seconds instead of 1.2
//
// For the scripts only: every call is appended to `window.__desktopCalls`, the last menu state is
// `window.__menuState`, `window.__menuCommand(id)` sends a command as the shell's menu would, and
// `window.__launch(request)` sends a launch as a second `OneTake.exe --cue ...` would.
import { createBridgeHarness, instrument, type Harness, type Emitter } from '@uppercut-labs/electron-bridge-test-double';
import type { Bootstrap, DesktopBridge, InputDevice, LaunchRequest, PlaybackUpdate, Problem, RecordingUpdate, Settings, SettingsPatch, SettingsResult, SettingsState, SpeechModels, Take } from './bridge';

declare global {
  interface Window {
    __launch?: (request: LaunchRequest) => void;
    /** Still mode (`#still=1`, set by qa/shots.ts): true while a fake take or playback is still stepping toward its frozen frame. */
    __fakeMoving?: () => boolean;
    /** With `hold=<ms>`: how many bridge calls are being held right now. */
    __heldCalls?: () => number;
  }
}

const USB_MIC: InputDevice = { key: 'wasapi:usb', name: 'Microphone (USB Microphone)', isDefault: true, channels: 2, sampleRate: 48000 };
const HEADSET: InputDevice = { key: 'wasapi:headset', name: 'Headset Microphone (USB Audio)', isDefault: false, channels: 1, sampleRate: 44100 };
const LINE: InputDevice = { key: 'wasapi:line', name: 'Line In (Focusrite Scarlett 2i2)', isDefault: false, channels: 2, sampleRate: 96000 };
const LONG: InputDevice = {
  key: 'wasapi:long',
  name: 'Microphone Array (Realtek High Definition Audio with Intel Smart Sound Technology for Digital Microphones, Front Left and Right)',
  isDefault: true,
  channels: 2,
  sampleRate: 48000,
};
const LONG_SESSION: string = `Morning-reading-of-the-second-chapter-${'and-a-very-long-take-name-'.repeat(7)}end`.slice(0, 200);
const CUE_20K: string = Array.from({ length: 260 }, (_: unknown, i: number): string => `Line ${i + 1}. Read this one slowly and leave a breath before the next, then carry on to the end.`).join('\n').slice(0, 20000);

const stamp: string = '1127261432';

function bad(code: string, message: string = 'stand-in failure'): Problem {
  return { code, details: JSON.stringify({ code, message, details: {} }, null, 2) };
}

export function createFakeBridge(storagePrefix: string): DesktopBridge {
  const h: Harness<never> = createBridgeHarness({ storagePrefix });
  const fixture: string = new URLSearchParams(location.hash.replace(/^#/, '')).get('fixture') ?? 'default';
  const platform: 'windows' | 'macos' | 'linux' = h.option('platform', ['windows', 'macos', 'linux'] as const, 'windows');
  const recording: Emitter<RecordingUpdate> = h.channel<RecordingUpdate>('recording');
  const playback: Emitter<PlaybackUpdate> = h.channel<PlaybackUpdate>('playback');
  const launches: Emitter<LaunchRequest> = h.channel<LaunchRequest>('launch');
  const later = (ms: number, run: () => void): () => void => h.scheduler.after(ms, run);
  const after = (prefix: string): string | null => (fixture.startsWith(prefix) ? fixture.slice(prefix.length) : null);
  // Still mode, for the screenshots qa/visual.ts compares: time is counted in ticks, not read
  // from the clock, and a take or a playback stops on one fixed frame, so two runs on a busy
  // machine draw the same picture (wall-clock timing differed in 19 to 28 of 208 pictures).
  const still: boolean = new URLSearchParams(location.hash.replace(/^#/, '')).get('still') === '1';
  // stillSeconds=<s> (qa/shots.ts --page): where a take stops in still mode, 1.2 s unless given.
  const STILL_TICKS: number = Math.round((Number(new URLSearchParams(location.hash.replace(/^#/, '')).get('stillSeconds')) || 1.2) / 0.05);
  const STILL_SECONDS: number = STILL_TICKS * 0.05;
  let moving: number = 0;
  window.__fakeMoving = (): boolean => moving > 0;
  // `hold=<ms>` (qa/audit.ts, the `held` gate): every call after bootstrap answers that much later,
  // as a tool or shell that stalls would, so the audit can show no local action waits on it.
  const hold: number = Number(new URLSearchParams(location.hash.replace(/^#/, '')).get('hold') ?? 0) || 0;

  // ---- the settings this fixture starts with ----
  const devices: InputDevice[] = fixture === 'dense' ? [LONG, HEADSET] : fixture === 'mono-input' ? [{ ...HEADSET, isDefault: true }] : [USB_MIC, HEADSET, LINE];
  let firstRun: boolean = fixture.startsWith('first-run');
  let broken: boolean = fixture === 'broken';
  let fixedOnDisk: boolean = false;
  let folder: Settings['folder'] = { name: 'Takes', problem: null };
  const folderCode: string | null = after('folder-');
  if (folderCode === 'DESTINATION_UNSET') folder = null;
  else if (folderCode) folder = { name: 'Takes', problem: folderCode };
  let pinned: string | null = fixture === 'input-INPUT_PINNED_MISSING' ? 'wasapi:gone' : null;
  const inputCode: string | null = after('input-');
  let sessionCustom: string | null = fixture === 'dense' ? LONG_SESSION : fixture === 'session-invalid' ? 'Take: one?' : null;
  let monoChannel: number = 1;
  let channelMode: 'mono' | 'stereo' = fixture === 'stereo' ? 'stereo' : 'mono';
  // record-failed-TIMER_INVALID holds a length the recorder refuses, as a hand-edited file could.
  let timer: { enabled: boolean; seconds: string } = fixture === 'record-failed-TIMER_INVALID' ? { enabled: true, seconds: '0' } : { enabled: fixture === 'timed', seconds: fixture === 'timed' ? '3' : '5.25' };
  let countIn: number = fixture === 'count-in' ? 3 : 0;
  let takeNumber: number = 1;

  const device = (): InputDevice | null => devices.find((d: InputDevice): boolean => d.key === (pinned ?? '')) ?? (pinned ? null : (devices.find((d: InputDevice): boolean => d.isDefault) ?? null));
  const settings = (): Settings => {
    const dev: InputDevice | null = device();
    const sessionName: string = sessionCustom ?? folder?.name ?? 'OneTake';
    let inputProblem: string | null = null;
    if (inputCode && inputCode !== 'INPUT_PINNED_MISSING') inputProblem = inputCode;
    else if (pinned && !dev) inputProblem = 'INPUT_PINNED_MISSING';
    const nameOk: boolean = !sessionCustom || !/[\\/:*?"<>|]/.test(sessionCustom);
    return {
      folder: firstRun ? null : folder,
      session: { name: sessionName, custom: sessionCustom !== null, problem: nameOk ? null : 'SESSION_INVALID' },
      nextTakeName: nameOk && folder && !folder.problem ? `${sessionName}-${stamp}-${takeNumber}.wav` : null,
      input: {
        mode: pinned ? 'pinned' : 'default',
        key: dev?.key ?? null,
        name: dev?.name ?? (pinned ? 'Microphone (Blue Yeti)' : null),
        problem: inputCode === 'INPUT_NONE' ? 'INPUT_NONE' : inputProblem,
        channels: dev?.channels ?? null,
        sampleRate: dev?.sampleRate ?? null,
        stereoAvailable: (dev?.channels ?? 0) >= 2,
      },
      monoChannel,
      channelMode,
      timer: { ...timer },
      countInSeconds: countIn,
    };
  };
  const state = (): SettingsState => {
    if (broken) return { state: 'broken', problem: bad('CONFIG_BROKEN', 'line 4: expected a mapping') };
    if (firstRun) return { state: 'first-run', settings: settings(), suggestedFolder: { name: 'OneTake' } };
    return { state: 'ok', settings: settings() };
  };
  const ok = (): SettingsResult => ({ ok: true, state: state() });

  function change(patch: SettingsPatch): SettingsResult {
    if (fixture === 'unwritable') return { ok: false, problem: bad('CONFIG_UNWRITABLE', 'Access is denied. (os error 5)') };
    const dev: InputDevice | null = device();
    if (patch.timerSeconds !== undefined) {
      const n: number = Number(patch.timerSeconds.trim());
      if (!/^\d*\.?\d+$/.test(patch.timerSeconds.trim()) || !(n > 0) || n > 3600) return { ok: false, problem: bad('TIMER_INVALID') };
    }
    if (patch.countInSeconds !== undefined && !(Number.isInteger(patch.countInSeconds) && patch.countInSeconds >= 0 && patch.countInSeconds <= 30)) return { ok: false, problem: bad('TIMER_INVALID', 'count_in_seconds out of range') };
    if (patch.monoChannel !== undefined && !(Number.isInteger(patch.monoChannel) && patch.monoChannel >= 1 && patch.monoChannel <= (dev?.channels ?? 65535))) return { ok: false, problem: bad('INPUT_CHANNEL_INVALID') };
    if (patch.channelMode === 'stereo' && (dev?.channels ?? 0) < 2) return { ok: false, problem: bad('INPUT_CHANNEL_INVALID') };
    if (patch.sessionName !== undefined && patch.sessionName !== null && (patch.sessionName.trim() === '' || /[\\/:*?"<>|]/.test(patch.sessionName))) return { ok: false, problem: bad('SESSION_INVALID') };
    if (patch.input !== undefined) pinned = patch.input === 'default' ? null : patch.input;
    if (patch.input !== undefined && channelMode === 'stereo' && (device()?.channels ?? 0) < 2) channelMode = 'mono';
    if (patch.sessionName !== undefined) sessionCustom = patch.sessionName === null ? null : patch.sessionName.trim();
    if (patch.monoChannel !== undefined) monoChannel = patch.monoChannel;
    if (patch.channelMode !== undefined) channelMode = patch.channelMode;
    if (patch.timerEnabled !== undefined) timer = { ...timer, enabled: patch.timerEnabled };
    if (patch.timerSeconds !== undefined) timer = { ...timer, seconds: patch.timerSeconds.trim() };
    if (patch.countInSeconds !== undefined) countIn = patch.countInSeconds;
    return ok();
  }

  // ---- takes and playback ----
  let jobs: number = 0;
  let active: { jobId: string; stop: () => void; cancel: () => void } | null = null;
  let takes: Map<string, Take> = new Map<string, Take>();

  function startTake(seconds: string | null | undefined): { jobId: string; refused?: 'busy' } {
    if (active) return { jobId: active.jobId, refused: 'busy' };
    const jobId: string = `rec-${++jobs}`;
    const s: Settings = settings();
    const timed: number | null = seconds === undefined ? (s.timer.enabled ? Number(s.timer.seconds) : null) : seconds === null ? null : Number(seconds);
    const dev: InputDevice = device() ?? USB_MIC;
    const rateHz: number = dev.sampleRate ?? 48000;
    const takeName: string = s.nextTakeName ?? `Takes-${stamp}-${takeNumber}.wav`;
    const stereo: boolean = s.channelMode === 'stereo';
    const emit = (update: RecordingUpdate): void => recording.emit(update);
    let captured: number = 0;
    let capturing: boolean = false;
    let done: boolean = false;
    let ticker: (() => void) | null = null;
    const finish = (padded: number): void => {
      if (done) return;
      done = true;
      ticker?.();
      emit({ jobId, state: 'finalizing' });
      later(120, (): void => {
        let take: Take = { takeId: `take-${takeNumber}`, name: takeName, seconds: timed ?? captured, paddedSeconds: padded, sampleRate: rateHz, channels: stereo ? 2 : 1, clipped: fixture === 'clipped' };
        if (fixture === 'transcript') {
          const heard: { committed: string; tentative: string; final: boolean } = fakeTranscript(captured);
          take.transcript = { committed: heard.committed + heard.tentative, tentative: '', final: true };
        }
        takes.set(take.takeId, take);
        takeNumber += 1;
        active = null;
        emit({ jobId, state: 'saved', take });
      });
    };
    const fail = (code: string, keep: boolean): void => {
      if (done) return;
      done = true;
      ticker?.();
      active = null;
      const incomplete: { takeId: string; name: string } | null = keep ? { takeId: `partial-${takeNumber}`, name: takeName.replace(/\.wav$/, '.partial.wav') } : null;
      if (keep) takeNumber += 1;
      emit({ jobId, state: 'failed', problem: bad(code), incomplete });
    };
    active = {
      jobId,
      stop: (): void => {
        if (!capturing) return;
        if (still) captured = timed !== null ? Math.min(timed, STILL_SECONDS) : STILL_SECONDS;
        finish(timed !== null ? Math.max(0, timed - captured) : 0);
      },
      cancel: (): void => {
        if (capturing) return finish(timed !== null ? Math.max(0, timed - captured) : 0);
        if (done) return;
        done = true;
        h.scheduler.cancelAll();
        active = null;
        later(40, (): void => emit({ jobId, state: 'cancelled' }));
      },
    };
    const failure: string | null = after('record-failed-');
    const startCapture = (): void => {
      capturing = true;
      const began: number = performance.now();
      let peakStep: number = 0;
      const stepped: boolean = still && fixture !== 'stalled';
      if (stepped) moving += 1;
      const tick = (): void => {
        if (done) return;
        if (stepped && peakStep >= STILL_TICKS) {
          ticker?.();
          return;
        }
        const elapsed: number = stepped ? (peakStep + 1) * 0.05 : (performance.now() - began) / 1000;
        captured = timed !== null ? Math.min(timed, elapsed) : elapsed;
        peakStep += 1;
        const wave: number = 0.35 + 0.3 * Math.abs(Math.sin(peakStep / 5)) + 0.08 * Math.sin(peakStep * 1.7);
        const peak: number = fixture === 'clipped' && peakStep > 20 ? 1 : Math.min(0.92, Math.max(0.02, wave));
        const stalled: boolean = fixture === 'stalled' && elapsed > 2.6;
        if (fixture === 'stalled' && elapsed > 0.6 && !stalled) return;
        emit({ jobId, state: 'recording', takeName, seconds: captured, targetSeconds: timed, peak: stalled ? 0 : peak, clipped: fixture === 'clipped' && peakStep > 20, input: { name: dev.name, sampleRate: rateHz, channels: dev.channels ?? 1, mode: stereo ? 'stereo' : 'mono', monoChannel: s.monoChannel }, stalled, transcript: fixture === 'transcript' ? fakeTranscript(captured) : null });
        if (timed !== null && captured >= timed) finish(0);
      };
      const timerId: NodeJS.Timeout = setInterval(tick, 33);
      let ticking: boolean = true;
      ticker = (): void => {
        clearInterval(timerId);
        if (stepped && ticking) moving -= 1;
        ticking = false;
      };
      tick();
      if (failure === 'CAPTURE_INTERRUPTED' || failure === 'CAPTURE_OVERFLOW' || failure === 'WRITE_FAILED') later(600, (): void => fail(failure, true));
      if (failure === 'WRITE_FAILED-NONE') later(600, (): void => fail('WRITE_FAILED', false));
    };
    later(0, (): undefined => {
      emit({ jobId, state: 'preparing' });
      if (failure && !/^(CAPTURE_|WRITE_FAILED)/.test(failure)) return void later(60, (): void => fail(failure, false));
      const open = (): void => {
        emit({ jobId, state: 'opening' });
        if (still && fixture === 'opening-slow') return;
        later(fixture === 'opening-slow' ? 900 : 80, startCapture);
      };
      if (s.countInSeconds > 0) {
        for (let i: number = 0; i < s.countInSeconds; i++) later(i * 1000, (): void => emit({ jobId, state: 'count-in', remaining: s.countInSeconds - i, total: s.countInSeconds }));
        later(s.countInSeconds * 1000, open);
      } else open();
    });
    return { jobId };
  }

  let playing: { jobId: string; stop: () => void } | null = null;
  function startPlayback(takeId: string): { jobId: string; refused?: 'busy' } {
    if (playing) playing.stop();
    const jobId: string = `play-${++jobs}`;
    const take: Take | undefined = takes.get(takeId);
    const emit = (update: PlaybackUpdate): void => playback.emit(update);
    const total: number = take?.seconds ?? 3;
    let timerId: ReturnType<typeof setInterval> | null = null;
    let ended: boolean = false;
    const end = (update: PlaybackUpdate): void => {
      if (ended) return;
      ended = true;
      if (timerId) {
        clearInterval(timerId);
        if (still) moving -= 1;
      }
      playing = null;
      emit(update);
    };
    playing = { jobId, stop: (): void => end({ jobId, state: 'cancelled' }) };
    setTimeout((): undefined => {
      emit({ jobId, state: 'opening' });
      if (fixture === 'play-failed') return void setTimeout((): void => end({ jobId, state: 'failed', problem: bad('PLAYBACK_FAILED') }), 60);
      if (fixture === 'play-missing') return void setTimeout((): void => end({ jobId, state: 'failed', problem: bad('TAKE_MISSING') }), 30);
      const began: number = performance.now() + 60;
      let ticks: number = 0;
      if (still) moving += 1;
      const stillAt: number = Math.min(0.5, total / 2);
      timerId = setInterval((): void => {
        ticks += 1;
        if (still && ticks * 0.1 > stillAt) {
          if (timerId) clearInterval(timerId);
          timerId = null;
          moving -= 1;
          return;
        }
        const position: number = still ? ticks * 0.1 : Math.max(0, Math.min(total, (performance.now() - began) / 1000));
        if (position >= total) return end({ jobId, state: 'done' });
        emit({ jobId, state: 'playing', position, total });
      }, 100);
    }, 0);
    return { jobId };
  }

  let savedState: Record<string, string> = h.storage.load();
  if (fixture === 'dense' && !savedState[`${storagePrefix}.draft.v1`]) savedState[`${storagePrefix}.draft.v1`] = JSON.stringify({ v: 1, cue: CUE_20K, savedAt: 0 });

  // ---- the speech models ----
  const LIVE_BYTES: number = 751_094_240;
  const FINAL_BYTES: number = 739_508_576;
  const speech: Emitter<SpeechModels> = h.channel<SpeechModels>('speech');
  const modelsFailure: string | null = after('models-failed-');
  let models: SpeechModels = fixture === 'models-damaged' ? { state: 'needed', bytes: FINAL_BYTES, damaged: true } : fixture.startsWith('models-') ? { state: 'needed', bytes: LIVE_BYTES + FINAL_BYTES, damaged: false } : { state: 'ready' };
  let stopDownload: (() => void) | null = null;
  const setModels = (next: SpeechModels): void => {
    models = next;
    speech.emit(next);
  };
  function startDownload(): void {
    if (stopDownload || (models.state !== 'needed' && models.state !== 'failed')) return;
    const total: number = models.bytes;
    const steps: number = fixture === 'models-slow' ? 400 : 12;
    // Still mode freezes models-slow on one frame a third of the way, ten ticks in.
    const freezes: boolean = still && fixture === 'models-slow';
    const STILL_STEP: number = 10;
    let step: number = 0;
    let done: number = 0;
    let ended: boolean = false;
    if (freezes) moving += 1;
    setModels({ state: 'downloading', done, total });
    const timer: ReturnType<typeof setInterval> = setInterval((): void => {
      step += 1;
      if (modelsFailure && step >= 3) {
        end();
        setModels({ state: 'failed', bytes: total - done, problem: bad(modelsFailure) });
        return;
      }
      if (step >= steps) {
        end();
        setModels({ state: 'ready' });
        return;
      }
      done = Math.round(freezes ? (total * step) / (3 * STILL_STEP) : (total * step) / steps);
      setModels({ state: 'downloading', done, total });
      if (freezes && step >= STILL_STEP) {
        clearInterval(timer);
        moving -= 1;
      }
    }, 100);
    const end = (): void => {
      if (ended) return;
      ended = true;
      clearInterval(timer);
      if (freezes && step < STILL_STEP) moving -= 1;
      stopDownload = null;
    };
    stopDownload = (): void => {
      end();
      setModels({ state: 'needed', bytes: total - done, damaged: false });
    };
  }

  const toolCode: string | null = fixture === 'damaged' ? 'TOOL_NOT_FOUND' : after('damaged-');
  let firstSettings: boolean = true;
  window.__launch = (request: LaunchRequest): void => launches.emit(request);

  const bridge: DesktopBridge = {
    async bootstrap(): Promise<Bootstrap> {
      return {
        stored: savedState,
        platform,
        about: { appVersion: '2.0.0' },
        tool: fixture === 'tool-check-failed' ? { state: 'checking', code: null, details: null } : toolCode ? { state: 'damaged', code: toolCode, details: `${toolCode}\nNo runnable recorder was found (stand-in).` } : { state: 'ready', code: null, details: 'recorder 2.0.0 (stand-in)' },
        cachedSettings: fixture === 'loading' || fixture.startsWith('first-run') ? null : state(),
        launch: fixture === 'launch' ? { cue: 'Read the opening of chapter two, slowly, then stop.', seconds: '30', record: true } : { cue: null, seconds: null, record: false },
      };
    },
    setTheme(): void {},
    saveState(key: string, json: string): void {
      h.storage.save(key, json);
    },
    async getSettings(): Promise<SettingsState> {
      if (fixture === 'loading' && firstSettings) {
        firstSettings = false;
        await h.scheduler.wait(2500);
      }
      firstSettings = false;
      if (fixture === 'tool-check-failed') return { state: 'broken', problem: bad('TOOL_NOT_FOUND', 'onetake-cli.exe was not found in resources/bin (stand-in)') };
      if (broken && fixedOnDisk) broken = false;
      return state();
    },
    async setSettings(patch: SettingsPatch): Promise<SettingsResult> {
      return change(patch);
    },
    async useSuggestedFolder(): Promise<SettingsResult> {
      if (fixture === 'first-run-refused') return { ok: false, problem: bad('DESTINATION_UNWRITABLE') };
      firstRun = false;
      folder = { name: 'OneTake', problem: null };
      return ok();
    },
    async chooseFolder() {
      if (fixture === 'unwritable') return { chosen: true, ...change({}) };
      firstRun = false;
      folder = { name: 'Recordings', problem: null };
      return { chosen: true, ...ok() };
    },
    async resetSettings(): Promise<SettingsResult> {
      broken = false;
      firstRun = true;
      pinned = null;
      return ok();
    },
    async openSettingsFile(): Promise<{ ok: true }> {
      fixedOnDisk = true;
      return { ok: true };
    },
    async listInputs() {
      if (fixture === 'inputs-failed') return { ok: false, problem: bad('INPUT_NONE', 'device enumeration failed') };
      return { ok: true, inputs: devices.map((d: InputDevice) => ({ ...d })) };
    },
    async recover(): Promise<{ repaired: string[]; unrecoverable: string[] }> {
      if (fixture === 'recovery') return { repaired: [`Takes-${stamp}-2.partial.wav`], unrecoverable: [`Takes-${stamp}-3.partial.wav`] };
      return { repaired: [], unrecoverable: [] };
    },
    async startRecording(request: { seconds?: string | null }): Promise<{ jobId: string; refused?: 'busy' }> {
      return startTake(request.seconds);
    },
    stopRecording(jobId: string): void {
      if (active?.jobId === jobId) active.stop();
    },
    cancelRecording(jobId: string): void {
      if (active?.jobId === jobId) active.cancel();
    },
    onRecording: (listener: (update: RecordingUpdate) => void): () => void => recording.add(listener),
    async playTake(takeId: string): Promise<{ jobId: string; refused?: 'busy' }> {
      return startPlayback(takeId);
    },
    stopPlayback(jobId: string): void {
      if (playing?.jobId === jobId) playing.stop();
    },
    onPlayback: (listener: (update: PlaybackUpdate) => void): () => void => playback.add(listener),
    async trashTake(takeId: string): Promise<{ ok: false; problem: Problem } | { ok: true; problem?: never }> {
      if (fixture === 'trash-failed') return { ok: false, problem: bad('TRASH_FAILED', 'SHFileOperation returned 0x78') };
      if (fixture === 'trash-missing') return { ok: false, problem: bad('TAKE_MISSING') };
      takes.delete(takeId);
      return { ok: true };
    },
    showTake(): void {},
    async openFolder(): Promise<{ ok: false; problem: Problem } | { ok: true; problem?: never }> {
      if (fixture === 'folder-gone') {
        folder = { name: 'Takes', problem: 'DESTINATION_MISSING' };
        return { ok: false, problem: bad('DESTINATION_MISSING') };
      }
      return { ok: true };
    },
    openPrivacySettings(): void {},
    openNotices(): void {},
    async getSpeechModels(): Promise<SpeechModels> {
      return models;
    },
    downloadSpeechModels(): void {
      startDownload();
    },
    cancelSpeechModelsDownload(): void {
      stopDownload?.();
    },
    onSpeechModels: (listener: (next: SpeechModels) => void): () => void => speech.add(listener),
    onLaunch: (listener: (request: LaunchRequest) => void): () => void => launches.add(listener),
    onMenuCommand: (listener: (command: string) => void): () => void => h.menuCommands.add(listener),
    setMenuState: (enabled: Record<string, boolean>): void => h.menu.setMenuState(enabled),
  };
  // Every call is logged first; saveState logs only its key, as the cue can be large.
  const logged: DesktopBridge = instrument(bridge, h.log, { saveState: (args: unknown[]): unknown[] => [args[0]] });
  return hold > 0 ? holdEveryCall(logged, hold) : logged;
}

/** Delays every call but bootstrap and the listener registrations by `ms` (the `hold` option). */
function holdEveryCall(bridge: DesktopBridge, ms: number): DesktopBridge {
  let held: number = 0;
  window.__heldCalls = (): number => held;
  let out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(bridge)) {
    if (typeof value !== 'function' || name === 'bootstrap' || /^on[A-Z]/.test(name)) {
      out[name] = value;
      continue;
    }
    const call: (...args: unknown[]) => unknown = value;
    out[name] = (...args: unknown[]): Promise<unknown> => {
      held += 1;
      return new Promise((resolve: (value: unknown) => void, reject): void => {
        setTimeout((): void => {
          held -= 1;
          try {
            resolve(call.apply(bridge, args));
          } catch (error: unknown) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        }, ms);
      });
    };
  }
  return out as unknown as DesktopBridge;
}

/** The `transcript` fixture: words arrive about three a second, the passage repeating for a long
 * take; the newest two are still tentative. */
const FAKE_WORDS: string[] = 'Chapter two. The rain came in sideways that morning, and the street below the window went quiet one shop at a time. She waited by the door with her coat still on, listening for the bus and counting the minutes out loud.'.split(' ');
function fakeTranscript(seconds: number): { committed: string; tentative: string; final: boolean } {
  const heard: number = Math.floor(seconds * 3);
  const settled: number = Math.max(0, heard - 2);
  const word = (i: number): string | undefined => FAKE_WORDS[i % FAKE_WORDS.length];
  const committed: string = Array.from({ length: settled }, (_: unknown, i: number): string | undefined => word(i)).join(' ');
  const rest: string = Array.from({ length: heard - settled }, (_: unknown, i: number): string | undefined => word(settled + i)).join(' ');
  return { committed, tentative: rest && committed ? ` ${rest}` : rest, final: false };
}
