// The speech models in the shell: the tool's models document and download events as the page's
// state, and one download at a time against the stand-in tool, with its outcome (installed,
// failed with its code, or cancelled with what arrived kept).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { SpeechModels } from '../src/bridge.ts';
import { createAdapter } from '../electron/tool/adapter.ts';
import { createSpeechModels, downloadProgress, speechModels } from '../electron/tool/models.ts';
import { sandbox, waitFor, type Start, type Sandbox } from './helpers.ts';

test('the models document reads as ready, needed or unavailable', (): void => {
  const model = (state: string, bytes: number, partial: number = 0): Record<string, unknown> => ({ role: 'live', state, bytes, partial_bytes: partial });
  assert.deepEqual(speechModels({ supported: true, models: [model('ready', 10), model('ready', 20)] }), { state: 'ready' });
  assert.deepEqual(speechModels({ supported: true, models: [model('missing', 1000, 400), model('ready', 20)] }), { state: 'needed', bytes: 600, damaged: false });
  assert.deepEqual(speechModels({ supported: true, models: [model('missing', 1000), model('damaged', 600)] }), { state: 'needed', bytes: 1600, damaged: true });
  assert.deepEqual(speechModels({ supported: false, models: [model('missing', 1000)] }), { state: 'unavailable' });
  assert.deepEqual(speechModels({ models: 'nonsense' }), { state: 'unavailable' });
  assert.deepEqual(downloadProgress({ type: 'progress', bytes: 300, total: 1000 }), { state: 'downloading', done: 300, total: 1000 });
  assert.deepEqual(downloadProgress({ type: 'progress', bytes: 3000, total: 1000 }), { state: 'downloading', done: 1000, total: 1000 });
  assert.equal(downloadProgress({ type: 'stage', stage: 'downloading' }), null);
  assert.equal(downloadProgress({ type: 'progress', bytes: 1 }), null);
});

function setup(t: TestContext, byCommand: Record<string, string>, supported: boolean = true) {
  const box: Sandbox = sandbox(t, { by_command: byCommand });
  fs.mkdirSync(box.dataDir, { recursive: true });
  const tool = createAdapter({ located: box.located, cwd: box.dataDir, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, limits: { graceMs: 500 } });
  let sent: SpeechModels[] = [];
  let installed: number = 0;
  const models = createSpeechModels({ tool, supported: (): boolean => supported, send: (m: SpeechModels): number => sent.push(m), onInstalled: (): number => (installed += 1) });
  t.after((): void => models.dispose());
  const launches = (): unknown[] => box.starts().map((s: Start): unknown => s['argv']);
  return { box, models, sent, installed: (): number => installed, launches };
}

test('a download reports its progress, then both models installed', async (t: TestContext): Promise<void> => {
  const { models, sent, installed, launches } = setup(t, { models: 'models-list-missing', 'models download': 'models-download-ok' });
  assert.deepEqual(await models.get(), { state: 'needed', bytes: 1500, damaged: true });
  models.download();
  models.download(); // already running: no second download
  assert.equal(await waitFor((): boolean => models.state.state === 'ready', 5000), true);
  assert.deepEqual(
    sent.map((m: SpeechModels): string => (m.state === 'downloading' ? `downloading ${m.done}/${m.total}` : m.state)),
    ['needed', 'downloading 0/1500', 'downloading 100/1500', 'downloading 1500/1500', 'ready'],
  );
  assert.equal(installed(), 1);
  assert.deepEqual(launches(), [['models', '--json'], ['models', 'download', '--events', '1']]);
});

test('a failed download keeps its code and what is still to fetch', async (t: TestContext): Promise<void> => {
  const { models, installed } = setup(t, { models: 'models-list-missing', 'models download': 'models-download-failed' });
  await models.get();
  models.download();
  assert.equal(await waitFor((): boolean => models.state.state === 'failed', 5000), true);
  const state: SpeechModels = models.state;
  assert.equal(state.state === 'failed' && state.problem.code, 'DOWNLOAD_FAILED');
  assert.equal(state.state === 'failed' && state.bytes, 1500);
  assert.equal(installed(), 0);
  // Try again is the same download.
  models.download();
  assert.equal(models.state.state, 'downloading');
});

test('cancelling stops the tool and leaves the models needed', async (t: TestContext): Promise<void> => {
  const { box, models, installed } = setup(t, { models: 'models-list-missing', 'models download': 'models-download-slow' });
  await models.get();
  models.download();
  assert.equal(await waitFor((): boolean => models.state.state === 'downloading' && models.state.done === 100, 5000), true);
  models.cancel();
  assert.equal(await waitFor((): boolean => models.state.state === 'needed', 5000), true);
  assert.equal(installed(), 0);
  assert.equal(await waitFor((): boolean => box.alive().length === 0, 3000), true);
});

test('nothing is offered, and the tool is not asked, when it cannot list models', async (t: TestContext): Promise<void> => {
  const { models, launches } = setup(t, { models: 'models-list-ready' }, false);
  assert.deepEqual(await models.get(), { state: 'unavailable' });
  models.download();
  assert.deepEqual(models.state, { state: 'unavailable' });
  assert.deepEqual(launches(), []);
});
