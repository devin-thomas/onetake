// The speech models (docs/TOOL-CONTRACT.md, "Speech models"): the tool lists, checks and
// downloads them; this turns its models document and its download's events into the page's
// `SpeechModels` (src/bridge.ts), and runs one download at a time. No Electron in here: tested
// with the stand-in tool in test/models.test.ts.
//
// The page sees a state and byte counts only. The folder, the file names and the addresses in
// the tool's answers stay in this process.
import type { Problem, SpeechModels } from '../../src/bridge.ts';
import type { Adapter, JobOutcome, QueryAnswer } from './adapter.ts';
import type { ToolEvent } from './progress.ts';

type Doc = Record<string, unknown>;

/** The first look at a model file hashes it (about 1.5 GB in all), so the answer may take a while. */
const LIST_MS: number = 120_000;
/** No event from a download for this long is reported as stalled; it is never killed for it. */
const DOWNLOAD_STALL_MS: number = 60_000;

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

/** The models document's `models` list (or a download's result) as the page's state. */
export function speechModels(doc: Doc): SpeechModels {
  if (doc['supported'] === false) return { state: 'unavailable' };
  const list: unknown[] = Array.isArray(doc['models']) ? (doc['models'] as unknown[]) : [];
  if (!list.length) return { state: 'unavailable' };
  let bytes: number = 0;
  let damaged: boolean = false;
  let ready: boolean = true;
  for (const item of list) {
    const model: Doc = item !== null && typeof item === 'object' ? (item as Doc) : {};
    if (model['state'] === 'ready') continue;
    ready = false;
    damaged ||= model['state'] === 'damaged';
    bytes += Math.max(0, num(model['bytes']) - num(model['partial_bytes']));
  }
  return ready ? { state: 'ready' } : { state: 'needed', bytes, damaged };
}

/** A download's `progress` event as the page's state, or null for any other event. */
export function downloadProgress(event: ToolEvent): SpeechModels | null {
  if (event.type !== 'progress') return null;
  const total: number = num(event['total']);
  return total > 0 ? { state: 'downloading', done: Math.min(num(event['bytes']), total), total } : null;
}

function problemOf(error: { code: string; message: string; details?: Record<string, unknown> }): Problem {
  return { code: error.code, details: JSON.stringify(error, null, 2) };
}

export type SpeechModelsOptions = {
  tool: Adapter;
  /** Whether the tool understands `models` (its capabilities list `models`). */
  supported: () => boolean;
  /** Every change of state, for the page. */
  send: (models: SpeechModels) => void;
  /** Both models were just installed: the recorder should pick them up. */
  onInstalled: () => void;
};

export function createSpeechModels({ tool, supported, send, onInstalled }: SpeechModelsOptions) {
  let state: SpeechModels = { state: 'checking' };
  let running: AbortController | null = null;
  let looked: Promise<SpeechModels> | null = null;

  function set(next: SpeechModels): SpeechModels {
    state = next;
    send(next);
    return next;
  }

  async function list(): Promise<SpeechModels> {
    if (!supported()) return { state: 'unavailable' };
    const answer: QueryAnswer = await tool.query(['models', '--json'], LIST_MS);
    return answer.ok ? speechModels(answer.doc) : { state: 'unavailable' };
  }

  /** Looks at the models again. A download in progress owns the state until it ends. */
  async function refresh(): Promise<SpeechModels> {
    const next: SpeechModels = await list();
    return running ? state : set(next);
  }

  /** The state for the page; the first call starts the first look. */
  function get(): Promise<SpeechModels> {
    looked ??= refresh();
    return state.state === 'checking' ? looked : Promise.resolve(state);
  }

  function download(): void {
    if (running || (state.state !== 'needed' && state.state !== 'failed')) return;
    const abort: AbortController = new AbortController();
    running = abort;
    const bytes: number = state.bytes;
    set({ state: 'downloading', done: 0, total: bytes });
    void tool
      .run(['models', 'download', '--events', '1'], {
        signal: abort.signal,
        stallMs: DOWNLOAD_STALL_MS,
        onEvent: (event: ToolEvent): void => {
          const next: SpeechModels | null = downloadProgress(event);
          if (next && running === abort) set(next);
        },
      })
      .catch((error: unknown): JobOutcome => ({ status: 'failed', error: { code: 'INTERNAL', message: String(error) } }))
      .then(async (outcome: JobOutcome): Promise<void> => {
        running = null;
        if (outcome.status === 'ok') {
          const next: SpeechModels = speechModels(outcome.result);
          set(next);
          if (next.state === 'ready') onInstalled();
          return;
        }
        const after: SpeechModels = await list();
        if (outcome.status === 'cancelled' || after.state !== 'needed') set(after);
        else set({ state: 'failed', bytes: after.bytes, problem: problemOf(outcome.error) });
      });
  }

  function cancel(): void {
    running?.abort();
  }

  return {
    get,
    refresh,
    download,
    cancel,
    /** Before the app quits: the tool keeps what it downloaded for the next time. */
    dispose: cancel,
    get state(): SpeechModels {
      return state;
    },
  };
}

export type SpeechModelsControl = ReturnType<typeof createSpeechModels>;
