// What the page may ask of the desktop shell. electron/preload.ts is the other
// half; the two must list the same functions (test/preload.test.ts). The
// stand-in in src/bridge.fake.ts implements it for a plain browser, so the
// headless audit and the screenshots reach every state without Electron or the
// tool. This file is one of the two seam files written before any builder
// starts (the other is docs/TOOL-CONTRACT.md); neither side changes it alone.
//
// The page never sees a file path, an executable or a flag: takes are named by
// opaque ids the shell keeps, folders by their last name only, and the tool's
// own text arrives only as `details`, which the page copies on request and
// never shows.

/** The system, as the shell reports it. The page never guesses it from the user agent. */
export type Platform = 'windows' | 'macos' | 'linux';

export type ToolStatus = {
  state: 'ready' | 'damaged' | 'checking';
  /** A code from docs/TOOL-CONTRACT.md when the tool is not ready. */
  code: string | null;
  /** Developer text: copied by "Copy details", never shown. */
  details: string | null;
};

export type Problem = {
  /** A code from docs/TOOL-CONTRACT.md's error table, or one the adapter makes (TOOL_*). */
  code: string;
  /** Developer text: copied by "Copy details", never shown. */
  details: string;
};

/** The microphone the next take will use, as the tool resolved it from the settings. */
export type InputSelection = {
  mode: 'default' | 'pinned';
  /** The device's opaque key, or null when none resolves (no device, a pinned one missing). */
  key: string | null;
  /** The device's own name ("Microphone (USB Microphone)"), or null when unknown. */
  name: string | null;
  /** INPUT_NONE, INPUT_PINNED_MISSING, INPUT_CHANNEL_INVALID, INPUT_OPEN_FAILED, INPUT_PERMISSION, or null. */
  problem: string | null;
  /** The input stream's channel count and rate, or null when it could not be read. */
  channels: number | null;
  sampleRate: number | null;
  stereoAvailable: boolean;
};

export type Settings = {
  /** The output folder by its last name ("Takes"), or null before the first run is confirmed. */
  folder: { name: string; problem: string | null } | null;
  /** The name each take starts with, and whether the person typed it (else it follows the folder). */
  session: { name: string; custom: boolean; problem: string | null };
  /** The file name the next take will get ("Takes-1127261432-1.wav"), or null when it cannot be known. */
  nextTakeName: string | null;
  input: InputSelection;
  monoChannel: number;
  channelMode: 'mono' | 'stereo';
  timer: { enabled: boolean; seconds: string };
  countInSeconds: number;
};

export type SettingsState =
  /** Settings load and the folder is confirmed. */
  | { state: 'ok'; settings: Settings }
  /** First run: no settings file yet. `suggestedFolder` is what "Use this folder" confirms. */
  | { state: 'first-run'; settings: Settings; suggestedFolder: { name: string } }
  /** The settings file is not valid (CONFIG_BROKEN). Nothing is recorded until it is repaired or reset. */
  | { state: 'broken'; problem: Problem };

/** A change to the settings. Every key is optional; several are applied together or not at all. */
export type SettingsPatch = {
  /** null: automatic, from the folder's name. */
  sessionName?: string | null;
  /** 'default' follows the system's default microphone; otherwise an InputDevice key. */
  input?: 'default' | string;
  monoChannel?: number;
  channelMode?: 'mono' | 'stereo';
  timerEnabled?: boolean;
  timerSeconds?: string;
  countInSeconds?: number;
};

export type SettingsResult = { ok: true; state: SettingsState } | { ok: false; problem: Problem };

export type InputDevice = {
  key: string;
  name: string;
  isDefault: boolean;
  channels: number | null;
  sampleRate: number | null;
};

/** Words heard in a take. `committed` is settled; `tentative` is the tail that may still change.
 * `final` is true once the second pass over the saved file has replaced the live words. */
export type Transcript = {
  committed: string;
  tentative: string;
  final: boolean;
};

/** A take the shell knows about. `takeId` is opaque; `name` is the file's name, shown to the person. */
export type Take = {
  takeId: string;
  name: string;
  seconds: number;
  /** Silence added because a timed take was stopped early. */
  paddedSeconds: number;
  sampleRate: number;
  channels: number;
  clipped: boolean;
  /** The live words, then the second pass's; null when the take was recorded without transcription. */
  transcript?: Transcript | null;
};

export type RecordingUpdate =
  | { jobId: string; state: 'preparing' }
  | { jobId: string; state: 'count-in'; remaining: number; total: number }
  | { jobId: string; state: 'opening' }
  | {
      jobId: string;
      state: 'recording';
      takeName: string;
      /** Seconds captured so far (never decreasing) and the timed length, or null when untimed. */
      seconds: number;
      targetSeconds: number | null;
      /** Peak since the last update, 0 to 1, and whether any sample reached full scale in this take. */
      peak: number;
      clipped: boolean;
      input: { name: string; sampleRate: number; channels: number; mode: 'mono' | 'stereo'; monoChannel: number };
      /** No update from the recorder for 2 s: shown as not progressing, with Stop. */
      stalled: boolean;
      /** Live words, or null when this take is not being transcribed. */
      transcript: Transcript | null;
    }
  | { jobId: string; state: 'finalizing' }
  | { jobId: string; state: 'saved'; take: Take }
  | { jobId: string; state: 'cancelled' }
  /** The second pass over a saved take finished; arrives after `saved`, outside the take's job. */
  | { jobId: string; state: 'transcribed'; takeId: string; text: string }
  /** `incomplete` is the audio kept as a .partial.wav, when there is any. */
  | { jobId: string; state: 'failed'; problem: Problem; incomplete: { takeId: string; name: string } | null };

export type PlaybackUpdate =
  | { jobId: string; state: 'opening' }
  | { jobId: string; state: 'playing'; position: number; total: number }
  | { jobId: string; state: 'done' }
  | { jobId: string; state: 'cancelled' }
  | { jobId: string; state: 'failed'; problem: Problem };

/**
 * The two speech models behind live words and the second pass, as the page needs them: a state
 * and sizes in bytes, never a file name, folder or address (the shell and the tool keep those).
 */
export type SpeechModels =
  /** Not known yet: the first look runs once the window is up. */
  | { state: 'checking' }
  /** Both models are installed and are the expected files. */
  | { state: 'ready' }
  /** At least one is missing or damaged. `bytes` is what a download still has to fetch; `damaged`
   * when a file is there but is not the expected one, so it is never used. */
  | { state: 'needed'; bytes: number; damaged: boolean }
  /** A download is running: `done` of `total` bytes on disk, a resumed part included. */
  | { state: 'downloading'; done: number; total: number }
  /** The last download failed. `problem.code` is DOWNLOAD_FAILED, DOWNLOAD_MISMATCH,
   * MODELS_NO_SPACE, MODELS_UNWRITABLE, MODELS_BUSY or a TOOL_* code; `bytes` is still to fetch. */
  | { state: 'failed'; bytes: number; problem: Problem }
  /** Nothing to offer: a system or recorder without transcription. */
  | { state: 'unavailable' };

/** What the launch asked for (`OneTake.exe --cue "..." --seconds 30 --record`). */
export type LaunchRequest = {
  /** Text to put in the cue, replacing what is there. */
  cue: string | null;
  /** A timed take of this many seconds for this launch's takes (not saved), or null. */
  seconds: string | null;
  /** Start recording as soon as the app is ready. */
  record: boolean;
};

export type Recovery = {
  /** Takes a crash left behind, repaired and kept as Incomplete. File names only. */
  repaired: string[];
  /** Ones that could not be repaired; left as they were. */
  unrecoverable: string[];
};

export type Bootstrap = {
  stored: Record<string, string>;
  platform: Platform;
  about: { appVersion: string } | null;
  tool: ToolStatus;
  /** The settings as they were when the app last ran, for the first frame; null on a fresh data folder. Refresh with getSettings(). */
  cachedSettings: SettingsState | null;
  launch: LaunchRequest;
};

export interface DesktopBridge {
  bootstrap(): Promise<Bootstrap>;
  /** Repaints the parts of the window the system draws. `chosen` is true only when the person picked this theme; only a pick is saved. */
  setTheme(theme: 'light' | 'dark', chosen: boolean): void;
  saveState(key: string, json: string): void;

  // ---- settings (config.yaml, through the tool) ----
  getSettings(): Promise<SettingsState>;
  setSettings(patch: SettingsPatch): Promise<SettingsResult>;
  /** First run: confirm the suggested folder (the shell creates it). */
  useSuggestedFolder(): Promise<SettingsResult>;
  /** The system's folder dialog; `chosen: false` when the person cancelled. */
  chooseFolder(): Promise<{ chosen: false } | ({ chosen: true } & SettingsResult)>;
  /** Moves a broken settings file aside and starts from defaults (the folder and microphone must be chosen again). */
  resetSettings(): Promise<SettingsResult>;
  /** Opens config.yaml in the system's editor for YAML (Notepad when none). Edit, then getSettings() to reload. */
  openSettingsFile(): Promise<{ ok: true } | { ok: false; problem: Problem }>;
  listInputs(): Promise<{ ok: true; inputs: InputDevice[] } | { ok: false; problem: Problem }>;
  /** Repairs takes a crash left in the output folder. Called once after the settings are ok. */
  recover(): Promise<Recovery>;

  // ---- one take ----
  /** `seconds` overrides the saved timer for this take only (null: untimed; undefined: the saved timer). */
  startRecording(request: { seconds?: string | null }): Promise<{ jobId: string; refused?: 'busy' }>;
  /** Finish the take: a timed take is filled with silence to its length. */
  stopRecording(jobId: string): void;
  /** Before capture starts (count-in, opening): no file is kept. After, the same as stop. */
  cancelRecording(jobId: string): void;
  onRecording(listener: (update: RecordingUpdate) => void): () => void;

  // ---- review ----
  playTake(takeId: string): Promise<{ jobId: string; refused?: 'busy' }>;
  stopPlayback(jobId: string): void;
  onPlayback(listener: (update: PlaybackUpdate) => void): () => void;
  /** Moves the take to the Recycle Bin. Never deletes it any other way. */
  trashTake(takeId: string): Promise<{ ok: true } | { ok: false; problem: Problem }>;
  /** Opens the output folder in the file manager with the take selected. */
  showTake(takeId: string): void;
  /** Opens the output folder in the file manager. */
  openFolder(): Promise<{ ok: true } | { ok: false; problem: Problem }>;
  /** Opens Windows' microphone privacy page (INPUT_PERMISSION's action). */
  openPrivacySettings(): void;
  /** Opens the notices for the third-party code OneTake bundles. */
  openNotices(): void;

  // ---- speech models (docs/TOOL-CONTRACT.md, "Speech models") ----
  /** The models' state; waits for the first look at launch. */
  getSpeechModels(): Promise<SpeechModels>;
  /** Starts downloading whatever is missing or damaged; progress and the outcome arrive through
   * onSpeechModels. Does nothing while a download runs or when nothing is needed. Once both are
   * installed, the next take has live words and a second pass without a restart. */
  downloadSpeechModels(): void;
  /** Stops the download; what arrived is kept, and the next download carries on from it. */
  cancelSpeechModelsDownload(): void;
  onSpeechModels(listener: (models: SpeechModels) => void): () => void;

  // ---- the shell ----
  /** A person launched the app again with flags (`--cue`, `--seconds`, `--record`) while it ran. */
  onLaunch(listener: (request: LaunchRequest) => void): () => void;
  onMenuCommand(listener: (command: string) => void): () => void;
  setMenuState(enabled: Record<string, boolean>): void;
}

declare global {
  interface Window {
    desktop?: DesktopBridge;
  }
}
