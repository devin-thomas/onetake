// Closing the window or quitting while a take is being recorded asks first,
// and the take carries on until the person says stop. The real development shell, started as every
// script starts it (scripts/lib/launch.ts: no focus, a throwaway data folder, a time limit), with
// the stand-in tool (test/standin-tool.ts) in place of the recorder, so no microphone is opened
// and nothing is heard.
//
//   1. Launch with --record: the page starts a take as soon as the settings are read.
//   2. --qa-close-window, the window's close box: the question is asked; answered "Keep recording",
//      the window stays open and the take runs on.
//   3. --qa-quit, the app's Quit: asked again; "Keep recording" keeps the app and the take.
//   4. --quit through the control channel, which is always a request without focus: no question
//      is shown, the request is refused and the take runs on.
//   5. --qa-quit answered "Stop, save and quit": the take is stopped (the tool's input closes) and
//      the app ends by itself, with no process left behind.
//
// The question is a native dialog, which a script must not show (it takes focus). In a development
// run, QA_QUIT_ANSWERS answers it in place of the person, in order; the shell records every time it
// was due in --diagnostics (native.quitAsks), with the buttons, default and cancel it would show.
//
// Usage: node qa/quit-test.ts   (writes qa/evidence/quit-test.json)
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Diagnostics } from '../electron/main.ts';
import { launchDev, root } from '../scripts/lib/launch.ts';
import type { LaunchedApp } from '../scripts/lib/launch.ts';

const evidence = join(root, 'qa', 'evidence');
const dataDir = join(root, 'qa', 'data', 'quit');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const failures: string[] = [];
const check = (step: string, condition: unknown, message: string): void => {
  if (!condition) failures.push(`${step}: ${message}`);
};

interface QuitAsk {
  quiet: boolean;
  shown: boolean;
  answer: 'keep' | 'stop';
  buttons: string[];
  defaultId: number | null;
  cancelId: number | null;
}
interface NativeView {
  job: { jobId: string; kind: string } | null;
  quitAsks: QuitAsk[];
  status: { state: string } | null;
}
const nativeOf = (d: Diagnostics) => d.native as unknown as NativeView;

async function diagnostics(app: LaunchedApp): Promise<Diagnostics> {
  const file = join(dataDir, `diagnostics-${Date.now()}.json`);
  const reply = await app.ask([`--diagnostics=${file}`]);
  if (!reply.ok || !existsSync(file)) throw new Error(`--diagnostics was not answered: ${JSON.stringify(reply)}`);
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Diagnostics;
  } finally {
    rmSync(file, { force: true });
  }
}

async function until(app: LaunchedApp, test: (d: Diagnostics) => boolean, timeoutMs: number, what: string): Promise<Diagnostics> {
  const end = Date.now() + timeoutMs;
  let last: Diagnostics | null = null;
  while (Date.now() < end) {
    last = await diagnostics(app).catch(() => null);
    if (last && test(last)) return last;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}; native: ${JSON.stringify(last ? nativeOf(last) : null)?.slice(0, 400)}`);
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// ---- the stand-in tool's session: settings that are ready, one input, and a take that runs until stopped.
rmSync(dataDir, { recursive: true, force: true });
const takes = join(dataDir, 'Takes');
const scenarios = join(dataDir, 'scenarios');
mkdirSync(takes, { recursive: true });
mkdirSync(scenarios, { recursive: true });
mkdirSync(evidence, { recursive: true });
const scenario = (name: string, body: unknown): string => {
  const file = join(scenarios, `${name}.json`);
  writeFileSync(file, JSON.stringify(body));
  return file;
};
const config = {
  state: 'ok',
  problem: null,
  config: { output_directory: takes, session_name_override: null, pinned_input: null, mono_channel: 1, channel_mode: 'mono', timer_enabled: false, timer_seconds: '5.25', count_in_seconds: 0 },
  derived: { destination_name: 'Takes', destination_problem: null, session_name: 'Takes', session_problem: null, next_take_name: 'Takes-1128000000-1.wav' },
};
const standinLog = join(dataDir, 'standin.log');
const standinConfig = join(dataDir, 'standin.json');
writeFileSync(
  standinConfig,
  JSON.stringify({
    log: standinLog,
    max_life_ms: 150_000,
    by_command: {
      config: scenario('config-ok', { steps: [{ json: { schema: 'onetake-config', schema_version: '1.0', ...config } }], exit: 0 }),
      inputs: scenario('inputs-ok', { steps: [{ json: { schema: 'onetake-inputs', schema_version: '1.0', inputs: [{ key: 'standin', name: 'Stand-in input', is_default: true, channels: 1, sample_rate: 48000 }], selection: { mode: 'default', key: 'standin', name: 'Stand-in input', problem: null, channels: 1, sample_rate: 48000, stereo_available: false } } }], exit: 0 }),
      recover: scenario('recover-none', { steps: [{ json: { schema: 'onetake-recovery', schema_version: '1.0', repaired: [], active: [], unrecoverable: [] } }], exit: 0 }),
      record: scenario('record-until-stopped', {
        cancel: 'honour',
        steps: [
          { event: { type: 'hello', schema: 'onetake-events', schema_version: '1.0', tool: 'onetake-cli', tool_version: '2.0.0' } },
          { event: { type: 'stage', stage: 'preparing' } },
          { event: { type: 'input', name: 'Stand-in input', sample_rate: 48000, channels: 1, mode: 'mono', mono_channel: 1 } },
          { event: { type: 'stage', stage: 'recording', target_seconds: null, take_name: 'Takes-1128000000-1.wav' } },
          { event: { type: 'level', seconds: 0.1, peak: 0.2, clipped: false } },
          { delay_ms: 140_000 },
        ],
        exit: 0,
      }),
    },
  }),
);

const app = launchDev({
  args: ['--record'],
  dataDir,
  timeoutMs: 150_000,
  env: { STANDIN_TOOL: join(root, 'test', 'standin-tool.ts'), STANDIN_CONFIG: standinConfig, QA_QUIT_ANSWERS: 'keep,keep,stop' },
});
const steps: Record<string, unknown> = {};
let recorderPid: number | null = null;
try {
  // 1. The take starts.
  const recording = await until(app, (d) => nativeOf(d).job?.kind === 'record', 45_000, 'the take to start');
  const jobId = nativeOf(recording).job?.jobId;
  // The stand-in writes its line once its own process is up, which can be well after the job starts.
  let starts: { pid: number; argv: string[] }[] = [];
  for (const end = Date.now() + 15_000; recorderPid === null && Date.now() < end; await sleep(100)) {
    starts = existsSync(standinLog) ? readFileSync(standinLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { pid: number; argv: string[] }) : [];
    recorderPid = starts.find((s) => s.argv[0] === 'record')?.pid ?? null;
  }
  check('start', recorderPid !== null && alive(recorderPid), `the stand-in recorder is not running (${JSON.stringify(starts.map((s) => s.argv[0]))})`);
  steps['start'] = { jobId, recorderPid };

  // 2. The close box, answered "Keep recording".
  await app.ask(['--qa-close-window']);
  const afterClose = await until(app, (d) => nativeOf(d).quitAsks.length >= 1, 10_000, 'the close question');
  await sleep(800);
  const closeSettled = await diagnostics(app);
  const closeAsk = nativeOf(afterClose).quitAsks[0];
  check('close', closeAsk && !closeAsk.quiet && closeAsk.answer === 'keep', `the close box did not ask: ${JSON.stringify(closeAsk)}`);
  check('close', nativeOf(closeSettled).job?.jobId === jobId, 'the take did not run on after "Keep recording"');
  check('close', closeSettled.window !== null && closeSettled.window.visible, 'the window closed although the person said "Keep recording"');
  steps['close'] = { ask: closeAsk, window: closeSettled.window };

  // 3. Quit, answered "Keep recording".
  await app.ask(['--qa-quit']);
  const afterQuit = await until(app, (d) => nativeOf(d).quitAsks.length >= 2, 10_000, 'the quit question');
  await sleep(800);
  const quitSettled = await diagnostics(app);
  const quitAsk = nativeOf(afterQuit).quitAsks[1];
  check('quit', quitAsk && !quitAsk.quiet && quitAsk.answer === 'keep', `Quit did not ask: ${JSON.stringify(quitAsk)}`);
  check('quit', quitSettled.pid === app.pid && nativeOf(quitSettled).job?.jobId === jobId, 'the app or the take ended although the person said "Keep recording"');
  steps['quit'] = { ask: quitAsk };

  // 4. --quit through the control channel: no question, refused, the take runs on.
  await app.ask(['--quit']);
  const afterQuiet = await until(app, (d) => nativeOf(d).quitAsks.length >= 3, 10_000, 'the quiet request');
  await sleep(800);
  const quietSettled = await diagnostics(app);
  const quietAsk = nativeOf(afterQuiet).quitAsks[2];
  check('quiet', quietAsk && quietAsk.quiet && !quietAsk.shown, `a request without focus was answered with a question: ${JSON.stringify(quietAsk)}`);
  check('quiet', nativeOf(quietSettled).job?.jobId === jobId && recorderPid !== null && alive(recorderPid), 'the take ended on a request without focus');
  steps['quiet'] = { ask: quietAsk };

  // The question as it would be shown: two buttons, the safe one the default and the cancel.
  for (const ask of [closeAsk, quitAsk]) {
    if (!ask) continue;
    check('question', ask.buttons.length === 2 && ask.defaultId === ask.cancelId && ask.buttons[ask.cancelId ?? -1] === 'Keep recording', `the question's buttons ${JSON.stringify(ask.buttons)}, default ${ask.defaultId}, cancel ${ask.cancelId}`);
  }

  // 5. Quit, answered "Stop, save and quit": the take stops and the app ends by itself.
  await app.ask(['--qa-quit']);
  // Two bounds. The app's own quit removes its control file, within a second or so of the take being
  // saved. Electron on Windows then needs 4 to 11 s, more under load, to end the main process.
  const asked = Date.now();
  const control = join(dataDir, 'control.json');
  while (existsSync(control) && Date.now() < asked + 15_000) await sleep(50);
  const quitMs = Date.now() - asked;
  check('stop', !existsSync(control), `the app had not quit ${quitMs} ms after "Stop, save and quit"`);
  const end = Date.now() + 60_000;
  let exited = false;
  void app.exited.then(() => {
    exited = true;
  });
  while (!exited && Date.now() < end) await sleep(100);
  const exit = exited ? await app.exited : null;
  check('stop', exited && exit && !exit.timedOut && exit.code === 0, `the app did not end by itself after "Stop, save and quit": ${JSON.stringify(exit)}`);
  await sleep(500);
  check('stop', recorderPid === null || !alive(recorderPid), `the stand-in recorder (pid ${recorderPid}) outlived the app`);
  steps['stop'] = { quitMs, endedMs: Date.now() - asked, exit, recorderAlive: recorderPid !== null && alive(recorderPid) };
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
} finally {
  // Only if a step failed with the app still up: the launcher's --quit, then this exact process.
  await app.stop(5000);
  await app.exited;
  if (recorderPid !== null && alive(recorderPid)) {
    try {
      process.kill(recorderPid);
    } catch {
      // Gone already.
    }
  }
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

writeFileSync(join(evidence, 'quit-test.json'), JSON.stringify({ at: new Date().toISOString(), system: process.platform, steps, failures, passed: failures.length === 0 }, null, 2));
if (failures.length) {
  console.error(failures.join('\n'));
  console.error('FAIL quit while recording');
  process.exit(1);
}
console.log('quit while recording: the close box and Quit asked, "Keep recording" kept the take, a request without focus was refused without a question, and "Stop, save and quit" stopped the take and ended the app');
