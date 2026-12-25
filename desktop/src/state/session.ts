// OneTake's state, outside React (store.ts): the settings, the tool's status, and where the one
// take stands. An update made in an event handler is applied in the same task as the input, so
// Stop is acknowledged on the next frame and the level meter never trails its value.
// Every call to the shell goes through here; components only read and call.
//
// The words are not here: problems.ts holds them, keyed by the codes the shell sends.
import type {
  Bootstrap,
  DesktopBridge,
  InputDevice,
  LaunchRequest,
  PlaybackUpdate,
  Problem,
  RecordingUpdate,
  Recovery,
  Settings,
  SettingsPatch,
  SettingsResult,
  SettingsState,
  SpeechModels,
  Take,
  ToolStatus,
  Transcript,
} from '../bridge';
import { assertNever } from './assert-never';
import { isToolCode } from './problems';
import { read, write } from './storage';
import { createStore, useStore, type Store } from './store';

/** The audio kept when a take failed part-way, by the shell's opaque id. */
export type Kept = {
  takeId: string;
  name: string;
};

export type Level = {
  takeName: string;
  seconds: number;
  target: number | null;
  peak: number;
  clipped: boolean;
  stalled: boolean;
  mode: 'mono' | 'stereo';
  transcript: Transcript | null;
};

/** The words to show for the phase: live while recording and saving, then the take's own.
 * A take that ended with no words shows none, rather than a promise of words. */
export function transcriptOf(phase: Phase): { transcript: Transcript; live: boolean } | null {
  if (phase.kind === 'recording' || phase.kind === 'finalizing') {
    const transcript: Transcript | null | undefined = phase.level?.transcript;
    return transcript ? { transcript, live: true } : null;
  }
  if (phase.kind === 'saved' || phase.kind === 'reviewing') {
    const transcript: Transcript | null | undefined = phase.take.transcript;
    if (!transcript || (!transcript.committed && !transcript.tentative.trim())) return null;
    return { transcript, live: false };
  }
  return null;
}

export type PlayView = {
  state: 'idle' | 'opening' | 'playing' | 'done';
  jobId: string | null;
  position: number;
  total: number;
};

export type Phase =
  | { kind: 'ready' }
  /** Checking the settings (preparing) or opening the microphone. */
  | { kind: 'starting'; jobId: string; opening: boolean; lineAt: number | null }
  | { kind: 'count-in'; jobId: string; remaining: number; total: number }
  | { kind: 'recording'; jobId: string; level: Level }
  | { kind: 'finalizing'; jobId: string; level: Level | null; lineAt: number | null }
  | { kind: 'saved'; take: Take }
  | { kind: 'reviewing'; take: Take; play: PlayView; trashing: boolean; problem: Problem | null; repeated: boolean }
  /** A take or an action failed. `kept` is the audio kept from a take that failed part-way. */
  | { kind: 'problem'; problem: Problem; kept: Kept | null; repeated: boolean };

export type FieldName = 'input' | 'channels' | 'monoChannel' | 'countIn' | 'session' | 'timer' | 'folder' | 'inputs';

export type FieldError = {
  code: string;
  /** The change to send again (CONFIG_UNWRITABLE's Try again). */
  retry: SettingsPatch | null;
};

export type Notice = {
  id: number;
  text: string;
  /** RECOVERY_FAILED: the folder holds what could not be repaired. Undo: the cue was cleared. */
  action: 'open-folder' | 'undo' | null;
  undo?: (() => void) | undefined;
};

export type SessionState = {
  tool: ToolStatus;
  /** null until the first answer, when the shell had nothing cached. */
  settings: SettingsState | null;
  /** The first answer has taken longer than 150 ms. */
  settingsSlow: boolean;
  phase: Phase;
  notice: Notice | null;
  /** The last take's failure code, to say when the same thing happens twice. */
  lastFailure: string | null;
  /** A blocking problem that was still there after Try again. */
  repeatedBlocker: string | null;
  /** A timed take for this launch only (`--seconds`), never saved. */
  launchSeconds: string | null;
  /** What is typed in the timer's seconds field and not yet saved. */
  timerDraft: string | null;
  /** The timer's switch as the person just set it, while the change is on its way. */
  timerPending: boolean | null;
  inputs: { state: 'idle' | 'loading' | 'ok' | 'failed'; list: InputDevice[] };
  errors: Partial<Record<FieldName, FieldError | undefined>>;
  /** First run: "Use this folder" failed. */
  firstRunProblem: Problem | null;
  /** A launch asked to record as soon as the app is ready. */
  pendingRecord: boolean;
  /** The speech models behind the words, as the shell last reported them. */
  models: SpeechModels;
  /** The person chose Not now on the offer, so the take area no longer makes it; Settings does. */
  modelsDeclined: boolean;
};

/** The offer's Not now, kept with the page's saved state. */
const OFFER_KEY: string = 'onetake.speech-models-offer.v1';
type StoredOffer = { v: 1; declined: boolean };

const store: Store<SessionState> = createStore<SessionState>({
  tool: { state: 'checking', code: null, details: null },
  settings: null,
  settingsSlow: false,
  phase: { kind: 'ready' },
  notice: null,
  lastFailure: null,
  repeatedBlocker: null,
  launchSeconds: null,
  timerDraft: null,
  timerPending: null,
  inputs: { state: 'idle', list: [] },
  errors: {},
  firstRunProblem: null,
  pendingRecord: false,
  models: { state: 'checking' },
  modelsDeclined: false,
});

let bridge: DesktopBridge | null = null;
let recovered: boolean = false;
let noticeIds: number = 0;
let cueListeners: Set<(cue: string) => void> = new Set<(cue: string) => void>();

const set: (next: SessionState | ((current: SessionState) => SessionState)) => void = store.set;
const get: () => SessionState = store.get;

// ---------------------------------------------------------------- reading ---

export function okSettings(s: SessionState = get()): Settings | null {
  return (s.settings && s.settings.state !== 'broken' ? s.settings.settings : null);
}

/** What stops a take from starting now, as a code; 'loading' before the settings are known. */
export function blocker(s: SessionState = get()): string | null {
  if (s.tool.state === 'damaged') return s.tool.code ?? 'TOOL_NOT_FOUND';
  if (!s.settings) return 'loading';
  if (s.settings.state === 'broken') return 'CONFIG_BROKEN';
  if (s.settings.state === 'first-run') return 'first-run';
  const settings: Settings = s.settings.settings;
  return settings.folder?.problem ?? (settings.folder ? null : 'DESTINATION_UNSET') ?? settings.session.problem ?? settings.input.problem;
}

export const busy = (phase: Phase = get().phase) => phase.kind === 'starting' || phase.kind === 'count-in' || phase.kind === 'recording' || phase.kind === 'finalizing';

export function timerView(s: SessionState = get()): { on: boolean; value: string; forLaunch: boolean; error: string | null } {
  const saved: { enabled: boolean; seconds: string } = okSettings(s)?.timer ?? { enabled: false, seconds: '5' };
  const forLaunch: boolean = s.launchSeconds !== null;
  // A length the recorder refused turns the timer on, so the field with the refused value shows.
  return { on: s.timerPending ?? (forLaunch || saved.enabled || s.errors.timer !== undefined), value: s.timerDraft ?? s.launchSeconds ?? saved.seconds, forLaunch, error: s.errors.timer?.code ?? null };
}

// ---------------------------------------------------------------- startup ---

export function startSession(desktop: DesktopBridge, boot: Bootstrap): void {
  bridge = desktop;
  set((s: SessionState): SessionState => ({ ...s, tool: boot.tool, settings: boot.cachedSettings, modelsDeclined: read<StoredOffer>(OFFER_KEY)?.declined === true }));
  desktop.onRecording(onRecording);
  desktop.onPlayback(onPlayback);
  desktop.onLaunch(applyLaunch);
  desktop.onSpeechModels(adoptModels);
  void desktop.getSpeechModels().then(adoptModels);
  applyLaunch(boot.launch);
  // Nothing waits on the tool before the first paint: the cached settings drew it; this refreshes.
  const slow: NodeJS.Timeout = setTimeout((): void => set((s: SessionState): SessionState => (s.settings ? s : { ...s, settingsSlow: true })), 150);
  void desktop.getSettings().then((state: SettingsState): void => {
    clearTimeout(slow);
    adoptSettings(state);
  });
}

function adoptSettings(state: SettingsState): void {
  // The tool's first check now runs after the window opens: when it fails, the settings answer
  // carries the tool's code. That is the recorder missing or damaged, not a broken settings file.
  if (state.state === 'broken' && isToolCode(state.problem.code)) {
    const { code, details }: Problem = state.problem;
    set((s: SessionState): SessionState => ({ ...s, tool: { state: 'damaged', code, details }, settingsSlow: false }));
    return;
  }
  set((s: SessionState): SessionState => ({ ...s, settings: state, settingsSlow: false }));
  if (state.state === 'ok' && !recovered) {
    recovered = true;
    void recover();
  }
  maybeLaunchRecord();
}

async function recover(): Promise<void> {
  if (!bridge) return;
  const { repaired, unrecoverable }: Recovery = await bridge.recover();
  let parts: string[] = [];
  if (repaired.length) parts.push(`Recovered ${repaired.length} unfinished ${repaired.length === 1 ? 'take' : 'takes'}.`);
  if (unrecoverable.length) parts.push(`${unrecoverable.length} couldn’t be recovered.`);
  if (parts.length) set((s: SessionState): SessionState => ({ ...s, notice: { id: ++noticeIds, text: parts.join(' '), action: unrecoverable.length ? 'open-folder' : null } }));
}

export function onLaunchCue(listener: (cue: string) => void): () => undefined {
  cueListeners.add(listener);
  return (): undefined => void cueListeners.delete(listener);
}

function applyLaunch(request: LaunchRequest): void {
  if (request.cue !== null) cueListeners.forEach((l: (cue: string) => void): void => l(request.cue ?? ''));
  set((s: SessionState): SessionState => ({ ...s, launchSeconds: request.seconds ?? s.launchSeconds, timerDraft: request.seconds !== null ? null : s.timerDraft, pendingRecord: s.pendingRecord || request.record }));
  maybeLaunchRecord();
}

function maybeLaunchRecord(): void {
  const s: SessionState = get();
  if (!s.pendingRecord || blocker(s) !== null) return;
  if (s.phase.kind !== 'ready' && s.phase.kind !== 'saved') return;
  set({ ...s, pendingRecord: false });
  void record();
}

export async function refreshSettings(byPerson: boolean = false): Promise<void> {
  if (!bridge) return;
  const before: string | null = blocker();
  const state: SettingsState = await bridge.getSettings();
  adoptSettings(state);
  const after: string | null = blocker();
  set((s: SessionState): SessionState => ({ ...s, repeatedBlocker: byPerson && after !== null && after === before ? after : null, phase: s.phase.kind === 'problem' && after === null ? { kind: 'ready' } : s.phase }));
}

// ----------------------------------------------------------------- a take ---

export async function record(): Promise<void> {
  const s: SessionState = get();
  if (!bridge || busy(s.phase)) return;
  if (s.phase.kind === 'reviewing') {
    // Recording from Review keeps the take, as Keep does.
    if (s.phase.play.jobId && (s.phase.play.state === 'opening' || s.phase.play.state === 'playing')) bridge.stopPlayback(s.phase.play.jobId);
    if (s.phase.trashing) return;
  }
  if (blocker(s) !== null) return;
  if (!(await commitTimer())) return;
  const now: SessionState = get();
  if (busy(now.phase)) return;
  const placeholder: string = `pending-${Date.now()}`;
  set({ ...now, phase: { kind: 'starting', jobId: placeholder, opening: false, lineAt: null }, notice: null });
  const request: { seconds: string } | { seconds?: never } = now.launchSeconds !== null ? { seconds: now.launchSeconds } : {};
  const { jobId, refused }: { jobId: string; refused?: 'busy' } = await bridge.startRecording(request);
  if (refused) {
    set((cur: SessionState): SessionState => (cur.phase.kind === 'starting' && cur.phase.jobId === placeholder ? { ...cur, phase: { kind: 'ready' } } : cur));
    return;
  }
  // Stopped before the id came back: the shell still gets the request.
  if (stoppedEarly.delete(placeholder)) {
    bridge.cancelRecording(jobId);
    return;
  }
  set((cur: SessionState): SessionState => ('jobId' in cur.phase && cur.phase.jobId === placeholder ? { ...cur, phase: { ...cur.phase, jobId } as Phase } : cur));
}

let stoppedEarly: Set<string> = new Set<string>();

/** Stop: harmless in every state. Before capture it leaves no file; after, the take is finished. */
export function stop(): void {
  const s: SessionState = get();
  if (!bridge) return;
  const phase: Phase = s.phase;
  switch (phase.kind) {
    case 'starting':
    case 'count-in':
      if (phase.jobId.startsWith('pending-')) stoppedEarly.add(phase.jobId);
      else bridge.cancelRecording(phase.jobId);
      set({ ...s, phase: { kind: 'ready' } });
      return;
    case 'recording':
      bridge.stopRecording(phase.jobId);
      // Acknowledged in the same task as the key or click.
      set({ ...s, phase: { kind: 'finalizing', jobId: phase.jobId, level: phase.level, lineAt: null } });
      holdLineAfter('finalizing', phase.jobId);
      return;
    case 'reviewing':
      if (phase.play.jobId && (phase.play.state === 'opening' || phase.play.state === 'playing')) {
        bridge.stopPlayback(phase.play.jobId);
        set({ ...s, phase: { ...phase, play: { ...phase.play, state: 'idle', jobId: null } } });
      }
      return;
    case 'ready':
    case 'finalizing':
    case 'saved':
    case 'problem':
      // Nothing is running that Stop could end.
      return;
    default:
      return assertNever(phase);
  }
}

// A wait line ("Opening the microphone", "Saving the take") shows only once its wait passes
// 150 ms, and once shown it stays at least 300 ms, so it never flickers: the update that would
// replace it is held until then. Updates are absolute, so the latest held one is enough.
let held: RecordingUpdate | null = null;
let heldTimer: ReturnType<typeof setTimeout> | null = null;

function holdLineAfter(kind: 'starting' | 'finalizing', jobId: string): void {
  setTimeout((): void => {
    set((s: SessionState): SessionState => (s.phase.kind === kind && s.phase.jobId === jobId && s.phase.lineAt === null && (kind === 'finalizing' || (s.phase.kind === 'starting' && s.phase.opening)) ? { ...s, phase: { ...s.phase, lineAt: performance.now() } } : s));
  }, 150);
}

function lineAt(phase: Phase): number | null {
  return phase.kind === 'starting' || phase.kind === 'finalizing' ? phase.lineAt : null;
}

function onRecording(update: RecordingUpdate): void {
  if (update.state === 'transcribed') return transcribed(update.takeId, update.text);
  const s: SessionState = get();
  const phase: Phase = s.phase;
  if (!('jobId' in phase) || phase.jobId !== update.jobId || !busy(phase)) return; // a take the person already stopped
  const shown: number | null = lineAt(phase);
  const leaving: boolean = !(phase.kind === 'starting' && (update.state === 'preparing' || update.state === 'opening')) && !(phase.kind === 'finalizing' && update.state === 'finalizing');
  if (shown !== null && leaving && performance.now() - shown < 300) {
    held = update;
    if (!heldTimer)
      heldTimer = setTimeout((): void => {
        heldTimer = null;
        const next: RecordingUpdate | null = held;
        held = null;
        if (!next) return;
        set((st: SessionState): SessionState => (st.phase.kind === 'starting' || st.phase.kind === 'finalizing' ? { ...st, phase: { ...st.phase, lineAt: null } } : st));
        onRecording(next);
      }, Math.max(0, 300 - (performance.now() - shown)));
    return;
  }
  apply(update);
}

function apply(update: RecordingUpdate): void {
  const s: SessionState = get();
  const phase: Phase = s.phase;
  if (!('jobId' in phase)) return;
  switch (update.state) {
    case 'preparing':
      return;
    case 'count-in':
      set({ ...s, phase: { kind: 'count-in', jobId: update.jobId, remaining: update.remaining, total: update.total } });
      return;
    case 'opening':
      set({ ...s, phase: { kind: 'starting', jobId: update.jobId, opening: true, lineAt: null } });
      holdLineAfter('starting', update.jobId);
      return;
    case 'recording': {
      const level: Level = { takeName: update.takeName, seconds: update.seconds, target: update.targetSeconds, peak: update.peak, clipped: update.clipped, stalled: update.stalled, mode: update.input.mode, transcript: update.transcript };
      if (phase.kind === 'finalizing') {
        set({ ...s, phase: { ...phase, level } });
        return;
      }
      set({ ...s, phase: { kind: 'recording', jobId: update.jobId, level } });
      return;
    }
    case 'finalizing':
      if (phase.kind === 'finalizing') return;
      set({ ...s, phase: { kind: 'finalizing', jobId: update.jobId, level: phase.kind === 'recording' ? phase.level : null, lineAt: null } });
      holdLineAfter('finalizing', update.jobId);
      return;
    case 'saved':
      set({ ...s, phase: { kind: 'saved', take: update.take }, lastFailure: null });
      maybeLaunchRecord();
      return;
    case 'cancelled':
      set({ ...s, phase: { kind: 'ready' } });
      return;
    case 'transcribed':
      return;
    case 'failed': {
      // A timer the recorder refused is shown at the timer itself, where it is fixed.
      if (update.problem.code === 'TIMER_INVALID') {
        set({ ...s, phase: { kind: 'ready' }, errors: { ...s.errors, timer: { code: 'TIMER_INVALID', retry: null } } });
        return;
      }
      const repeated: boolean = s.lastFailure === update.problem.code;
      set({ ...s, phase: { kind: 'problem', problem: update.problem, kept: update.incomplete, repeated }, lastFailure: update.problem.code });
      return;
    }
  }
}

/** The second pass finished: its words replace the live ones while that take is on screen. */
function transcribed(takeId: string, text: string): void {
  set((s: SessionState): SessionState => {
    const phase: Phase = s.phase;
    if ((phase.kind !== 'saved' && phase.kind !== 'reviewing') || phase.take.takeId !== takeId) return s;
    return { ...s, phase: { ...phase, take: { ...phase.take, transcript: { committed: text, tentative: '', final: true } } } };
  });
}

/** Next: the take stays where it is and the app is ready for the next one. */
export function next(): void {
  const s: SessionState = get();
  const phase: Phase = s.phase;
  if (phase.kind === 'reviewing') {
    if (phase.trashing) return;
    if (phase.play.jobId && (phase.play.state === 'opening' || phase.play.state === 'playing')) bridge?.stopPlayback(phase.play.jobId);
  }
  if (phase.kind === 'saved' || phase.kind === 'reviewing' || phase.kind === 'problem') set({ ...s, phase: { kind: 'ready' } });
}

// ------------------------------------------------------------------ review ---

export async function review(): Promise<void> {
  const s: SessionState = get();
  const phase: Phase = s.phase;
  if (phase.kind === 'saved') {
    set({ ...s, phase: { kind: 'reviewing', take: phase.take, play: { state: 'idle', jobId: null, position: 0, total: phase.take.seconds }, trashing: false, problem: null, repeated: false } });
    await play();
  } else if (phase.kind === 'reviewing') {
    if (phase.play.state === 'opening' || phase.play.state === 'playing') stop();
    else await play();
  }
}

export async function play(): Promise<void> {
  const s: SessionState = get();
  const phase: Phase = s.phase;
  if (!bridge || phase.kind !== 'reviewing' || phase.trashing) return;
  const placeholder: string = `pending-${Date.now()}`;
  const repeated: boolean = phase.problem?.code === 'PLAYBACK_FAILED';
  set({ ...s, phase: { ...phase, problem: null, repeated, play: { state: 'opening', jobId: placeholder, position: 0, total: phase.take.seconds } } });
  const { jobId, refused }: { jobId: string; refused?: 'busy' } = await bridge.playTake(phase.take.takeId);
  set((cur: SessionState): SessionState => {
    if (cur.phase.kind !== 'reviewing' || cur.phase.play.jobId !== placeholder) return cur;
    return { ...cur, phase: { ...cur.phase, play: refused ? { ...cur.phase.play, state: 'idle', jobId: null } : { ...cur.phase.play, jobId } } };
  });
}

function onPlayback(update: PlaybackUpdate): void {
  const s: SessionState = get();
  const phase: Phase = s.phase;
  if (phase.kind !== 'reviewing' || phase.play.jobId !== update.jobId) return;
  const play: PlayView = phase.play;
  switch (update.state) {
    case 'opening':
      return;
    case 'playing':
      set({ ...s, phase: { ...phase, play: { ...play, state: 'playing', position: Math.max(play.position, update.position), total: update.total } } });
      return;
    case 'done':
      set({ ...s, phase: { ...phase, play: { ...play, state: 'done', jobId: null, position: play.total } } });
      return;
    case 'cancelled':
      set({ ...s, phase: { ...phase, play: { ...play, state: 'idle', jobId: null } } });
      return;
    case 'failed':
      set({ ...s, phase: { ...phase, play: { ...play, state: 'idle', jobId: null }, problem: update.problem, repeated: phase.repeated } });
      return;
  }
}

/** Moves the take to the Recycle Bin, where it can be restored: no confirmation, and no shortcut that could trash a take when focus moves. */
export async function trash(): Promise<void> {
  const s: SessionState = get();
  const phase: Phase = s.phase;
  if (!bridge || phase.kind !== 'reviewing' || phase.trashing) return;
  if (phase.play.jobId && (phase.play.state === 'opening' || phase.play.state === 'playing')) bridge.stopPlayback(phase.play.jobId);
  const repeated: boolean = phase.problem?.code === 'TRASH_FAILED';
  set({ ...s, phase: { ...phase, trashing: true, problem: null, repeated, play: { ...phase.play, state: 'idle', jobId: null } } });
  const result: { ok: true } | { ok: false; problem: Problem } = await bridge.trashTake(phase.take.takeId);
  set((cur: SessionState): SessionState => {
    if (cur.phase.kind !== 'reviewing') return cur;
    if (result.ok) return { ...cur, phase: { kind: 'ready' }, notice: { id: ++noticeIds, text: `Moved ${phase.take.name} to the Recycle Bin.`, action: null } };
    return { ...cur, phase: { ...cur.phase, trashing: false, problem: result.problem } };
  });
}

export function showTake(takeId: string): void {
  bridge?.showTake(takeId);
}

export async function openFolder(): Promise<void> {
  if (!bridge) return;
  const result: { ok: true } | { ok: false; problem: Problem } = await bridge.openFolder();
  if (!result.ok) failAction(result.problem);
}

function failAction(problem: Problem): void {
  set((s: SessionState): SessionState => (busy(s.phase) ? s : { ...s, phase: { kind: 'problem', problem, kept: null, repeated: s.phase.kind === 'problem' && s.phase.problem.code === problem.code } }));
  void refreshSettings();
}

export function dismissNotice(): void {
  set((s: SessionState): SessionState => ({ ...s, notice: null }));
}

/** A one-line notice in the take area, the same style for every notice (the cue cleared, with Undo). */
export function showNotice(text: string, undo?: () => void): void {
  set((s: SessionState): SessionState => ({ ...s, notice: { id: ++noticeIds, text, action: undo ? 'undo' : null, undo } }));
}

// ----------------------------------------------------------------- settings ---

function settled(result: SettingsResult, field: FieldName | null, patch: SettingsPatch | null): boolean {
  if (result.ok) {
    set((s: SessionState): SessionState => ({ ...s, errors: field ? { ...s.errors, [field]: undefined } : s.errors, repeatedBlocker: null, firstRunProblem: null }));
    adoptSettings(result.state);
    set((s: SessionState): SessionState => (s.phase.kind === 'problem' && blocker(s) === null && isSettingsCode(s.phase.problem.code) ? { ...s, phase: { kind: 'ready' } } : s));
    return true;
  }
  if (field) set((s: SessionState): SessionState => ({ ...s, errors: { ...s.errors, [field]: { code: result.problem.code, retry: patch } } }));
  return false;
}

function isSettingsCode(code: string): boolean {
  return /^(DESTINATION_|INPUT_|SESSION_|TIMER_|CONFIG_)/.test(code);
}

/** One change, applied at once. A refused value is shown at its field and changes nothing. */
export async function patch(field: FieldName, change: SettingsPatch): Promise<boolean> {
  if (!bridge) return false;
  return settled(await bridge.setSettings(change), field, change);
}

export async function retryField(field: FieldName): Promise<void> {
  if (field === 'folder') return chooseFolder();
  const retry: SettingsPatch | null | undefined = get().errors[field]?.retry;
  if (retry) await patch(field, retry);
}

export function clearFieldError(field: FieldName): void {
  set((s: SessionState): SessionState => (s.errors[field] ? { ...s, errors: { ...s.errors, [field]: undefined } } : s));
}

export async function useDefaultInput(): Promise<void> {
  await patch('input', { input: 'default' });
}

export async function chooseFolder(): Promise<void> {
  if (!bridge) return;
  const result: { chosen: false } | ({ chosen: true } & SettingsResult) = await bridge.chooseFolder();
  if (result.chosen) settled(result, 'folder', null);
}

export async function useSuggestedFolder(): Promise<void> {
  if (!bridge) return;
  const result: SettingsResult = await bridge.useSuggestedFolder();
  if (!result.ok) set((s: SessionState): SessionState => ({ ...s, firstRunProblem: result.problem }));
  else settled(result, null, null);
}

export async function openSettingsFile(): Promise<boolean> {
  if (!bridge) return false;
  const result: { ok: true } | { ok: false; problem: Problem } = await bridge.openSettingsFile();
  if (!result.ok) failAction(result.problem);
  return result.ok;
}

export async function resetSettings(): Promise<void> {
  if (!bridge) return;
  settled(await bridge.resetSettings(), null, null);
}

export async function loadInputs(): Promise<void> {
  if (!bridge) return;
  set((s: SessionState): SessionState => ({ ...s, inputs: { ...s.inputs, state: 'loading' } }));
  const result: { ok: true; inputs: InputDevice[] } | { ok: false; problem: Problem } = await bridge.listInputs();
  set((s: SessionState): SessionState => ({ ...s, inputs: result.ok ? { state: 'ok', list: result.inputs } : { state: 'failed', list: s.inputs.list }, errors: { ...s.errors, inputs: result.ok ? undefined : { code: result.problem.code, retry: null } } }));
}

export function openPrivacySettings(): void {
  bridge?.openPrivacySettings();
}

// -------------------------------------------------------------------- timer ---

export function typeTimer(value: string): void {
  set((s: SessionState): SessionState => ({ ...s, timerDraft: value, errors: { ...s.errors, timer: undefined } }));
}

/** Saves what is typed in the seconds field. False when it was refused (shown at the field). */
export async function commitTimer(): Promise<boolean> {
  const s: SessionState = get();
  if (s.timerDraft === null) return s.errors.timer === undefined;
  const value: string = s.timerDraft.trim();
  const saved: string | undefined = okSettings(s)?.timer.seconds;
  if (s.launchSeconds === null && value === saved) {
    set({ ...s, timerDraft: null });
    return true;
  }
  const ok: boolean = await patch('timer', { timerSeconds: value, timerEnabled: true });
  set((cur: SessionState): SessionState => (ok ? { ...cur, timerDraft: null, launchSeconds: null } : cur));
  return ok;
}

export async function toggleTimer(): Promise<boolean> {
  const s: SessionState = get();
  if (busy(s.phase)) return false;
  const view: { on: boolean; value: string; forLaunch: boolean; error: string | null } = timerView(s);
  if (view.on) {
    set({ ...s, launchSeconds: null, timerDraft: null, timerPending: false, errors: { ...s.errors, timer: undefined } });
    if (okSettings(s)?.timer.enabled) await patch('timer', { timerEnabled: false });
    set((cur: SessionState): SessionState => ({ ...cur, timerPending: null }));
    return false;
  }
  set({ ...s, timerPending: true });
  const ok: boolean = await patch('timer', { timerEnabled: true });
  set((cur: SessionState): SessionState => ({ ...cur, timerPending: null }));
  return ok;
}

// ------------------------------------------------------------ speech models ---

function adoptModels(next: SpeechModels): void {
  set((s: SessionState): SessionState => {
    // A download the person started just finished: say so once, where the offer was.
    const installed: boolean = s.models.state === 'downloading' && next.state === 'ready';
    return { ...s, models: next, notice: installed ? { id: ++noticeIds, text: 'The speech models are ready. Your next take shows your words.', action: null } : s.notice };
  });
}

/** Downloads the models that are missing or damaged; progress arrives through the shell. */
export function downloadModels(): void {
  const state: SpeechModels['state'] = get().models.state;
  if (state === 'needed' || state === 'failed') bridge?.downloadSpeechModels();
}

/** Stops the download. What arrived is kept, and the next download carries on from it. */
export function cancelModelsDownload(): void {
  bridge?.cancelSpeechModelsDownload();
}

/** Not now: the take area stops offering the models, for good; Settings still offers them. */
export function declineModels(): void {
  write(OFFER_KEY, { v: 1, declined: true } satisfies StoredOffer);
  set((s: SessionState): SessionState => ({ ...s, modelsDeclined: true }));
}

/** What the take area shows about the models: the offer and a failure until Not now, and a
 * download the person started, always. */
export function modelsLine(s: SessionState = get()): Extract<SpeechModels, { state: 'needed' | 'failed' | 'downloading' }> | null {
  const models: SpeechModels = s.models;
  switch (models.state) {
    case 'downloading':
      return models;
    case 'needed':
    case 'failed':
      return s.modelsDeclined ? null : models;
    case 'checking':
    case 'ready':
    case 'unavailable':
      return null;
    default:
      return assertNever(models);
  }
}

// ------------------------------------------------------------------- details ---

/** Copies developer text for whoever repairs the app. The button that asked says "Copied" itself. */
export async function copyDetails(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // No clipboard: the words on screen still say what happened.
    return false;
  }
}

// ---------------------------------------------------------------- for React ---

export function useSession<T>(selector: (s: SessionState) => T): T {
  return useStore(store, selector);
}
export function sessionState(): SessionState {
  return get();
}
export type { Take };
