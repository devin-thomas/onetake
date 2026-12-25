// The adapter's two calls against the tool in docs/TOOL-CONTRACT.md: a short
// capabilities question, and a job that streams events. No Electron in here,
// so the tests drive it with the stand-in tool on every system.
//
// Starting the tool and owning its lifetime is @uppercut-labs/electron-child-process-runner:
// absolute executable, argument array, no shell and no window; stdin kept open as the cancel
// channel and closed to cancel; stdout and stderr always drained, with a bounded stderr tail;
// the process tree killed if it is still there after the grace period (a process group on
// macOS and Linux, taskkill /T on Windows); ELECTRON_RUN_AS_NODE never reaches the tool.
//
// What it guarantees the rest of the shell:
//   - the tool's stdout is read as a stream of capped lines and every line is
//     checked; a line that is not JSON, a line over the cap, events out of order
//     or a first event that is not `hello` end the job as TOOL_PROTOCOL or
//     TOOL_INCOMPATIBLE, and the pipe is still drained to the end;
//   - exactly one outcome per call: ok, cancelled or failed with a code;
//   - unknown event types and unknown fields are ignored, as the contract asks;
//   - no hello within `helloMs` is TOOL_STALLED; a job with no event for
//     `stallMs` is reported as stalled (onStall) but never killed by the adapter:
//     a slow disk is legitimate, and the person can always cancel.
import { spawn as spawnChild } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { startProcess } from '@uppercut-labs/electron-child-process-runner';
import type { LineReader, Outcome, RunningProcess } from '@uppercut-labs/electron-child-process-runner';
import { MAJOR, SCHEMA_CAPABILITIES, SCHEMA_EVENTS } from './contract.ts';
import { createLineReader } from '@uppercut-labs/electron-child-process-runner';
import type { Located } from './locate.ts';
import type { ToolEvent } from './progress.ts';
import type { CapabilitiesAnswer, Capabilities, ToolError } from './status.ts';
import type Stream from 'node:stream';

export { MAJOR, SCHEMA_CAPABILITIES, SCHEMA_EVENTS };
const TERMINAL: ReadonlySet<string> = new Set(['result', 'error', 'cancelled']);

export const DEFAULTS = { helloMs: 5000, capabilitiesMs: 10_000, maxLineBytes: 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024, stallMs: 30_000, graceMs: 3000 };
export type Limits = typeof DEFAULTS;

function majorOf(version: unknown): number | null {
  const match: RegExpExecArray | null = /^(\d+)\./.exec(String(version ?? ''));
  return match ? Number(match[1]) : null;
}

export type JobOutcome = { status: 'ok'; result: ToolEvent } | { status: 'cancelled' } | { status: 'failed'; error: ToolError };

export type JobHooks = {
  onEvent?: (event: ToolEvent) => void;
  onStall?: (stalled: boolean) => void;
  signal?: AbortSignal;
  /** Time the tool gets to finish after its input closes before it is killed. Default `graceMs`; a recorder filling a long timed take with silence needs more. */
  stopGraceMs?: number;
  /** No event for this long is reported as stalled. Default `stallMs`. */
  stallMs?: number;
  /** Called once the tool has started, with a way to send it one line on its input (`go` to a
   * `record --standby`). The line is refused (false) once the input is closed. */
  onSpawn?: (send: (line: string) => boolean) => void;
};

export type QueryAnswer = { ok: true; doc: Record<string, unknown> } | { ok: false; error: ToolError };

export type AdapterOptions = {
  located: Extract<Located, { ok: true }>;
  cwd: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  limits?: Partial<Limits>;
};

export function createAdapter(options: AdapterOptions) {
  const limits: Limits = { ...DEFAULTS, ...(options.limits ?? {}) };
  const { located, cwd }: AdapterOptions = options;

  function spawn(args: string[], onStdout: (chunk: Buffer) => void, onChild?: (child: ChildProcess) => void): RunningProcess {
    return startProcess({
      command: located.command,
      args: [...located.prefixArgs, ...args],
      cwd,
      ...(options.env ? { env: options.env } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
      graceMs: limits.graceMs,
      onStdout,
      // The runner's own spawn, kept so a line can be written to the tool's input.
      ...(onChild
        ? {
            spawn: (command: string, spawnArgs: readonly string[], spawnOptions: Parameters<typeof spawnChild>[2]): ChildProcess => {
              let child: ChildProcess = spawnChild(command, spawnArgs, spawnOptions);
              onChild(child);
              return child;
            },
          }
        : {}),
    });
  }

  /** Writes one line to the tool's input while it is open. */
  const lineSender = (child: ChildProcess): (line: string) => boolean => (line: string): boolean => {
    const input: Stream.Writable | null = child.stdin;
    if (!input || input.destroyed || input.writableEnded) return false;
    input.write(`${line}\n`);
    return true;
  };

  const detailsOf = (outcome: Outcome, details: Record<string, unknown>): { exitCode: number | null; stderrTail: string } => ({ ...details, exitCode: outcome.exitCode, stderrTail: outcome.stderrTail.slice(-2000) });

  /** One JSON document on stdout, then exit 0. Never longer than `capabilitiesMs`. */
  async function capabilities(extraArgs: string[] = []): Promise<CapabilitiesAnswer> {
    let chunks: Buffer[] = [];
    let bytes: number = 0;
    const tool: RunningProcess = spawn(['--capabilities', ...extraArgs], (chunk: Buffer<ArrayBufferLike>): void => {
      if (bytes < limits.maxLineBytes) chunks.push(chunk);
      bytes += chunk.length;
    });
    const timer: NodeJS.Timeout = setTimeout((): void => tool.kill(), limits.capabilitiesMs);
    const outcome: Outcome = await tool.done;
    clearTimeout(timer);
    const fail = (code: string, message: string, details: Record<string, unknown> = {}): CapabilitiesAnswer => ({ ok: false, error: { code, message, details: detailsOf(outcome, details) } });
    if (outcome.spawnError) return fail('TOOL_NOT_FOUND', outcome.spawnError);
    if (outcome.escalated) return fail('TOOL_STALLED', `no capabilities within ${limits.capabilitiesMs} ms`);
    if (bytes > limits.maxLineBytes) return fail('TOOL_PROTOCOL', `capabilities answer over ${limits.maxLineBytes} bytes`);
    let doc: Capabilities | null;
    try {
      doc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Capabilities | null;
    } catch {
      return fail('TOOL_INCOMPATIBLE', 'the capabilities answer is not JSON');
    }
    if (doc?.schema !== SCHEMA_CAPABILITIES || majorOf(doc.schema_version) !== MAJOR) return fail('TOOL_INCOMPATIBLE', `capabilities schema ${String(doc?.schema)} ${String(doc?.schema_version)}`);
    if (!Array.isArray(doc.events) || !doc.events.includes(MAJOR)) return fail('TOOL_INCOMPATIBLE', `the tool does not speak events ${MAJOR}`, { events: doc.events });
    if (outcome.exitCode !== 0) return fail('TOOL_CRASHED', `capabilities exited ${outcome.exitCode}`);
    return { ok: true, capabilities: doc };
  }

  /**
   * One job. Resolves with { status: 'ok', result } | { status: 'cancelled' } | { status: 'failed', error }.
   * `args` are the whole argument list after the executable, the subcommand and `--events 1`
   * included (paths absolute, inputs after `--`).
   */
  async function run(args: string[], hooks: JobHooks = {}): Promise<JobOutcome> {
    let expectSeq: number = 0;
    let terminal: ToolEvent | null = null;
    let problem: { code: string; message: string } | null = null;
    let helloSeen: boolean = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let stalled: boolean = false;
    let tool: RunningProcess | null = null;
    let helloTimer: ReturnType<typeof setTimeout> | undefined;

    const fault = (code: string, message: string): void => {
      if (problem || terminal) return;
      problem = { code, message };
      reader.stop();
      tool?.stop('protocol');
    };
    const watch = (): void => {
      clearTimeout(stallTimer);
      if (stalled) {
        stalled = false;
        hooks.onStall?.(false);
      }
      stallTimer = setTimeout((): void => {
        stalled = true;
        hooks.onStall?.(true);
      }, hooks.stallMs ?? limits.stallMs);
    };

    const reader: LineReader = createLineReader({
      maxLineBytes: limits.maxLineBytes,
      maxTotalBytes: limits.maxTotalBytes,
      onOverflow: (kind: 'line' | 'total'): void => fault('TOOL_PROTOCOL', kind === 'line' ? `a line over ${limits.maxLineBytes} bytes` : `over ${limits.maxTotalBytes} bytes of output`),
      onLine: (line: string): void => {
        if (!line.trim()) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return fault('TOOL_PROTOCOL', `a line that is not JSON: ${line.slice(0, 80)}`);
        }
        if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { type?: unknown }).type !== 'string') return fault('TOOL_PROTOCOL', 'an event without a type');
        const event: ToolEvent = parsed as ToolEvent;
        if (terminal) return fault('TOOL_PROTOCOL', `"${event.type}" after the terminal event`);
        if (event.seq !== expectSeq) return fault('TOOL_PROTOCOL', `seq ${String(event.seq)} where ${expectSeq} was due`);
        expectSeq += 1;
        if (!helloSeen) {
          if (event.type !== 'hello') return fault('TOOL_PROTOCOL', `the first event is "${event.type}", not hello`);
          helloSeen = true;
          clearTimeout(helloTimer);
          if (event['schema'] !== SCHEMA_EVENTS || majorOf(event['schema_version']) !== MAJOR) return fault('TOOL_INCOMPATIBLE', `events schema ${String(event['schema'])} ${String(event['schema_version'])}`);
        }
        watch();
        if (TERMINAL.has(event.type)) {
          terminal = event;
          clearTimeout(stallTimer);
        }
        try {
          hooks.onEvent?.(event);
        } catch {
          // A consumer fault must not stop the stream.
        }
      },
    });

    const started: RunningProcess = spawn(args, (chunk: Buffer<ArrayBufferLike>): void => reader.push(chunk), hooks.onSpawn ? (child: ChildProcess): void | undefined => hooks.onSpawn?.(lineSender(child)) : undefined);
    tool = started;
    helloTimer = setTimeout((): void => {
      if (!helloSeen) fault('TOOL_STALLED', `no hello within ${limits.helloMs} ms`);
    }, limits.helloMs);

    const onAbort = (): void => started.stop('cancelled', hooks.stopGraceMs ?? limits.graceMs);
    if (hooks.signal) {
      if (hooks.signal.aborted) onAbort();
      else hooks.signal.addEventListener('abort', onAbort, { once: true });
    }

    const outcome: Outcome = await started.done;
    clearTimeout(helloTimer);
    clearTimeout(stallTimer);
    hooks.signal?.removeEventListener('abort', onAbort);
    reader.end();
    if (outcome.stopReason || outcome.exitCode !== 0) started.sweep();

    const fail = (code: string, message: string, details: Record<string, unknown> = {}): JobOutcome => ({ status: 'failed', error: { code, message, details: { ...detailsOf(outcome, details), exitSignal: outcome.exitSignal } } });
    const found: { code: string; message: string } | null = problem as { code: string; message: string } | null;
    const end: ToolEvent | null = terminal as ToolEvent | null;
    if (outcome.spawnError) return fail('TOOL_NOT_FOUND', outcome.spawnError);
    if (found) return fail(found.code, found.message);
    if (end?.type === 'result') return { status: 'ok', result: end };
    if (end?.type === 'cancelled') return { status: 'cancelled' };
    if (end?.type === 'error') {
      const details: unknown = end['details'];
      return { status: 'failed', error: { code: String(end['code'] ?? 'UNKNOWN'), message: String(end['message'] ?? ''), details: details !== null && typeof details === 'object' ? (details as Record<string, unknown>) : {} } };
    }
    // No terminal event: a cancel we asked for that the tool could not report, or a crash.
    if (outcome.stopReason === 'cancelled') return { status: 'cancelled' };
    return fail('TOOL_CRASHED', 'the tool ended without an outcome');
  }

  /**
   * A one-shot call whose whole stdout is one JSON document (`config get --json`, `inputs --json`).
   * Exit 0 with a document is ok; exit 1 with `{"error":{code,message}}` is that error.
   */
  async function query(args: string[], ms: number): Promise<QueryAnswer> {
    let chunks: Buffer[] = [];
    let bytes: number = 0;
    const tool: RunningProcess = spawn(args, (chunk: Buffer<ArrayBufferLike>): void => {
      if (bytes < limits.maxLineBytes) chunks.push(chunk);
      bytes += chunk.length;
    });
    const timer: NodeJS.Timeout = setTimeout((): void => tool.kill(), ms);
    const outcome: Outcome = await tool.done;
    clearTimeout(timer);
    const fail = (code: string, message: string, details: Record<string, unknown> = {}): QueryAnswer => ({ ok: false, error: { code, message, details: detailsOf(outcome, details) } });
    if (outcome.spawnError) return fail('TOOL_NOT_FOUND', outcome.spawnError);
    if (outcome.escalated) return fail('TOOL_STALLED', `no answer within ${ms} ms`);
    if (bytes > limits.maxLineBytes) return fail('TOOL_PROTOCOL', `answer over ${limits.maxLineBytes} bytes`);
    let doc: unknown;
    try {
      doc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return fail(outcome.exitCode === 0 ? 'TOOL_PROTOCOL' : 'TOOL_CRASHED', `the answer is not JSON (exit ${String(outcome.exitCode)})`);
    }
    if (doc === null || typeof doc !== 'object') return fail('TOOL_PROTOCOL', 'the answer is not a JSON object');
    const error: { code?: unknown; message?: unknown; details?: unknown } | undefined = (doc as { error?: { code?: unknown; message?: unknown; details?: unknown } }).error;
    if (outcome.exitCode !== 0) {
      if (error && typeof error.code === 'string') return { ok: false, error: { code: error.code, message: String(error.message ?? ''), details: detailsOf(outcome, typeof error.details === 'object' && error.details ? (error.details as Record<string, unknown>) : {}) } };
      return fail('TOOL_CRASHED', `exited ${String(outcome.exitCode)} without an error`);
    }
    return { ok: true, doc: doc as Record<string, unknown> };
  }

  return { capabilities, run, query };
}

export type Adapter = ReturnType<typeof createAdapter>;
