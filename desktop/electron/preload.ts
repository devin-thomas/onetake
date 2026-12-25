// The only surface the page can reach. Context isolation and the sandbox are
// on; the page gets these functions and nothing else from Electron. The list is
// exactly `DesktopBridge` in src/bridge.ts: `satisfies` below checks the types, and
// test/preload.test.ts compares the names. Each function is one narrow call;
// ipcRenderer itself is never exposed. The page never sees a file path: files are
// named by opaque ids the main process keeps (a dropped file's location is resolved
// here with webUtils.getPathForFile and sent straight to the main process).
//
// A sandboxed preload must be one CommonJS file that requires nothing but electron, so
// scripts/build-electron.ts bundles this into dist/electron/preload.cjs.
import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type { Bootstrap, DesktopBridge, SettingsState, SettingsResult, SettingsPatch, Recovery, RecordingUpdate, Problem, PlaybackUpdate, LaunchRequest, InputDevice, SpeechModels } from '../src/bridge.ts';

/** Subscribes `listener` to one channel from the shell; returns the unsubscribe function. */
function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  if (typeof listener !== 'function') return (): void => {};
  const forward = (_event: IpcRendererEvent, payload: T): void => listener(payload);
  ipcRenderer.on(channel, forward);
  return (): void => {
    ipcRenderer.removeListener(channel, forward);
  };
}

type Result<K extends keyof DesktopBridge> = Awaited<ReturnType<DesktopBridge[K]>>;

contextBridge.exposeInMainWorld('desktop', {
  /** Saved state, the system, the app version and data folder, and the tool's status. */
  bootstrap: (): Promise<Bootstrap> => ipcRenderer.invoke('app:bootstrap') as Promise<Result<'bootstrap'>>,
  setTheme: (theme: 'light' | 'dark', chosen: boolean): void => ipcRenderer.send('app:theme', theme, chosen),
  /** Saved at once by the main process, so unsaved work survives the app being killed. */
  saveState: (key: string, json: string): void => ipcRenderer.send('app:save-state', key, json),

  /** The settings, read and changed through the bundled tool (config.yaml). */
  getSettings: (): Promise<SettingsState> => ipcRenderer.invoke('settings:get') as Promise<Result<'getSettings'>>,
  setSettings: (patch: SettingsPatch): Promise<SettingsResult> => ipcRenderer.invoke('settings:set', patch) as Promise<Result<'setSettings'>>,
  useSuggestedFolder: (): Promise<SettingsResult> => ipcRenderer.invoke('settings:use-suggested') as Promise<Result<'useSuggestedFolder'>>,
  chooseFolder: (): Promise<{ chosen: false } | ({ chosen: true } & SettingsResult)> => ipcRenderer.invoke('settings:choose-folder') as Promise<Result<'chooseFolder'>>,
  resetSettings: (): Promise<SettingsResult> => ipcRenderer.invoke('settings:reset') as Promise<Result<'resetSettings'>>,
  openSettingsFile: (): Promise<{ ok: true } | { ok: false; problem: Problem }> => ipcRenderer.invoke('settings:open-file') as Promise<Result<'openSettingsFile'>>,
  listInputs: (): Promise<{ ok: true; inputs: InputDevice[] } | { ok: false; problem: Problem }> => ipcRenderer.invoke('inputs:list') as Promise<Result<'listInputs'>>,
  recover: (): Promise<Recovery> => ipcRenderer.invoke('takes:recover') as Promise<Result<'recover'>>,

  /** One take: resolves with its id as soon as the recorder is asked. */
  startRecording: (request: { seconds?: string | null }): Promise<{ jobId: string; refused?: 'busy' }> => ipcRenderer.invoke('record:start', request) as Promise<Result<'startRecording'>>,
  stopRecording: (jobId: string): void => ipcRenderer.send('record:stop', jobId),
  cancelRecording: (jobId: string): void => ipcRenderer.send('record:cancel', jobId),
  onRecording: (listener: (update: RecordingUpdate) => void): () => void => subscribe('record:update', listener),

  /** Review: takes are opaque ids the main process keeps. */
  playTake: (takeId: string): Promise<{ jobId: string; refused?: 'busy' }> => ipcRenderer.invoke('play:start', takeId) as Promise<Result<'playTake'>>,
  stopPlayback: (jobId: string): void => ipcRenderer.send('play:stop', jobId),
  onPlayback: (listener: (update: PlaybackUpdate) => void): () => void => subscribe('play:update', listener),
  trashTake: (takeId: string): Promise<{ ok: true } | { ok: false; problem: Problem }> => ipcRenderer.invoke('take:trash', takeId) as Promise<Result<'trashTake'>>,
  showTake: (takeId: string): void => ipcRenderer.send('take:show', takeId),
  openFolder: (): Promise<{ ok: true } | { ok: false; problem: Problem }> => ipcRenderer.invoke('folder:open') as Promise<Result<'openFolder'>>,
  openPrivacySettings: (): void => ipcRenderer.send('privacy:open'),
  openNotices: (): void => ipcRenderer.send('notices:open'),

  /** The speech models: their state, a download with its progress, and stopping it. */
  getSpeechModels: (): Promise<SpeechModels> => ipcRenderer.invoke('models:get') as Promise<Result<'getSpeechModels'>>,
  downloadSpeechModels: (): void => ipcRenderer.send('models:download'),
  cancelSpeechModelsDownload: (): void => ipcRenderer.send('models:cancel'),
  onSpeechModels: (listener: (models: SpeechModels) => void): () => void => subscribe('models:update', listener),

  /** A person's launch of the app again with --cue, --seconds or --record. */
  onLaunch: (listener: (request: LaunchRequest) => void): () => void => subscribe('app:launch', listener),
  /** A command chosen in the menu bar, the Dock menu or sent by a script through the control channel: one command id. */
  onMenuCommand: (listener: (command: string) => void): () => void => subscribe('app:menu-command', listener),
  /** Which commands can run now, so the shell can dim the matching menu items: one object of id to boolean. */
  setMenuState: (enabled: Record<string, boolean>): void => ipcRenderer.send('app:menu-state', enabled),
} satisfies DesktopBridge);
