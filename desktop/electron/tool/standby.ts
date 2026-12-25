// Takes start on a recorder that was started before Record was pressed (docs/TOOL-CONTRACT.md,
// "Standby"): `record --standby` loads the live transcription model and waits, input closed,
// for a `go` line. Pressing Record then costs the line instead of a process start and a model
// load, so the first words show about a second sooner. No Electron in here; tested against the
// stand-in tool in test/standby.test.ts.
import type { Adapter, JobOutcome } from './adapter.ts';
import type { ToolEvent } from './progress.ts';

export type TakeHooks = {
  onEvent: (event: ToolEvent) => void;
  onStall: (stalled: boolean) => void;
  signal: AbortSignal;
};

export type RecorderOptions = {
  /** The record call without this take's timer flags: `record --events 1 --config FILE`. */
  args: () => string[];
  stopGraceMs: number;
  stallMs: number;
};

type Held = {
  outcome: Promise<JobOutcome>;
  abort: AbortController;
  send: ((line: string) => boolean) | null;
  hooks: TakeHooks | null;
  exited: boolean;
};

/** What a standby says before its take starts; anything else answers the `go`. */
function beforeGo(event: ToolEvent): boolean {
  return event.type === 'hello' || (event.type === 'stage' && event['stage'] === 'standby');
}

export function createRecorder(tool: Adapter, options: RecorderOptions) {
  let held: Held | null = null;

  /** Starts a standby when none is waiting. */
  function hold(): void {
    if (held) return;
    const abort: AbortController = new AbortController();
    let h: Held = { outcome: Promise.resolve({ status: 'cancelled' }), abort, send: null, hooks: null, exited: false };
    h.outcome = tool.run([...options.args(), '--standby'], {
      signal: abort.signal,
      stopGraceMs: options.stopGraceMs,
      stallMs: options.stallMs,
      onSpawn: (send: (line: string) => boolean): (line: string) => boolean => (h.send = send),
      onEvent: (event: ToolEvent): void | undefined => h.hooks?.onEvent(event),
      onStall: (stalled: boolean): void | undefined => h.hooks?.onStall(stalled),
    });
    void h.outcome.then((): void => {
      h.exited = true;
      if (held === h) held = null;
    });
    held = h;
  }

  /**
   * One take with these timer flags (`--untimed`, `--seconds S` or none): on the standby when
   * one is waiting, otherwise on a recorder started now. A standby that is gone before it
   * answers the `go` is replaced by a fresh recorder, so the take still starts.
   */
  async function record(timer: string[], hooks: TakeHooks): Promise<JobOutcome> {
    let h: Held | null = held;
    held = null;
    if (h && !h.exited && h.send) {
      let answered: boolean = false;
      h.hooks = {
        ...hooks,
        onEvent: (event: ToolEvent): void => {
          if (!beforeGo(event)) answered = true;
          hooks.onEvent(event);
        },
      };
      const onAbort = (): void => h.abort.abort();
      if (hooks.signal.aborted) onAbort();
      else hooks.signal.addEventListener('abort', onAbort, { once: true });
      if (!h.send(['go', ...timer].join(' '))) h.abort.abort();
      const outcome: JobOutcome = await h.outcome;
      hooks.signal.removeEventListener('abort', onAbort);
      if (answered || hooks.signal.aborted) return outcome;
    } else if (h) h.abort.abort();
    return tool.run([...options.args(), ...timer], { signal: hooks.signal, stopGraceMs: options.stopGraceMs, stallMs: options.stallMs, onEvent: hooks.onEvent, onStall: hooks.onStall });
  }

  /** Stops the standby; its tool sees its input close before `go` and leaves without a file. */
  function dispose(): void {
    held?.abort.abort();
    held = null;
  }

  return {
    hold,
    record,
    dispose,
    /** Whether a standby is waiting, for diagnostics. */
    get holding(): boolean {
      return Boolean(held && !held.exited);
    },
  };
}

export type Recorder = ReturnType<typeof createRecorder>;
