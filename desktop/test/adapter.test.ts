// The adapter against the stand-in tool: the capabilities question, a job's
// outcomes, every protocol fault, cancellation and a hostile tool, with memory sampled
// through each hostile run. Runs the same on Windows, macOS and Linux.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createAdapter } from '../electron/tool/adapter.ts';
import type { JobOutcome, Limits } from '../electron/tool/adapter.ts';
import type { ToolEvent } from '../electron/tool/progress.ts';
import { sandbox, stagingFolders, waitFor, type Sandbox } from './helpers.ts';
import appConfig from '../app.config.json' with { type: 'json' };
import type { CapabilitiesAnswer } from '../electron/tool/status.ts';

function setup(t: TestContext, config: Record<string, unknown>, limits: Partial<Limits> = {}) {
  const box: Sandbox = sandbox(t, config);
  fs.mkdirSync(box.dataDir, { recursive: true });
  const adapter = createAdapter({ located: box.located, cwd: box.dataDir, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, limits: { graceMs: 500, ...limits } });
  return { box, adapter, output: path.join(box.dir, 'out', 'example.txt') };
}

test('capabilities: a good answer is ready', async (t: test.TestContext): Promise<void> => {
  const { adapter } = setup(t, {});
  const answer: CapabilitiesAnswer = await adapter.capabilities();
  assert.ok(answer.ok);
  assert.equal(answer.capabilities.tool, 'onetake-cli');
});

for (const [scenario, code] of [
  ['capabilities-wrong-schema', 'TOOL_INCOMPATIBLE'],
  ['capabilities-events-2', 'TOOL_INCOMPATIBLE'],
  ['capabilities-garbage', 'TOOL_INCOMPATIBLE'],
  ['capabilities-silent', 'TOOL_STALLED'],
] as const) {
  test(`capabilities: ${scenario} is ${code}`, async (t: test.TestContext): Promise<void> => {
    const { adapter } = setup(t, { capabilities: scenario }, { capabilitiesMs: 800 });
    const answer: CapabilitiesAnswer = await adapter.capabilities();
    assert.ok(!answer.ok);
    assert.equal(answer.error.code, code);
  });
}

test('a job runs, reports its events in order and publishes the file in one step', async (t: test.TestContext): Promise<void> => {
  const { box, adapter, output } = setup(t, {});
  fs.mkdirSync(path.dirname(output));
  let events: ToolEvent[] = [];
  const outcome: JobOutcome = await adapter.run(['record', '--events', '1', '-o', output], { onEvent: (e: ToolEvent): number => events.push(e) });
  assert.equal(outcome.status, 'ok');
  assert.deepEqual(events.map((e: ToolEvent): unknown => e.seq), events.map((_: ToolEvent, i: number): number => i));
  assert.equal(events[0]?.type, 'hello');
  assert.equal(events.at(-1)?.type, 'result');
  assert.equal(fs.readFileSync(output, 'utf8'), 'example output\n');
  assert.deepEqual(stagingFolders(path.dirname(output)), []);
  assert.equal(box.starts()[0]?.['runAsNode'], false, 'ELECTRON_RUN_AS_NODE never reaches the tool');
});

test('unknown events and fields are ignored', async (t: test.TestContext): Promise<void> => {
  const { adapter, output } = setup(t, { run: 'run-unknown-events' });
  fs.mkdirSync(path.dirname(output));
  const outcome: JobOutcome = await adapter.run(['record', '--events', '1', '-o', output]);
  assert.equal(outcome.status, 'ok');
});

test("every code in the contract's table reaches the shell unchanged, and a code from a newer tool too", async (t: test.TestContext): Promise<void> => {
  for (const [scenario, code] of [['run-error-OUTPUT_IN_USE', 'OUTPUT_IN_USE'], ['run-error-INTERNAL', 'INTERNAL'], ['run-error-FUTURE_CODE', 'SOMETHING_NEW']]) {
    const { adapter, output } = setup(t, { run: scenario });
    const outcome: JobOutcome = await adapter.run(['record', '--events', '1', '-o', output]);
    assert.ok(outcome.status === 'failed');
    assert.equal(outcome.error.code, code);
  }
});

for (const [scenario, code, limits] of [
  ['crash-no-terminal', 'TOOL_CRASHED', {}],
  ['garbage-stdout', 'TOOL_PROTOCOL', {}],
  ['hello-other-major', 'TOOL_INCOMPATIBLE', {}],
  ['seq-gap', 'TOOL_PROTOCOL', {}],
  ['line-2mib', 'TOOL_PROTOCOL', {}],
  ['noise-10mb', 'TOOL_PROTOCOL', { maxTotalBytes: 4 * 1024 * 1024 }],
  ['silence-before-hello', 'TOOL_STALLED', { helloMs: 400 }],
] as [string, string, Partial<Limits>][]) {
  test(`a hostile tool (${scenario}) ends in ${code} and leaves no process`, async (t: test.TestContext): Promise<void> => {
    const { box, adapter, output } = setup(t, { run: scenario }, limits);
    const before: number = process.memoryUsage().rss;
    // Memory stays in budget while the tool misbehaves. The adapter runs in the app's main
    // process; here it runs in this one, so this process's memory is sampled through the run.
    let peak: number = before;
    const sampler: NodeJS.Timeout = setInterval((): number => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
    const outcome: JobOutcome = await adapter.run(['record', '--events', '1', '-o', output]).finally((): void => clearInterval(sampler));
    peak = Math.max(peak, process.memoryUsage().rss);
    assert.ok(outcome.status === 'failed');
    assert.equal(outcome.error.code, code);
    assert.equal(await waitFor((): boolean => box.alive().length === 0, 3000), true, `still alive: ${box.alive().join(', ')}`);
    const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);
    t.diagnostic(`memory: ${mb(before)} MB before, peak ${mb(peak)} MB (+${mb(peak - before)} MB) during ${scenario}; ceiling ${appConfig.memory.ceilingMB} MB`);
    assert.ok(process.memoryUsage().rss - before < 64 * 1024 * 1024, 'the adapter did not hold the noise');
    assert.ok(peak - before < 64 * 1024 * 1024, `the adapter grew by ${mb(peak - before)} MB while ${scenario} ran`);
    assert.ok(mb(peak) < appConfig.memory.ceilingMB, `${mb(peak)} MB at the peak of ${scenario}, over the ${appConfig.memory.ceilingMB} MB ceiling in app.config.json`);
  });
}

test('a job that goes quiet is reported as stalled and recovers, but is never killed by the adapter', async (t: test.TestContext): Promise<void> => {
  const { adapter, output } = setup(t, { run: 'silence-mid-job' }, { stallMs: 300 });
  let seen: boolean[] = [];
  const outcome: JobOutcome = await adapter.run(['record', '--events', '1', '-o', output], { onStall: (s: boolean): number => seen.push(s) });
  assert.equal(outcome.status, 'ok');
  assert.deepEqual(seen, [true, false]);
});

// Both cancel tests check what happened, not how long it took: on a loaded machine starting and
// ending a Node process takes longer than the stand-in's own work, and a time limit measured that.
test('cancel closes stdin; the tool stops, removes its staging folder and says cancelled itself', async (t: test.TestContext): Promise<void> => {
  const { box, adapter, output } = setup(t, { run: 'run-slow' });
  fs.mkdirSync(path.dirname(output));
  const abort: AbortController = new AbortController();
  let said: ToolEvent | null = null;
  const done: Promise<JobOutcome> = adapter.run(['record', '--events', '1', '-o', output], {
    signal: abort.signal,
    onEvent: (e: ToolEvent): void => {
      if (e.type === 'progress' && Number(e.done) >= 10) abort.abort();
      if (e.type === 'cancelled') said = e;
    },
  });
  const outcome: JobOutcome = await done;
  assert.equal(outcome.status, 'cancelled');
  // The tool's own answer to its input closing: a tool the adapter had to kill says nothing.
  assert.equal((said as ToolEvent | null)?.['reason'], 'stdin_closed', 'the tool reported the cancel itself, before the grace period ended');
  assert.equal(fs.existsSync(output), false, 'no output');
  assert.deepEqual(stagingFolders(path.dirname(output)), [], 'no staging folder');
  assert.equal(await waitFor((): boolean => box.alive().length === 0, 2000), true);
});

test('a tool that ignores the cancel is killed after the grace period', async (t: test.TestContext): Promise<void> => {
  const graceMs: number = 400;
  const { box, adapter, output } = setup(t, { run: 'cancel-ignored' }, { graceMs });
  fs.mkdirSync(path.dirname(output));
  const abort: AbortController = new AbortController();
  let abortedAt: number = 0;
  let events: string[] = [];
  const outcome: JobOutcome = await adapter.run(['record', '--events', '1', '-o', output], {
    signal: abort.signal,
    onEvent: (e: ToolEvent): void => {
      events.push(e.type);
      if (e.type === 'start' && !abortedAt) {
        abortedAt = Date.now();
        abort.abort();
      }
    },
  });
  const took: number = Date.now() - abortedAt;
  assert.equal(outcome.status, 'cancelled');
  assert.ok(!events.includes('cancelled'), 'the tool never answered the cancel: the adapter ended it');
  assert.ok(took >= graceMs, `killed ${took} ms after the cancel, before the ${graceMs} ms grace period ended`);
  // cancel-ignored waits 60 s before it would end by itself; the kill came long before that.
  assert.ok(took < 30_000, `the tool was not killed: it ended ${took} ms after the cancel`);
  assert.equal(await waitFor((): boolean => box.alive().length === 0, 2000), true);
});
