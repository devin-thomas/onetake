// The standby recorder against the stand-in tool: a take goes to the recorder that was started
// before Record was pressed, with its timer on the go line; without one, or when the standby is
// gone before it answers, the take starts on a fresh recorder; dispose leaves nothing running.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createAdapter, type JobOutcome } from '../electron/tool/adapter.ts';
import type { ToolEvent } from '../electron/tool/progress.ts';
import { createRecorder } from '../electron/tool/standby.ts';
import { sandbox, waitFor, type Start, type Sandbox } from './helpers.ts';

function setup(t: TestContext, config: Record<string, unknown> = {}) {
  const box: Sandbox = sandbox(t, config);
  fs.mkdirSync(box.dataDir, { recursive: true });
  const adapter = createAdapter({ located: box.located, cwd: box.dataDir, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, limits: { graceMs: 500 } });
  const recorder = createRecorder(adapter, { args: (): string[] => ['record', '--events', '1', '--config', 'C:\\settings.yaml'], stopGraceMs: 2000, stallMs: 30_000 });
  t.after((): void => recorder.dispose());
  const launches = (): Start[] => box.starts().filter((s: Start): boolean => Array.isArray(s['argv']));
  const goes = (): Start[] => box.starts().filter((s: Start): boolean => typeof s['go'] === 'string');
  return { box, recorder, launches, goes };
}

function hooks(signal: AbortSignal = new AbortController().signal) {
  let events: ToolEvent[] = [];
  return { events, hooks: { signal, onEvent: (e: ToolEvent): number => events.push(e), onStall: (): void => {} } };
}

test('a take starts on the standby, with its timer on the go line', async (t: test.TestContext): Promise<void> => {
  const { box, recorder, launches, goes } = setup(t);
  recorder.hold();
  assert.equal(await waitFor((): boolean => launches().length === 1, 3000), true);
  assert.deepEqual(launches()[0]?.['argv'], ['record', '--events', '1', '--config', 'C:\\settings.yaml', '--standby']);
  recorder.hold(); // already holding: no second recorder
  const { events, hooks: h } = hooks();
  const outcome: JobOutcome = await recorder.record(['--seconds', '5.25'], h);
  assert.equal(outcome.status, 'ok');
  assert.equal(launches().length, 1, 'no recorder was started for the take');
  assert.deepEqual(goes().map((g: Start): unknown => g['go']), ['go --seconds 5.25']);
  assert.equal(events.at(-1)?.type, 'result');
  assert.equal(recorder.holding, false, 'the standby was used up');
  assert.equal(await waitFor((): boolean => box.alive().length === 0, 3000), true);
});

test('without a standby the take starts a recorder with its timer flags', async (t: test.TestContext): Promise<void> => {
  const { recorder, launches, goes } = setup(t);
  const outcome: JobOutcome = await recorder.record(['--untimed'], hooks().hooks);
  assert.equal(outcome.status, 'ok');
  assert.deepEqual(launches().map((s: Start): unknown => s['argv']), [['record', '--events', '1', '--config', 'C:\\settings.yaml', '--untimed']]);
  assert.equal(goes().length, 0);
});

test('a standby that is gone before it answers the go is replaced, and the take still starts', async (t: test.TestContext): Promise<void> => {
  const { box, recorder, launches } = setup(t);
  recorder.hold();
  assert.equal(await waitFor((): boolean => launches().length === 1, 3000), true);
  const pid: number = launches()[0]?.pid ?? 0;
  process.kill(pid);
  const outcome: JobOutcome = await recorder.record([], hooks().hooks);
  assert.equal(outcome.status, 'ok');
  assert.equal(launches().length, 2);
  assert.ok(!(launches()[1]?.['argv'] as string[]).includes('--standby'));
  assert.equal(await waitFor((): boolean => box.alive().length === 0, 3000), true);
});

test('stopping before the standby answers cancels the take without a second recorder', async (t: test.TestContext): Promise<void> => {
  const { box, recorder, launches } = setup(t, { run: 'run-slow' });
  recorder.hold();
  assert.equal(await waitFor((): boolean => launches().length === 1, 3000), true);
  const abort: AbortController = new AbortController();
  abort.abort();
  const outcome: JobOutcome = await recorder.record([], hooks(abort.signal).hooks);
  assert.equal(outcome.status, 'cancelled');
  assert.equal(launches().length, 1);
  assert.equal(await waitFor((): boolean => box.alive().length === 0, 3000), true);
});

test('dispose stops the standby and leaves no process', async (t: test.TestContext): Promise<void> => {
  const { box, recorder, launches } = setup(t);
  recorder.hold();
  assert.equal(await waitFor((): boolean => launches().length === 1 && box.alive().length === 1, 3000), true);
  recorder.dispose();
  assert.equal(recorder.holding, false);
  assert.equal(await waitFor((): boolean => box.alive().length === 0, 3000), true);
});
