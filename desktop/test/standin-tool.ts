#!/usr/bin/env node
// A stand-in for the example tool (docs/TOOL-CONTRACT.md), for the tests and for
// running the shell without a built tool (STANDIN_TOOL in electron/tool/index.ts).
// It takes the contract's flags and replays a scenario: a list of steps and an
// exit code. Copy it for a real tool and keep the step kinds; add recordings of
// the real tool's runs as scenarios once it exists.
//
//   node standin-tool.ts [--standin-config=FILE] <the contract's flags>
//
// A scenario is test/scenarios/NAME.json: { "steps": [...], "exit": N, "cancel": "honour" | "ignore" }.
// A step is one of:
//   { "delay_ms": N }                         wait
//   { "event": {...} }                        one event; seq, t_ms and pid are filled in
//   { "event": {...}, "verbatim": true }      exactly as written
//   { "json": {...} }                         one JSON document and a newline (capabilities)
//   { "raw": "text" }                         bytes as written
//   { "noise_bytes": N, "newline_every": M }  N bytes of rubbish
//   { "line_bytes": N }                       one valid event padded to N bytes
//   { "stderr": "text" }
//   { "stage": "working", "staging": true }   make the staging folder beside -o and report it
//   { "publish": true }                       put the staged file in place under the -o name
//   { "grandchild_ms": N }                    start a process that would outlive a kill of this one
//   { "exit": N }                             leave now with this status
//
// Configuration (a JSON file named by --standin-config or STANDIN_CONFIG):
//   capabilities, run   scenario for each kind of call (defaults: capabilities-ok, run-ok)
//   by_command          scenario per subcommand, by its first two words or else its first word
//                       ({ "config": ..., "inputs": ..., "record": ..., "models download": ... }),
//                       over `run`; for a whole shell session
//   speed               divide every delay by this
//   log                 append one JSON line per start ({ pid, argv }) to this file
//   max_life_ms         leave after this long whatever happens (default 120000)
//
// Like the tool, it treats stdin end-of-file or a line `cancel` as a cancel
// request when --stdin-control is given, and never reads stdin otherwise.
//
// With --standby it says hello and `stage: standby`, then waits for a line starting
// `go` before it plays the rest of the scenario (its hello step is skipped). The go
// line is logged ({ pid, go }) when a log is configured.
//
// Two lessons are built in. It leaves from its write callback, so
// its last line is flushed before it exits (a stand-in that called exit after
// write lost the terminal event on Windows pipes). And it exits quietly when its
// reader goes away, as the real tool must.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** One step of a scenario (see above). */
type Step = {
  delay_ms?: number;
  event?: Record<string, unknown>;
  verbatim?: boolean;
  json?: unknown;
  raw?: string;
  noise_bytes?: number;
  newline_every?: number;
  line_bytes?: number;
  stderr?: string;
  stage?: string;
  staging?: boolean;
  publish?: boolean;
  grandchild_ms?: number;
  exit?: number;
};
type Scenario = {
  steps?: Step[];
  exit?: number;
  cancel?: 'honour' | 'ignore';
};
type Config = {
  capabilities?: string;
  run?: string;
  by_command?: Record<string, string>;
  speed?: number;
  log?: string;
  max_life_ms?: number;
};
function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error));
}

const started: number = Date.now();
const argv: string[] = process.argv.slice(2);

let configFile: string | null = process.env['STANDIN_CONFIG'] || null;
let rest: string[] = [];
for (const a of argv) {
  if (a.startsWith('--standin-config=')) configFile = a.slice('--standin-config='.length);
  else rest.push(a);
}
const standby: boolean = rest.includes('--standby');
let config: Config = {};
if (configFile) {
  try {
    config = JSON.parse(fs.readFileSync(configFile, 'utf8')) as Config;
  } catch (error: unknown) {
    process.stderr.write(`standin: cannot read ${configFile}: ${messageOf(error)}\n`);
    process.exit(97);
  }
}

let opts: { capabilities: boolean; events: number | null; stdinControl: boolean; output: string | null; inputs: string[] } = { capabilities: false, events: null, stdinControl: false, output: null, inputs: [] };
for (let i: number = 0, literal: boolean = false; i < rest.length; i++) {
  const a: string = rest[i] ?? '';
  if (literal) opts.inputs.push(a);
  else if (a === '--') literal = true;
  else if (a === '--capabilities') opts.capabilities = true;
  else if (a === '--events') {
    opts.events = Number(rest[++i]);
    opts.stdinControl = true; // onetake-cli always reads stop and cancel from its input in machine mode
  }
  else if (a === '--stdin-control') opts.stdinControl = true;
  else if (a === '-o') opts.output = rest[++i] ?? null;
  else opts.inputs.push(a);
}

if (config.log) {
  try {
    fs.appendFileSync(config.log, `${JSON.stringify({ pid: process.pid, argv: rest, runAsNode: 'ELECTRON_RUN_AS_NODE' in process.env, at: started })}\n`);
  } catch {
    // The log is for tests.
  }
}

setTimeout(() => process.exit(98), config.max_life_ms ?? 120_000).unref();
process.stdout.on('error', () => process.exit(0)); // the reader went away

function write(stream: NodeJS.WriteStream, data: string | Buffer): Promise<void> {
  return new Promise<void>((resolve: (value: void | PromiseLike<void>) => void): boolean => stream.write(data, (): void => resolve()));
}
async function leave(code: number): Promise<void> {
  await write(process.stdout, '');
  process.exit(code);
}

const name: string = opts.capabilities ? (config.capabilities ?? 'capabilities-ok') : (config.by_command?.[opts.inputs.slice(0, 2).join(' ')] ?? config.by_command?.[opts.inputs[0] ?? ''] ?? config.run ?? 'run-ok');
const file: string = path.isAbsolute(name) ? name : path.join(import.meta.dirname, 'scenarios', `${name}.json`);
let scenario: Scenario = {};
try {
  scenario = JSON.parse(fs.readFileSync(file, 'utf8')) as Scenario;
} catch (error: unknown) {
  process.stderr.write(`standin: no scenario ${file}: ${messageOf(error)}\n`);
  process.exit(96);
}
const speed: number = config.speed ?? 1;

let seq: number = 0;
let staging: string | null = null;
let finished: boolean = false;

function event(body: Record<string, unknown>): string {
  return `${JSON.stringify({ ...body, seq: seq++, t_ms: Date.now() - started, ...(body['type'] === 'hello' ? { pid: process.pid } : {}) })}\n`;
}

function cleanUp(): void {
  if (staging) fs.rmSync(staging, { recursive: true, force: true });
  staging = null;
}

let goLine: ((line: string) => void) | null = null;
const went: Promise<void> = new Promise<void>((resolve: (value: void | PromiseLike<void>) => void): void => {
  goLine = (line: string): void => {
    goLine = null;
    if (config.log) {
      try {
        fs.appendFileSync(config.log, `${JSON.stringify({ pid: process.pid, go: line })}\n`);
      } catch {
        // The log is for tests.
      }
    }
    resolve();
  };
});
function takeGo(buffer: string): void {
  const line: string | undefined = buffer.split('\n').slice(0, -1).find((l: string): boolean => /^go(\s|$)/.test(l.trim()));
  if (line !== undefined) goLine?.(line.trim());
}

// Cancel requests, as the contract describes them.
if (opts.stdinControl && scenario.cancel !== 'ignore') {
  let buffer: string = '';
  const cancel = async (reason: string): Promise<void> => {
    if (finished) return;
    finished = true;
    cleanUp();
    await write(process.stdout, event({ type: 'cancelled', reason }));
    await leave(130);
  };
  process.stdin.on('data', (chunk: Buffer): void => {
    buffer += chunk.toString('utf8');
    if (buffer.split('\n').some((line: string): boolean => line.trim() === 'cancel')) void cancel('command');
    else takeGo(buffer);
  });
  process.stdin.on('end', (): undefined => void cancel('stdin_closed'));
  process.stdin.on('error', (): undefined => void cancel('stdin_closed'));
} else if (opts.stdinControl) {
  let buffer: string = '';
  process.stdin.on('data', (chunk: Buffer): void => takeGo((buffer += chunk.toString('utf8'))));
  process.stdin.on('error', (): void => {});
}

async function play(): Promise<void> {
  let steps: Step[] = scenario.steps ?? [];
  if (standby) {
    const hello: Step | undefined = steps.find((step: Step): boolean => step.event?.['type'] === 'hello');
    await write(process.stdout, event(hello?.event ?? { type: 'hello', schema: 'onetake-events', schema_version: '1.0', tool: 'onetake-cli', tool_version: '0.1.0' }));
    await write(process.stdout, event({ type: 'stage', stage: 'standby' }));
    await went;
    steps = steps.filter((step: Step): boolean => step !== hello);
  }
  for (const step of steps) {
    if (finished) return;
    if (step.delay_ms !== undefined) await new Promise((r: (value: unknown) => void): NodeJS.Timeout => setTimeout(r, (step.delay_ms ?? 0) / speed));
    else if (step.event) await write(process.stdout, step.verbatim ? `${JSON.stringify(step.event)}\n` : event(step.event));
    else if (step.json) await write(process.stdout, `${JSON.stringify(step.json)}\n`);
    else if (step.raw !== undefined) await write(process.stdout, step.raw);
    else if (step.noise_bytes) {
      const every: number = step.newline_every ?? 0;
      let left: number = step.noise_bytes;
      while (left > 0) {
        const size: number = Math.min(left, 64 * 1024);
        let chunk: Buffer<ArrayBuffer> = Buffer.alloc(size, 0x7a);
        if (every) for (let i: number = every - 1; i < size; i += every) chunk[i] = 0x0a;
        await write(process.stdout, chunk);
        left -= size;
      }
    } else if (step.line_bytes) {
      const base: string = event({ type: 'unknown-padding', pad: '' });
      const pad: string = 'x'.repeat(Math.max(0, step.line_bytes - base.length));
      seq -= 1;
      await write(process.stdout, event({ type: 'unknown-padding', pad }));
    } else if (step.stderr !== undefined) await write(process.stderr, step.stderr);
    else if (step.stage) {
      let body: Record<string, unknown> = { type: 'stage', stage: step.stage };
      if (step.staging && opts.output) {
        const name: string = `.onetake-${crypto.randomBytes(16).toString('hex')}.tmp`;
        staging = path.join(path.dirname(path.resolve(opts.output)), name);
        fs.mkdirSync(staging);
        fs.writeFileSync(path.join(staging, 'output'), 'example output\n');
        body['staging'] = name;
      }
      await write(process.stdout, event(body));
    } else if (step.publish) {
      if (staging && opts.output) {
        fs.renameSync(path.join(staging, 'output'), path.resolve(opts.output));
        cleanUp();
      }
    } else if (step.grandchild_ms) {
      spawn(process.execPath, ['-e', `setTimeout(() => {}, ${step.grandchild_ms})`], { stdio: 'ignore', detached: false });
    } else if (step.exit !== undefined) {
      finished = true;
      await leave(step.exit);
    }
  }
  if (finished) return;
  finished = true;
  await leave(scenario.exit ?? 0);
}

void play();
