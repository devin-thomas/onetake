// The mapping from onetake-cli's documents and events (docs/TOOL-CONTRACT.md) to what the page
// is told (src/bridge.ts): electron/tool/recording.ts, without Electron.
import assert from 'node:assert/strict';
import test from 'node:test';
import { inputDevices, keptPartial, launchRequest, newRecordContext, patchArgs, playbackUpdate, recordUpdate, recovery, savedTake, settingsState, type RecordContext, type Private } from '../electron/tool/recording.ts';
import type { SettingsState, InputDevice, RecordingUpdate, Take } from '../src/bridge.ts';

const config = {
  output_directory: 'C:\\Users\\me\\Music\\Takes',
  session_name_override: null,
  pinned_input: null,
  mono_channel: 1,
  channel_mode: 'mono',
  timer_enabled: true,
  timer_seconds: '5.25',
  count_in_seconds: 2,
};
const derived = { destination_name: 'Takes', destination_problem: null, session_name: 'Takes', session_problem: null, next_take_name: 'Takes-1127261432-1.wav' };
const inputs = {
  schema: 'onetake-inputs',
  schema_version: '1.0',
  inputs: [
    { key: 'wasapi:a', name: 'Microphone (USB Microphone)', is_default: true, channels: 2, sample_rate: 48000 },
    { key: 'wasapi:b', name: 'Headset', is_default: false, channels: null, sample_rate: null },
    { name: 'no key' },
  ],
  selection: { mode: 'default', key: 'wasapi:a', name: 'Microphone (USB Microphone)', problem: null, channels: 2, sample_rate: 48000, stereo_available: true },
};

test('an ok settings document becomes the ok state, with the folder by name only', (): void => {
  const view: { state: SettingsState; private: Private } = settingsState({ schema: 'onetake-config', state: 'ok', problem: null, config, derived }, inputs, 'OneTake');
  assert.equal(view.state.state, 'ok');
  assert.equal(view.private.outputDirectory, config.output_directory);
  if (view.state.state !== 'ok') return;
  assert.deepEqual(view.state.settings.folder, { name: 'Takes', problem: null });
  assert.equal(view.state.settings.timer.enabled, true);
  assert.equal(view.state.settings.countInSeconds, 2);
  assert.equal(view.state.settings.input.stereoAvailable, true);
  assert.equal(JSON.stringify(view.state).includes('C:\\\\Users'), false, 'no path reaches the page');
});

test('a missing file, or no folder yet, is first run; a broken file is broken', (): void => {
  const missing: { state: SettingsState; private: Private } = settingsState({ state: 'missing', problem: null, config: { ...config, output_directory: null }, derived: { ...derived, destination_name: null } }, inputs, 'OneTake');
  assert.equal(missing.state.state, 'first-run');
  if (missing.state.state === 'first-run') assert.equal(missing.state.suggestedFolder.name, 'OneTake');
  const broken: { state: SettingsState; private: Private } = settingsState({ state: 'broken', problem: { code: 'CONFIG_BROKEN', message: 'line 3: bad' }, config: null }, null, 'OneTake');
  assert.equal(broken.state.state, 'broken');
  if (broken.state.state === 'broken') assert.equal(broken.state.problem.code, 'CONFIG_BROKEN');
});

test('inputs without a key or name are left out', (): void => {
  assert.deepEqual(
    inputDevices(inputs).map((d: InputDevice): string => d.key),
    ['wasapi:a', 'wasapi:b'],
  );
});

test('settings changes become config set arguments, and unknown keys are refused', (): void => {
  assert.deepEqual(patchArgs({ sessionName: null, input: 'default', countInSeconds: 3, timerEnabled: false }), { ok: true, args: ['session_name_override=', 'pinned_input=default', 'count_in_seconds=3', 'timer_enabled=false'] });
  assert.deepEqual(patchArgs({ monoChannel: 1.5 }), { ok: false, field: 'monoChannel' });
  assert.deepEqual(patchArgs({ outputDirectory: 'C:\\' } as never), { ok: false, field: 'outputDirectory' });
});

test('record events become page updates; seconds never go backwards and clipping stays', (): void => {
  const ctx: RecordContext = newRecordContext('j1');
  assert.deepEqual(recordUpdate({ type: 'stage', seq: 1, stage: 'preparing' }, ctx), { jobId: 'j1', state: 'preparing' });
  assert.deepEqual(recordUpdate({ type: 'stage', seq: 2, stage: 'count_in', seconds: 2 }, ctx), { jobId: 'j1', state: 'count-in', remaining: 2, total: 2 });
  assert.deepEqual(recordUpdate({ type: 'count_in', seq: 3, remaining: 1 }, ctx), { jobId: 'j1', state: 'count-in', remaining: 1, total: 2 });
  assert.equal(recordUpdate({ type: 'input', seq: 4, name: 'Mic', sample_rate: 48000, channels: 1, source_channels: 2, mode: 'mono', mono_channel: 2 }, ctx), null);
  const started: RecordingUpdate | null = recordUpdate({ type: 'stage', seq: 5, stage: 'recording', target_seconds: 5.25, target_frames: 252000, take_name: 'Takes-1-1.wav' }, ctx);
  assert.equal(started?.state, 'recording');
  const a: RecordingUpdate | null = recordUpdate({ type: 'level', seq: 6, peak: 1.4, clipped: true, frames: 4800, seconds: 0.1 }, ctx);
  const b: RecordingUpdate | null = recordUpdate({ type: 'level', seq: 7, peak: 0.2, clipped: false, frames: 2400, seconds: 0.05 }, ctx);
  assert.ok(a?.state === 'recording' && b?.state === 'recording');
  if (a?.state !== 'recording' || b?.state !== 'recording') return;
  assert.equal(a.peak, 1);
  assert.equal(b.seconds, 0.1);
  assert.equal(b.clipped, true);
  assert.equal(b.input.monoChannel, 2);
  assert.equal(b.targetSeconds, 5.25);
  assert.deepEqual(recordUpdate({ type: 'stage', seq: 8, stage: 'finalizing', padding_frames: 0 }, ctx), { jobId: 'j1', state: 'finalizing' });
});

test('a saved take keeps its path apart; a kept partial is found in the details', (): void => {
  const saved: { take: Take; file: string } | null = savedTake({ type: 'result', seq: 9, take: { file: 'C:\\t\\Takes-1-1.wav', name: 'Takes-1-1.wav', frames: 252000, seconds: 5.25, sample_rate: 48000, channels: 1, padded_frames: 48000, clipped: false } }, 'take-1');
  assert.equal(saved?.file, 'C:\\t\\Takes-1-1.wav');
  assert.equal(saved?.take.paddedSeconds, 1);
  assert.equal(JSON.stringify(saved?.take).includes('C:'), false);
  assert.equal(savedTake({ type: 'result', seq: 9, take: {} }, 'x'), null);
  assert.deepEqual(keptPartial({ partial_file: 'C:\\t\\a.partial.wav', partial_name: 'a.partial.wav' }), { file: 'C:\\t\\a.partial.wav', name: 'a.partial.wav' });
  assert.equal(keptPartial({}), null);
});

test('playback position never goes backwards', (): void => {
  const last: { position: number } = { position: 0 };
  assert.deepEqual(playbackUpdate({ type: 'progress', seq: 2, position_seconds: 1.2, total_seconds: 5 }, 'p', last), { jobId: 'p', state: 'playing', position: 1.2, total: 5 });
  assert.deepEqual(playbackUpdate({ type: 'progress', seq: 3, position_seconds: 0.9, total_seconds: 5 }, 'p', last), { jobId: 'p', state: 'playing', position: 1.2, total: 5 });
});

test('recovery names only', (): void => {
  assert.deepEqual(recovery({ repaired: ['a.partial.wav'], active: [], unrecoverable: [{ name: 'b.partial.wav', code: 'RECOVERY_FAILED' }] }), { repaired: ['a.partial.wav'], unrecoverable: ['b.partial.wav'] });
  assert.deepEqual(recovery(null), { repaired: [], unrecoverable: [] });
});

test('a person launch flags: --cue, --seconds and --record, in both spellings', (): void => {
  assert.deepEqual(launchRequest(['--cue=Take it from the top', '--seconds=30', '--record']), { cue: 'Take it from the top', seconds: '30', record: true });
  assert.deepEqual(launchRequest(['--cue', 'Line two', '--seconds', '5.25']), { cue: 'Line two', seconds: '5.25', record: false });
  assert.deepEqual(launchRequest(['--seconds=-3']), { cue: null, seconds: null, record: false });
  assert.deepEqual(launchRequest([]), { cue: null, seconds: null, record: false });
  // A second launch's argv starts with the exe; a control request's starts with the first flag.
  assert.deepEqual(launchRequest(['C:\Apps\OneTake.exe', '--record', '--seconds', '12']), { cue: null, seconds: '12', record: true });
  assert.deepEqual(launchRequest(['--record', '--seconds', '12']), { cue: null, seconds: '12', record: true });
});

test('transcript events extend the settled words, restate them on replace, and ride on the recording update', (): void => {
  const ctx: RecordContext = newRecordContext('job-t');
  recordUpdate({ type: 'stage', stage: 'recording', take_name: 'Takes-1-1.wav', target_seconds: null }, ctx);
  const first: RecordingUpdate | null = recordUpdate({ type: 'transcript', append: '', tentative: 'Open', done: false }, ctx);
  assert.deepEqual(first && first.state === 'recording' ? first.transcript : null, { committed: '', tentative: 'Open', final: false });
  const second: RecordingUpdate | null = recordUpdate({ type: 'transcript', append: 'OpenAI', tentative: ' just', done: false }, ctx);
  assert.deepEqual(second && second.state === 'recording' ? second.transcript : null, { committed: 'OpenAI', tentative: ' just', final: false });
  const level: RecordingUpdate | null = recordUpdate({ type: 'level', peak: 0.2, clipped: false, frames: 4800, seconds: 0.1 }, ctx);
  assert.equal(level && level.state === 'recording' ? level.transcript?.committed : null, 'OpenAI', 'a level update keeps the words');
  const revised: RecordingUpdate | null = recordUpdate({ type: 'transcript', append: '', replace: 'Open AI just', tentative: '', done: true }, ctx);
  assert.deepEqual(revised && revised.state === 'recording' ? revised.transcript : null, { committed: 'Open AI just', tentative: '', final: false });
});
