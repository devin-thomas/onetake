// The shell's half of the tool part of src/bridge.ts: find the bundled onetake-cli, check
// it, read and change the settings through it, run one recording or playback at a time, and
// report to the page. The only module in electron/tool that touches Electron; the mapping
// from the tool's documents and events to the page's updates is plain (recording.ts) and
// tested on its own, and the adapter is tested with the stand-in tool (test/).
//
// The page never sees a path. Takes are registered here under opaque ids; the output folder
// and the settings file stay in this process.
import fs from 'node:fs';
import path from 'node:path';
import { app, dialog, shell } from 'electron';
import type { BrowserWindow, IpcMain, IpcMainEvent } from 'electron';
import type { InputDevice, PlaybackUpdate, Problem, Recovery, RecordingUpdate, SettingsPatch, SettingsResult, SettingsState, SpeechModels, ToolStatus, Take } from '../../src/bridge.ts';
import { stackOf } from '../errors.ts';
import { questionButtons } from '../platform.ts';
import type { AppConfig, SystemName } from '../platform.ts';
import { createAdapter } from './adapter.ts';
import type { Adapter, JobOutcome, QueryAnswer } from './adapter.ts';
import { STAGING_NAME } from './contract.ts';
import { folderToOpen, type FolderToOpen } from './folder.ts';
import { newJobId } from './jobs.ts';
import { locateTool, type Located } from './locate.ts';
import { createSpeechModels, type SpeechModelsControl } from './models.ts';
import { inputDevices, keptPartial, newRecordContext, patchArgs, playbackUpdate, recordUpdate, recovery, savedTake, settingsState } from './recording.ts';
import type { Private, RecordContext } from './recording.ts';
import { createRecorder } from './standby.ts';
import type { Recorder } from './standby.ts';
import { createCapabilitiesCache, toolStatus } from './status.ts';
import type { CapabilitiesAnswer } from './status.ts';
import type { ToolEvent } from './progress.ts';

export { STAGING_NAME };

export type NativeOptions = {
  config: Pick<AppConfig, 'tool'>;
  getWindow: () => BrowserWindow | null;
  system: SystemName;
  projectDir: string;
};

type Handle = (channel: string, work: (...args: unknown[]) => unknown) => void;

/** Where first run suggests saving takes: Music\OneTake. */
const SUGGESTED_FOLDER: string = 'OneTake';
/** A long timed take stopped early is filled with silence before it is saved: give it time. */
const STOP_GRACE_MS: number = 120_000;
/** The quit question's two answers (confirmQuitDuringJob). */
const KEEP_RECORDING: string = 'Keep recording';
const STOP_AND_QUIT: string = 'Stop, save and quit';

/** The recorder reports levels every 33 ms; two seconds without one is shown as not progressing. */
const RECORD_STALL_MS: number = 2000;

function problemOf(error: { code: string; message: string; details?: Record<string, unknown> }): Problem {
  return { code: error.code, details: JSON.stringify(error, null, 2) };
}

export function createNative({ config, getWindow, system, projectDir }: NativeOptions) {
  const binaries: string[] = config.tool.binaries ?? [];
  const helpers: string[] = binaries.filter((name: string): boolean => name !== config.tool.name);
  // Development only: STANDIN_TOOL names the stand-in script, so the shell runs without a built tool.
  const standin: string | undefined = process.env['STANDIN_TOOL'];
  const override: { script: string; config: string | undefined } | null = !app.isPackaged && standin ? { script: standin, config: process.env['STANDIN_CONFIG'] } : null;
  const located: Located = locateTool({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, projectDir, toolName: config.tool.name, helpers, override });

  const dataDir = (): string => app.getPath('userData');
  const configFile = (): string => path.join(dataDir(), 'config.yaml');
  const settingsCacheFile = (): string => path.join(dataDir(), 'tool', 'settings.json');
  let adapter: Adapter | null = null;
  let recorder: Recorder | null = null;
  let speech: SpeechModelsControl | null = null;
  /** The tool can hold a take in standby (`standby` in its capabilities). */
  let canHold: boolean = false;
  /** The tool lists and downloads the speech models (`models` in its capabilities). */
  let canModels: boolean = false;
  let current: ToolStatus = { state: 'checking', code: null, details: null };
  let checked: Promise<ToolStatus> | null = null;
  let job: { jobId: string; kind: 'record' | 'play'; abort: AbortController } | null = null;
  let paths: Private = { outputDirectory: null };
  let lastState: SettingsState | null = null;
  let takes: Map<string, string> = new Map<string, string>();
  let takeCount: number = 0;

  const send = (channel: 'record:update' | 'play:update' | 'models:update', update: RecordingUpdate | PlaybackUpdate | SpeechModels): void => {
    const win: BrowserWindow | null = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, update);
  };
  const registerTake = (file: string): string => {
    const takeId: string = `take-${++takeCount}`;
    takes.set(takeId, file);
    return takeId;
  };

  /** Check the tool. Call once, when the app is ready. Never blocks the window. */
  function start(): void {
    const cache = createCapabilitiesCache(dataDir());
    if (!located.ok) {
      current = { state: 'damaged', code: located.code, details: located.details };
      checked = Promise.resolve(current);
      return;
    }
    const ready = createAdapter({ located, cwd: dataDir(), limits: {} });
    adapter = ready;
    recorder = createRecorder(ready, { args: (): string[] => ['record', '--events', '1', '--config', configFile()], stopGraceMs: STOP_GRACE_MS, stallMs: RECORD_STALL_MS });
    speech = createSpeechModels({
      tool: ready,
      supported: (): boolean => canModels,
      send: (models: SpeechModels): void => send('models:update', models),
      onInstalled: (): void => modelsInstalled(ready),
    });
    const has = (answer: CapabilitiesAnswer, feature: string): boolean => answer.ok && Array.isArray(answer.capabilities['features']) && answer.capabilities['features'].includes(feature);
    const cached: CapabilitiesAnswer | null = cache.read(located);
    if (cached) {
      current = toolStatus(cached);
      canHold = has(cached, 'standby');
      canModels = has(cached, 'models');
    }
    checked = ready.capabilities().then((answer: CapabilitiesAnswer): ToolStatus => {
      cache.write(located, answer);
      current = toolStatus(answer);
      canHold = has(answer, 'standby');
      canModels = has(answer, 'models');
      return current;
    });
  }

  /** The tool's status for bootstrap: the cached answer at once if there is one, otherwise the check (at most 10 s). */
  async function status(): Promise<ToolStatus> {
    if (current.state === 'ready' || !checked) return current;
    return checked;
  }

  /** The status as known this moment: the cached answer, or 'checking' while the first check runs. */
  function statusNow(): ToolStatus {
    return current;
  }

  async function ready(): Promise<{ ok: true; tool: Adapter } | { ok: false; problem: Problem }> {
    const s: ToolStatus = await status();
    if (s.state !== 'ready' || !adapter) return { ok: false, problem: { code: s.code ?? 'TOOL_NOT_FOUND', details: s.details ?? '' } };
    warmOnce(adapter);
    return { ok: true, tool: adapter };
  }

  /** Once per run, in the background: look at the speech models (the first look at a file
   * hashes it), load them so the first take's words are not held up by the GPU driver compiling
   * shaders (a no-op when none is installed), then hold the next take in standby. */
  let warmed: boolean = false;
  function warmOnce(tool: Adapter): void {
    if (warmed) return;
    warmed = true;
    void (speech?.get() ?? Promise.resolve())
      .then((): Promise<unknown> => tool.query(['warm', '--json'], 120_000))
      .catch((): undefined => undefined)
      .then((): void => holdNextTake());
  }

  /** A download just installed both models: the standby waiting now started without the live
   * model, so it is replaced, after a warm, by one that loads it. A take under way keeps going;
   * the next one has live words and a second pass. */
  function modelsInstalled(tool: Adapter): void {
    recorder?.dispose();
    void tool
      .query(['warm', '--json'], 120_000)
      .catch((): undefined => undefined)
      .then((): void => holdNextTake());
  }

  async function getSpeechModels(): Promise<SpeechModels> {
    const r: { ok: true; tool: Adapter } | { ok: false; problem: Problem } = await ready();
    return r.ok && speech ? speech.get() : { state: 'unavailable' };
  }

  /** A recorder waiting for the next Record, model loaded and input closed (docs/TOOL-CONTRACT.md, "Standby"). */
  function holdNextTake(): void {
    if (canHold && warmed && !(job && job.kind === 'record')) recorder?.hold();
  }

  // ---- settings --------------------------------------------------------------

  /** The settings the last run saw, for the first frame (Bootstrap.cachedSettings). Synchronous on purpose (shell.ts, writeJson). */
  function cachedSettings(): SettingsState | null {
    try {
      const saved: { state?: SettingsState; outputDirectory?: string | null } = JSON.parse(fs.readFileSync(settingsCacheFile(), 'utf8'));
      if (!saved.state) return null;
      if (!paths.outputDirectory && typeof saved.outputDirectory === 'string') paths = { outputDirectory: saved.outputDirectory };
      return saved.state;
    } catch {
      return null;
    }
  }

  function remember(state: SettingsState, kept: Private): SettingsState {
    lastState = state;
    paths = kept;
    try {
      fs.mkdirSync(path.dirname(settingsCacheFile()), { recursive: true });
      fs.writeFileSync(`${settingsCacheFile()}.tmp`, JSON.stringify({ state, outputDirectory: kept.outputDirectory }));
      fs.renameSync(`${settingsCacheFile()}.tmp`, settingsCacheFile());
    } catch {
      // The cache only speeds up the next first frame.
    }
    return state;
  }

  const configArgs = (): string[] => ['--json', '--config', configFile()];

  /** A settings document and the inputs, read together, as the page's state. */
  async function compose(tool: Adapter, configAnswer: QueryAnswer): Promise<SettingsResult> {
    if (!configAnswer.ok) return { ok: false, problem: problemOf(configAnswer.error) };
    const inputs: QueryAnswer | null = configAnswer.doc['state'] === 'broken' ? null : await tool.query(['inputs', ...configArgs()], 10_000);
    const view: { state: SettingsState; private: Private } = settingsState(configAnswer.doc, inputs?.ok ? inputs.doc : null, SUGGESTED_FOLDER);
    return { ok: true, state: remember(view.state, view.private) };
  }

  async function getSettings(): Promise<SettingsState> {
    const r: { ok: true; tool: Adapter } | { ok: false; problem: Problem } = await ready();
    if (!r.ok) return { state: 'broken', problem: r.problem };
    const result: SettingsResult = await compose(r.tool, await r.tool.query(['config', 'get', ...configArgs()], 5000));
    return result.ok ? result.state : { state: 'broken', problem: result.problem };
  }

  async function setRaw(args: string[]): Promise<SettingsResult> {
    const r: { ok: true; tool: Adapter } | { ok: false; problem: Problem } = await ready();
    if (!r.ok) return { ok: false, problem: r.problem };
    return compose(r.tool, await r.tool.query(['config', 'set', ...configArgs(), ...args], 5000));
  }

  async function setSettings(patch: unknown): Promise<SettingsResult> {
    const args: { ok: true; args: string[] } | { ok: false; field: string } = patchArgs((patch ?? {}) as SettingsPatch);
    if (!args.ok) return { ok: false, problem: { code: 'INTERNAL', details: `unknown setting ${args.field}` } };
    if (!args.args.length) return lastState ? { ok: true, state: lastState } : { ok: true, state: await getSettings() };
    return setRaw(args.args);
  }

  async function useSuggestedFolder(): Promise<SettingsResult> {
    const folder: string = path.join(app.getPath('music'), SUGGESTED_FOLDER);
    try {
      fs.mkdirSync(folder, { recursive: true });
    } catch (error: unknown) {
      return { ok: false, problem: { code: 'DESTINATION_UNWRITABLE', details: stackOf(error) } };
    }
    return setRaw([`output_directory=${folder}`]);
  }

  async function chooseFolder(): Promise<{ chosen: false } | ({ chosen: true } & SettingsResult)> {
    const win: BrowserWindow | null = getWindow();
    const options = { title: 'Choose where takes are saved', properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>, defaultPath: paths.outputDirectory ?? app.getPath('music') };
    const picked: Electron.OpenDialogReturnValue = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const folder: string | undefined = picked.filePaths[0];
    if (picked.canceled || !folder) return { chosen: false };
    return { chosen: true, ...(await setRaw([`output_directory=${folder}`])) };
  }

  async function resetSettings(): Promise<SettingsResult> {
    const r: { ok: true; tool: Adapter } | { ok: false; problem: Problem } = await ready();
    if (!r.ok) return { ok: false, problem: r.problem };
    return compose(r.tool, await r.tool.query(['config', 'reset', ...configArgs()], 5000));
  }

  async function openSettingsFile(): Promise<{ ok: true } | { ok: false; problem: Problem }> {
    const file: string = configFile();
    if (!fs.existsSync(file)) {
      // Write the settings so there is a file to open: `config set` with no keys writes them (docs/TOOL-CONTRACT.md).
      const r: SettingsResult = await setRaw([]);
      if (!r.ok) return r;
    }
    const failed: string = await shell.openPath(file);
    if (!failed) return { ok: true };
    // No program is set for .yaml files: Notepad, by its absolute path, never through PATH.
    if (system === 'windows') {
      const notepad: string = path.join(process.env['SystemRoot'] ?? 'C:\Windows', 'System32', 'notepad.exe');
      const { spawn } = await import('node:child_process');
      try {
        spawn(notepad, [file], { detached: true, stdio: 'ignore', shell: false }).unref();
        return { ok: true };
      } catch (error: unknown) {
        return { ok: false, problem: { code: 'INTERNAL', details: stackOf(error) } };
      }
    }
    return { ok: false, problem: { code: 'INTERNAL', details: failed } };
  }

  async function listInputs(): Promise<{ ok: true; inputs: InputDevice[] } | { ok: false; problem: Problem }> {
    const r: { ok: true; tool: Adapter } | { ok: false; problem: Problem } = await ready();
    if (!r.ok) return { ok: false, problem: r.problem };
    const answer: QueryAnswer = await r.tool.query(['inputs', ...configArgs()], 10_000);
    return answer.ok ? { ok: true, inputs: inputDevices(answer.doc) } : { ok: false, problem: problemOf(answer.error) };
  }

  async function recover(): Promise<Recovery> {
    const r: { ok: true; tool: Adapter } | { ok: false; problem: Problem } = await ready();
    if (!r.ok) return { repaired: [], unrecoverable: [] };
    const answer: QueryAnswer = await r.tool.query(['recover', ...configArgs()], 20_000);
    return recovery(answer.ok ? answer.doc : null);
  }

  // ---- one take ----------------------------------------------------------------

  async function startRecording(request: unknown): Promise<{ jobId: string; refused?: 'busy' }> {
    if (job) return { jobId: job.jobId, refused: 'busy' };
    const jobId: string = newJobId();
    const abort: AbortController = new AbortController();
    job = { jobId, kind: 'record', abort };
    const r: { ok: true; tool: Adapter } | { ok: false; problem: Problem } = await ready();
    if (!r.ok) {
      job = null;
      setImmediate((): void => send('record:update', { jobId, state: 'failed', problem: r.problem, incomplete: null }));
      return { jobId };
    }
    const seconds: unknown = (request as { seconds?: unknown } | null)?.seconds;
    const overrides: string[] = seconds === null ? ['--untimed'] : typeof seconds === 'string' && /^\d+(\.\d+)?$/.test(seconds) ? ['--seconds', seconds] : [];
    const ctx: RecordContext = newRecordContext(jobId);
    const tool = r.tool;
    const recording = recorder;
    setImmediate((): void => {
      void (async (): Promise<void> => {
        let update: RecordingUpdate;
        try {
          if (!recording) throw new Error('the tool is not started');
          const outcome: JobOutcome = await recording.record(overrides, {
            signal: abort.signal,
            onStall: (stalled: boolean): void => {
              if (ctx.last && ctx.last.state === 'recording') send('record:update', { ...ctx.last, stalled });
            },
            onEvent: (event: ToolEvent): void => {
              const next: RecordingUpdate | null = recordUpdate(event, ctx);
              if (next) send('record:update', next);
            },
          });
          if (outcome.status === 'ok') {
            const saved: { take: Take; file: string } | null = savedTake(outcome.result, '');
            if (saved) {
              const takeId: string = registerTake(saved.file);
              update = { jobId, state: 'saved', take: { ...saved.take, takeId, transcript: ctx.transcript && { ...ctx.transcript, tentative: '' } } };
              if (ctx.transcript) secondPass(tool, saved.file, takeId, jobId);
            } else update = { jobId, state: 'failed', problem: { code: 'TOOL_PROTOCOL', details: JSON.stringify(outcome.result) }, incomplete: null };
          } else if (outcome.status === 'cancelled') update = { jobId, state: 'cancelled' };
          else {
            const partial: { file: string; name: string } | null = keptPartial(outcome.error.details);
            update = { jobId, state: 'failed', problem: problemOf(outcome.error), incomplete: partial ? { takeId: registerTake(partial.file), name: partial.name } : null };
          }
        } catch (error: unknown) {
          update = { jobId, state: 'failed', problem: { code: 'INTERNAL', details: stackOf(error) }, incomplete: null };
        }
        job = null;
        send('record:update', update);
        holdNextTake();
      })();
    });
    return { jobId };
  }

  /** The second pass over a saved take. It runs outside the one-job slot so the next take can start
   * at once; its result replaces the live words when the take is still on screen. */
  function secondPass(tool: Adapter, file: string, takeId: string, jobId: string): void {
    void tool
      .run(['transcribe', '--events', '1', '--', file], { stallMs: 120_000 })
      .then(async (outcome: JobOutcome): Promise<undefined> => {
        // The second-pass model failed its check: the page offers the download again.
        if (outcome.status === 'failed' && outcome.error.code === 'MODEL_DAMAGED') return void speech?.refresh();
        if (outcome.status !== 'ok') return;
        // The take went to the Recycle Bin while its words were being written: they follow it.
        if (!fs.existsSync(file)) return void (await trashSidecars(file));
        const text: unknown = (outcome.result['transcript'] as { text?: unknown } | undefined)?.text;
        if (typeof text === 'string') send('record:update', { jobId, state: 'transcribed', takeId, text });
      })
      .catch((): undefined => undefined);
  }

  /** The transcript files saved beside a take (`<take>.txt`, `<take>.words.json`) go where the take goes. */
  async function trashSidecars(file: string): Promise<void> {
    for (const extension of ['.txt', '.words.json']) {
      const sidecar: string = file.replace(/\.wav$/i, extension);
      if (sidecar !== file && fs.existsSync(sidecar)) await shell.trashItem(sidecar).catch((): undefined => undefined);
    }
  }

  /** Stop and cancel are the same request to the tool: its input closes. It keeps any audio it captured, because a take is the person's work. */
  function stopRecording(jobId: unknown): void {
    if (job && job.kind === 'record' && job.jobId === jobId) job.abort.abort();
  }

  // ---- review ------------------------------------------------------------------

  async function playTake(takeId: unknown): Promise<{ jobId: string; refused?: 'busy' }> {
    if (job) return { jobId: job.jobId, refused: 'busy' };
    const jobId: string = newJobId();
    const file: string | undefined = typeof takeId === 'string' ? takes.get(takeId) : undefined;
    if (!file || !fs.existsSync(file)) {
      setImmediate((): void => send('play:update', { jobId, state: 'failed', problem: { code: 'TAKE_MISSING', details: 'The take is no longer in the folder.' } }));
      return { jobId };
    }
    const r: { ok: true; tool: Adapter } | { ok: false; problem: Problem } = await ready();
    if (!r.ok) {
      setImmediate((): void => send('play:update', { jobId, state: 'failed', problem: r.problem }));
      return { jobId };
    }
    const abort: AbortController = new AbortController();
    job = { jobId, kind: 'play', abort };
    const tool = r.tool;
    const last: { position: number } = { position: 0 };
    setImmediate((): void => {
      void (async (): Promise<void> => {
        let update: PlaybackUpdate;
        try {
          const outcome: JobOutcome = await tool.run(['play', '--events', '1', '--', file], {
            signal: abort.signal,
            onEvent: (event: ToolEvent): void => {
              const next: PlaybackUpdate | null = playbackUpdate(event, jobId, last);
              if (next) send('play:update', next);
            },
          });
          update = outcome.status === 'ok' ? { jobId, state: 'done' } : outcome.status === 'cancelled' ? { jobId, state: 'cancelled' } : { jobId, state: 'failed', problem: problemOf(outcome.error) };
        } catch (error: unknown) {
          update = { jobId, state: 'failed', problem: { code: 'INTERNAL', details: stackOf(error) } };
        }
        job = null;
        send('play:update', update);
      })();
    });
    return { jobId };
  }

  function stopPlayback(jobId: unknown): void {
    if (job && job.kind === 'play' && job.jobId === jobId) job.abort.abort();
  }

  async function trashTake(takeId: unknown): Promise<{ ok: true } | { ok: false; problem: Problem }> {
    const file: string | undefined = typeof takeId === 'string' ? takes.get(takeId) : undefined;
    if (!file || !fs.existsSync(file)) return { ok: false, problem: { code: 'TAKE_MISSING', details: 'The take is no longer in the folder.' } };
    if (job?.kind === 'play') {
      job.abort.abort();
      const deadline: number = Date.now() + 3000;
      while (job && Date.now() < deadline) await new Promise((r: (value: unknown) => void): NodeJS.Timeout => setTimeout(r, 25));
    }
    try {
      // The Recycle Bin only. A failure leaves the file where it is (the spec never deletes another way).
      await shell.trashItem(file);
      takes.delete(takeId as string);
      await trashSidecars(file);
      return { ok: true };
    } catch (error: unknown) {
      return { ok: false, problem: { code: 'TRASH_FAILED', details: stackOf(error) } };
    }
  }

  function showTake(takeId: unknown): void {
    const file: string | undefined = typeof takeId === 'string' ? takes.get(takeId) : undefined;
    if (file && fs.existsSync(file)) {
      shell.showItemInFolder(file);
      return;
    }
    const target: FolderToOpen = folderToOpen(paths.outputDirectory);
    if (target.ok) void shell.openPath(target.folder);
  }

  async function openFolder(): Promise<{ ok: true } | { ok: false; problem: Problem }> {
    const target: FolderToOpen = folderToOpen(paths.outputDirectory);
    if (!target.ok) return target;
    const failed: string = await shell.openPath(target.folder);
    return failed ? { ok: false, problem: { code: 'INTERNAL', details: failed } } : { ok: true };
  }

  function openPrivacySettings(): void {
    if (system === 'windows') void shell.openExternal('ms-settings:privacy-microphone');
  }

  function registerIpc({ handle, ipcMain, trusted }: { handle: Handle; ipcMain: IpcMain; trusted: (event: IpcMainEvent) => boolean }): void {
    handle('settings:get', (): Promise<SettingsState> => getSettings());
    handle('settings:set', (patch: unknown): Promise<SettingsResult> => setSettings(patch));
    handle('settings:use-suggested', (): Promise<SettingsResult> => useSuggestedFolder());
    handle('settings:choose-folder', (): Promise<{ chosen: false } | ({ chosen: true } & SettingsResult)> => chooseFolder());
    handle('settings:reset', (): Promise<SettingsResult> => resetSettings());
    handle('settings:open-file', (): Promise<{ ok: true } | { ok: false; problem: Problem }> => openSettingsFile());
    handle('inputs:list', (): Promise<{ ok: true; inputs: InputDevice[] } | { ok: false; problem: Problem }> => listInputs());
    handle('takes:recover', (): Promise<Recovery> => recover());
    handle('record:start', (request: unknown): Promise<{ jobId: string; refused?: 'busy' }> => startRecording(request));
    handle('play:start', (takeId: unknown): Promise<{ jobId: string; refused?: 'busy' }> => playTake(takeId));
    handle('take:trash', (takeId: unknown): Promise<{ ok: true } | { ok: false; problem: Problem }> => trashTake(takeId));
    handle('folder:open', (): Promise<{ ok: true } | { ok: false; problem: Problem }> => openFolder());
    handle('models:get', (): Promise<SpeechModels> => getSpeechModels());
    ipcMain.on('models:download', (event: Electron.IpcMainEvent): void => {
      if (trusted(event)) speech?.download();
    });
    ipcMain.on('models:cancel', (event: Electron.IpcMainEvent): void => {
      if (trusted(event)) speech?.cancel();
    });
    ipcMain.on('record:stop', (event: Electron.IpcMainEvent, jobId: unknown): void => {
      if (trusted(event)) stopRecording(jobId);
    });
    ipcMain.on('record:cancel', (event: Electron.IpcMainEvent, jobId: unknown): void => {
      if (trusted(event)) stopRecording(jobId);
    });
    ipcMain.on('play:stop', (event: Electron.IpcMainEvent, jobId: unknown): void => {
      if (trusted(event)) stopPlayback(jobId);
    });
    ipcMain.on('take:show', (event: Electron.IpcMainEvent, takeId: unknown): void => {
      if (trusted(event)) showTake(takeId);
    });
    ipcMain.on('privacy:open', (event: Electron.IpcMainEvent): void => {
      if (trusted(event)) openPrivacySettings();
    });
    ipcMain.on('notices:open', (event: Electron.IpcMainEvent): void => {
      if (!trusted(event)) return;
      // Packaged: resources/THIRD-PARTY-NOTICES.txt (scripts/package.ts); development: the source file.
      const file: string = app.isPackaged ? path.join(process.resourcesPath, 'THIRD-PARTY-NOTICES.txt') : path.join(projectDir, 'third-party', 'THIRD-PARTY-NOTICES.txt');
      void shell.openPath(file);
    });
  }

  // Every time the quit question was due while a take was recorded, for --diagnostics:
  // whether it was shown, or answered for a quiet request (no question, the take carries on) or by
  // the development-only QA_QUIT_ANSWERS list, which a test uses in place of a person.
  let quitAsks: { at: string; quiet: boolean; shown: boolean; answer: 'keep' | 'stop'; buttons: string[]; defaultId: number | null; cancelId: number | null }[] = [];
  let qaAnswers: ('keep' | 'stop')[] = !app.isPackaged ? (process.env['QA_QUIT_ANSWERS'] ?? '').split(',').filter((a: string): a is 'keep' | 'stop' => a === 'keep' || a === 'stop') : [];
  /** The next scripted answer in a development run, or null to ask the person. */
  const qaAnswer = (): 'keep' | 'stop' | null => (qaAnswers.length ? ((qaAnswers.shift() as 'keep' | 'stop') ?? null) : null);

  /** Quitting while recording: ask, unless the request came from a launch that asked for no focus. Stopping saves the take. */
  async function confirmQuitDuringJob(win: BrowserWindow | null, { quiet }: { quiet: boolean }): Promise<boolean> {
    if (!job) return true;
    if (job.kind === 'play') {
      job.abort.abort();
      return true;
    }
    if (quiet) {
      quitAsks.push({ at: new Date().toISOString(), quiet: true, shown: false, answer: 'keep', buttons: [], defaultId: null, cancelId: null });
      return false;
    }
    const order: { buttons: string[]; defaultId: number; cancelId: number } = questionButtons(system, { action: STOP_AND_QUIT, cancel: KEEP_RECORDING });
    const question = {
      type: 'question' as const,
      ...order,
      noLink: true,
      message: 'A take is being recorded.',
      detail: 'Quitting stops the take and saves it first.',
    };
    const answered: 'keep' | 'stop' | null = qaAnswer();
    const response: number = answered === null ? (win && !win.isDestroyed() ? await dialog.showMessageBox(win, question) : await dialog.showMessageBox(question)).response : order.buttons.indexOf(answered === 'stop' ? STOP_AND_QUIT : KEEP_RECORDING);
    quitAsks.push({ at: new Date().toISOString(), quiet: false, shown: answered === null, answer: order.buttons[response] === STOP_AND_QUIT ? 'stop' : 'keep', buttons: order.buttons, defaultId: order.defaultId, cancelId: order.cancelId });
    if (order.buttons[response] !== STOP_AND_QUIT) return false;
    job.abort.abort();
    const deadline: number = Date.now() + STOP_GRACE_MS;
    while (job && Date.now() < deadline) await new Promise((r: (value: unknown) => void): NodeJS.Timeout => setTimeout(r, 50));
    return true;
  }

  function diagnostics(): Record<string, unknown> {
    return {
      system,
      tool: located.ok ? { source: located.source, binary: located.binary, helpers: located.helpers } : { source: null, error: located.details },
      status: current,
      job: job ? { jobId: job.jobId, kind: job.kind } : null,
      standby: recorder?.holding ?? false,
      speechModels: speech?.state ?? null,
      quitAsks,
      settings: lastState ? lastState.state : null,
      takes: takes.size,
    };
  }

  /** Before the app quits: stop the standby recorder and a model download (its part file stays). */
  function dispose(): void {
    recorder?.dispose();
    speech?.dispose();
  }

  return {
    start,
    dispose,
    status,
    statusNow,
    cachedSettings,
    registerIpc,
    confirmQuitDuringJob,
    diagnostics,
    get jobRunning(): boolean {
      return Boolean(job);
    },
    get recording(): boolean {
      return job?.kind === 'record';
    },
  };
}
