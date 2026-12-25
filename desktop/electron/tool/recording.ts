// OneTake's half of the tool seam that needs no Electron: turning onetake-cli's documents and
// events (docs/TOOL-CONTRACT.md) into what the page is told (src/bridge.ts), and the page's
// settings changes into `config set` arguments. Plain functions, tested in test/recording.test.ts.
// The page never sees a path: the paths in the tool's answers stay in `Private`.
import type { InputDevice, InputSelection, PlaybackUpdate, RecordingUpdate, Settings, SettingsPatch, SettingsState, Take, Transcript } from '../../src/bridge.ts';
import type { ToolEvent } from './progress.ts';

type Doc = Record<string, unknown>;

function obj(v: unknown): Doc {
  return (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Doc) : {});
}
function str(v: unknown): string | null {
  return (typeof v === 'string' ? v : null);
}
function num(v: unknown): number | null {
  return (typeof v === 'number' && Number.isFinite(v) ? v : null);
}
function bool(v: unknown): boolean {
  return v === true;
}
function codeOf(v: unknown): string | null {
  if (typeof v === 'string' && v) return v;
  const code: unknown = obj(v)['code'];
  return typeof code === 'string' && code ? code : null;
}

/** What the shell keeps from the settings: the paths the page never sees. */
export type Private = {
  outputDirectory: string | null;
};

const NO_INPUT: InputSelection = { mode: 'default', key: null, name: null, problem: null, channels: null, sampleRate: null, stereoAvailable: false };

export function inputSelection(inputsDoc: Doc | null, pinned: boolean): InputSelection {
  if (!inputsDoc) return { ...NO_INPUT, mode: pinned ? 'pinned' : 'default' };
  const sel: Doc = obj(inputsDoc['selection']);
  return {
    mode: sel['mode'] === 'pinned' ? 'pinned' : 'default',
    key: str(sel['key']),
    name: str(sel['name']),
    problem: codeOf(sel['problem']),
    channels: num(sel['channels']),
    sampleRate: num(sel['sample_rate']),
    stereoAvailable: bool(sel['stereo_available']),
  };
}

export function inputDevices(inputsDoc: Doc): InputDevice[] {
  const list: unknown[] = Array.isArray(inputsDoc['inputs']) ? (inputsDoc['inputs'] as unknown[]) : [];
  let out: InputDevice[] = [];
  for (const item of list) {
    const d: Doc = obj(item);
    const key: string | null = str(d['key']);
    const name: string | null = str(d['name']);
    if (!key || !name) continue;
    out.push({ key, name, isDefault: bool(d['is_default']), channels: num(d['channels']), sampleRate: num(d['sample_rate']) });
  }
  return out;
}

/**
 * The page's view of a settings document and an inputs document. `suggestedFolderName` is the
 * folder first run offers (Music\OneTake). Returns the paths separately.
 */
export function settingsState(configDoc: Doc, inputsDoc: Doc | null, suggestedFolderName: string): { state: SettingsState; private: Private } {
  const state: string | null = str(configDoc['state']);
  if (state === 'broken' || !configDoc['config']) {
    const problem: Doc = obj(configDoc['problem']);
    return { state: { state: 'broken', problem: { code: codeOf(problem) ?? 'CONFIG_BROKEN', details: str(problem['message']) ?? 'The settings file could not be read.' } }, private: { outputDirectory: null } };
  }
  const config: Doc = obj(configDoc['config']);
  const derived: Doc = obj(configDoc['derived']);
  const outputDirectory: string | null = str(config['output_directory']);
  const destinationName: string | null = str(derived['destination_name']);
  const settings: Settings = {
    folder: outputDirectory ? { name: destinationName ?? lastName(outputDirectory), problem: codeOf(derived['destination_problem']) } : null,
    session: { name: str(derived['session_name']) ?? '', custom: str(config['session_name_override']) !== null, problem: codeOf(derived['session_problem']) },
    nextTakeName: str(derived['next_take_name']),
    input: inputSelection(inputsDoc, config['pinned_input'] !== null && config['pinned_input'] !== undefined),
    monoChannel: num(config['mono_channel']) ?? 1,
    channelMode: config['channel_mode'] === 'stereo' ? 'stereo' : 'mono',
    timer: { enabled: bool(config['timer_enabled']), seconds: str(config['timer_seconds']) ?? '5.25' },
    countInSeconds: num(config['count_in_seconds']) ?? 0,
  };
  if (state === 'missing' || !outputDirectory) return { state: { state: 'first-run', settings, suggestedFolder: { name: suggestedFolderName } }, private: { outputDirectory } };
  return { state: { state: 'ok', settings }, private: { outputDirectory } };
}

/** The last part of a folder path, for a folder named only by the tool's path. */
export function lastName(folder: string): string {
  const parts: string[] = folder.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? folder;
}

/** `config set` arguments for a change from the page. Refuses keys or values the contract does not know. */
export function patchArgs(patch: SettingsPatch): { ok: true; args: string[] } | { ok: false; field: string } {
  let args: string[] = [];
  const p: Doc = obj(patch);
  for (const [key, value] of Object.entries(p)) {
    if (value === undefined) continue;
    switch (key) {
      case 'sessionName':
        if (value !== null && typeof value !== 'string') return { ok: false, field: key };
        args.push(`session_name_override=${value ?? ''}`);
        break;
      case 'input':
        if (typeof value !== 'string' || !value) return { ok: false, field: key };
        args.push(`pinned_input=${value}`);
        break;
      case 'monoChannel':
        if (typeof value !== 'number' || !Number.isInteger(value)) return { ok: false, field: key };
        args.push(`mono_channel=${value}`);
        break;
      case 'channelMode':
        if (value !== 'mono' && value !== 'stereo') return { ok: false, field: key };
        args.push(`channel_mode=${value}`);
        break;
      case 'timerEnabled':
        if (typeof value !== 'boolean') return { ok: false, field: key };
        args.push(`timer_enabled=${value}`);
        break;
      case 'timerSeconds':
        if (typeof value !== 'string') return { ok: false, field: key };
        args.push(`timer_seconds=${value}`);
        break;
      case 'countInSeconds':
        if (typeof value !== 'number' || !Number.isInteger(value)) return { ok: false, field: key };
        args.push(`count_in_seconds=${value}`);
        break;
      default:
        return { ok: false, field: key };
    }
  }
  return { ok: true, args };
}

/** What a recording job has said so far, kept between events. */
export type RecordContext = {
  jobId: string;
  input: { name: string; sampleRate: number; channels: number; mode: 'mono' | 'stereo'; monoChannel: number } | null;
  targetSeconds: number | null;
  takeName: string;
  countInTotal: number;
  /** The last `recording` update, for a stall notice. */
  last: RecordingUpdate | null;
  /** Live words so far; null until the recorder sends the first transcript event. */
  transcript: Transcript | null;
};

export function newRecordContext(jobId: string): RecordContext {
  return { jobId, input: null, targetSeconds: null, takeName: '', countInTotal: 0, last: null, transcript: null };
}

/** One non-terminal record event to an update for the page, or null when it changes nothing the page shows. */
export function recordUpdate(event: ToolEvent, ctx: RecordContext): RecordingUpdate | null {
  const { jobId }: RecordContext = ctx;
  switch (event.type) {
    case 'stage': {
      const stage: unknown = event['stage'];
      if (stage === 'preparing') return { jobId, state: 'preparing' };
      if (stage === 'count_in') {
        ctx.countInTotal = num(event['seconds']) ?? 0;
        return { jobId, state: 'count-in', remaining: ctx.countInTotal, total: ctx.countInTotal };
      }
      if (stage === 'opening') return { jobId, state: 'opening' };
      if (stage === 'recording') {
        ctx.targetSeconds = num(event['target_seconds']);
        ctx.takeName = str(event['take_name']) ?? '';
        return remember(ctx, { seconds: 0, peak: 0, clipped: false });
      }
      if (stage === 'finalizing') return { jobId, state: 'finalizing' };
      return null;
    }
    case 'count_in':
      return { jobId, state: 'count-in', remaining: num(event['remaining']) ?? 0, total: ctx.countInTotal };
    case 'input': {
      ctx.input = {
        name: str(event['name']) ?? '',
        sampleRate: num(event['sample_rate']) ?? 0,
        channels: num(event['channels']) ?? 1,
        mode: event['mode'] === 'stereo' ? 'stereo' : 'mono',
        monoChannel: num(event['mono_channel']) ?? 1,
      };
      return null;
    }
    case 'level':
      return remember(ctx, { seconds: num(event['seconds']) ?? 0, peak: Math.min(1, Math.max(0, num(event['peak']) ?? 0)), clipped: bool(event['clipped']) });
    case 'transcript': {
      ctx.transcript = nextTranscript(ctx.transcript, event);
      const before = ctx.last && ctx.last.state === 'recording' ? ctx.last : null;
      if (!before) return null;
      ctx.last = { ...before, transcript: ctx.transcript };
      return ctx.last;
    }
    default:
      return null;
  }
}

function remember(ctx: RecordContext, values: { seconds: number; peak: number; clipped: boolean }): RecordingUpdate {
  const before = ctx.last && ctx.last.state === 'recording' ? ctx.last : null;
  const update: RecordingUpdate = {
    jobId: ctx.jobId,
    state: 'recording',
    takeName: ctx.takeName,
    // Never backwards, whatever arrives.
    seconds: Math.max(values.seconds, before?.seconds ?? 0),
    targetSeconds: ctx.targetSeconds,
    peak: values.peak,
    clipped: values.clipped || Boolean(before?.clipped),
    input: ctx.input ?? { name: '', sampleRate: 0, channels: 1, mode: 'mono', monoChannel: 1 },
    stalled: false,
    transcript: ctx.transcript,
  };
  ctx.last = update;
  return update;
}

/** Applies one `transcript` event: `append` extends the settled words unless `replace` restates them. */
export function nextTranscript(before: Transcript | null, event: ToolEvent): Transcript {
  const replace: string | null = str(event['replace']);
  const committed: string = replace ?? (before?.committed ?? '') + (str(event['append']) ?? '');
  return { committed, tentative: str(event['tentative']) ?? '', final: false };
}

/** The take a `result` event describes, with its path kept apart. */
export function savedTake(result: ToolEvent, takeId: string): { take: Take; file: string } | null {
  const t: Doc = obj(result['take']);
  const file: string | null = str(t['file']);
  const name: string | null = str(t['name']);
  const sampleRate: number | null = num(t['sample_rate']);
  if (!file || !name || !sampleRate) return null;
  const padded: number = num(t['padded_frames']) ?? 0;
  return {
    file,
    take: { takeId, name, seconds: num(t['seconds']) ?? (num(t['frames']) ?? 0) / sampleRate, paddedSeconds: padded / sampleRate, sampleRate, channels: num(t['channels']) ?? 1, clipped: bool(t['clipped']) },
  };
}

/** The audio an `error` event says was kept as a .partial.wav, if any. */
export function keptPartial(details: Record<string, unknown> | undefined): { file: string; name: string } | null {
  const file: string | null = str(details?.['partial_file']);
  const name: string | null = str(details?.['partial_name']);
  return file && name ? { file, name } : null;
}

export function playbackUpdate(event: ToolEvent, jobId: string, last: { position: number }): PlaybackUpdate | null {
  if (event.type === 'stage' && event['stage'] === 'opening') return { jobId, state: 'opening' };
  if (event.type === 'stage' && event['stage'] === 'playing') return { jobId, state: 'playing', position: 0, total: num(event['total_seconds']) ?? 0 };
  if (event.type === 'progress') {
    last.position = Math.max(last.position, num(event['position_seconds']) ?? 0);
    return { jobId, state: 'playing', position: last.position, total: num(event['total_seconds']) ?? 0 };
  }
  return null;
}

/** The recovery document as the page sees it: names only. */
export function recovery(doc: Doc | null): { repaired: string[]; unrecoverable: string[] } {
  if (!doc) return { repaired: [], unrecoverable: [] };
  const names = (v: unknown): string[] => (Array.isArray(v) ? v.map((x): string | null => (typeof x === 'string' ? x : str(obj(x)['name']))).filter((x: string | null): x is string => Boolean(x)) : []);
  return { repaired: names(doc['repaired']), unrecoverable: names(doc['unrecoverable']) };
}

/** Launch flags a person may pass (`--cue=`, `--seconds=`, `--record`), read from one argument list. */
export function launchRequest(argv: readonly string[]): { cue: string | null; seconds: string | null; record: boolean } {
  let cue: string | null = null;
  let seconds: string | null = null;
  let record: boolean = false;
  for (let i: number = 0; i < argv.length; i++) {
    const a: string = argv[i] ?? '';
    if (a.startsWith('--cue=')) cue = a.slice(6);
    else if (a === '--cue' && i + 1 < argv.length) cue = argv[++i] ?? '';
    else if (a.startsWith('--seconds=')) seconds = a.slice(10);
    else if (a === '--seconds' && i + 1 < argv.length) seconds = argv[++i] ?? '';
    else if (a === '--record') record = true;
  }
  if (seconds !== null && !/^\d+(\.\d+)?$/.test(seconds.trim())) seconds = null;
  return { cue, seconds: seconds?.trim() ?? null, record };
}
