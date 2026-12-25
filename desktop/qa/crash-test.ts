// The real shell when things go wrong, through its control channel only (never a second
// instance, never focus). Four trials, each in its own throwaway data folder:
//
//   recover     type a known sentence, crash the page's renderer, and read the page again:
//               the renderer is reloaded by the shell and the sentence is back, with no
//               relaunch [crash recovery]. In the same session, the page's view of its
//               permissions: camera, microphone, location, notifications and MIDI denied
//               [secure desktop boundary].
//   loop        crash the renderer four times inside a minute: three reloads, then the shell
//               stops reloading and records it, and shows nothing under --no-activate
//               [crash recovery, crash loop].
//   maximized   a window saved maximized opens maximized, except on Windows under
//               --no-activate, where maximizing would activate it [window restoration].
//   lost        a window saved on a display that is not connected opens fully inside a connected
//               display's work area, centred, at its saved size, and the shell says why
//               [window restoration]. With QA_WINDOW_OPTIONS placing test windows on a chosen
//               display, the shell's own choice is judged and the window is judged on the display
//               it is on.
//
// Every trial ends with the app's count of second launches at 0.
// Usage: node qa/crash-test.ts   (writes qa/evidence/crash-test.json)
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KillRecord } from '@uppercut-labs/electron-qa-measurements';
import type { Diagnostics } from '../electron/main.ts';
import type { WindowDescription } from '../electron/window.ts';
import { launchDev, root } from '../scripts/lib/launch.ts';
import type { LaunchedApp } from '../scripts/lib/launch.ts';

const evidence = join(root, 'qa', 'evidence');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const failures: string[] = [];
const results: Record<string, unknown> = {};
const check = (trial: string, condition: unknown, message: string): void => {
  if (!condition) failures.push(`${trial}: ${message}`);
};

/** What --qa-page writes: the note's body as the page holds it, and the page's view of its permissions. */
interface PageReport {
  url?: string;
  body: string | null;
  permissions: Record<string, string>;
}

/** A value the app was expected to report; a missing one fails the trial with a message instead of a TypeError. */
function required<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`the app did not report ${what}`);
  return value;
}

async function waitForFile<T>(file: string, timeoutMs: number): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (existsSync(file)) {
      try {
        return JSON.parse(readFileSync(file, 'utf8')) as T;
      } catch {
        // still being written
      }
    }
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${file}`);
}

/** One request whose answer is a JSON file the app writes. */
async function askFile<T>(app: LaunchedApp, flag: string, file: string): Promise<T> {
  rmSync(file, { force: true });
  const reply = await app.ask([`--${flag}=${file}`]);
  if (!reply.ok) throw new Error(`--${flag} was not answered: ${JSON.stringify(reply)}`);
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

async function until<T>(read: () => Promise<T>, test: (value: T) => boolean, timeoutMs: number, what: string): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: T | null = null;
  while (Date.now() < end) {
    last = await read();
    if (test(last)) return last;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}; last: ${JSON.stringify(last)?.slice(0, 400)}`);
}

function freshDir(name: string, windowState?: unknown): string {
  const dataDir = join(root, 'qa', 'data', `crash-${name}`);
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  if (windowState) writeFileSync(join(dataDir, 'window.json'), JSON.stringify(windowState));
  return dataDir;
}

/** The page answered the shell's probe without an error. */
const pageLoaded = (d: Diagnostics): boolean => Boolean(windowOf(d).page) && !windowOf(d).page?.error;
const windowOf = (d: Diagnostics): WindowDescription => d.shell.window;
const chosenOf = (d: Diagnostics) => required(windowOf(d).chosen, 'the window it chose');

async function finish(trial: string, app: LaunchedApp, dataDir: string): Promise<void> {
  const life = await app.lifecycle();
  check(trial, life?.secondLaunches === 0, `the app counted ${life?.secondLaunches} second launches`);
  await app.stop();
  await app.exited;
  rmSync(dataDir, { recursive: true, force: true });
}

// ---- recover, and the page's permissions ---------------------------------------------
async function recover(): Promise<void> {
  const trial = 'recover';
  const dataDir = freshDir(trial);
  const typedFile = join(evidence, 'crash-typed.json');
  const diag = join(evidence, 'crash-diagnostics.json');
  const pageFile = join(evidence, 'crash-page.json');
  rmSync(typedFile, { force: true });
  const app = launchDev({ args: [`--qa-type-then-wait=${typedFile}`], dataDir, timeoutMs: 120_000 });
  try {
    const typed = await waitForFile<KillRecord>(typedFile, 60_000);
    await sleep(800); // past the save the page makes after the last key
    const before = await askFile<PageReport>(app, 'qa-page', pageFile);
    check(trial, before.body === typed.expected, 'the page did not hold the typed sentence before the crash');

    const crashedAt = Date.now();
    const reply = await app.ask(['--qa-crash-renderer']);
    check(trial, reply.ok, `the crash request was not answered: ${JSON.stringify(reply)}`);
    const after = await until(() => askFile<Diagnostics>(app, 'diagnostics', diag), (d) => chosenOf(d).renderer.reloads >= 1 && pageLoaded(d), 30_000, 'the reloaded page');
    const page = await until(() => askFile<PageReport>(app, 'qa-page', pageFile), (p) => typeof p.body === 'string' && p.body.length > 0, 15_000, 'the restored sentence');
    const recoveredMs = Date.now() - crashedAt;
    const r = chosenOf(after).renderer;
    check(trial, r.crashes.length === 1 && r.crashes[0]?.reason !== 'clean-exit', `expected one crash, saw ${JSON.stringify(r.crashes)}`);
    check(trial, r.reloads === 1 && !r.gaveUp, `expected one reload and no crash loop, saw ${JSON.stringify(r)}`);
    check(trial, page.body === typed.expected, `the sentence came back as ${page.body?.length} of ${typed.expected.length} characters`);
    check(trial, after.pid === app.pid, `the app's process changed (${after.pid}, started ${app.pid}): it was relaunched, not recovered`);
    check(trial, windowOf(after).visible === true, 'the window was not visible after the reload');

    const denied = ['camera', 'microphone', 'geolocation', 'notifications', 'midi'];
    for (const name of denied) check(trial, page.permissions[name] === 'denied' || String(page.permissions[name]).startsWith('unsupported'), `the page sees ${name} as "${page.permissions[name]}", not denied`);
    check(trial, Array.isArray(after.boundary?.allowed) && after.boundary.allowed.join() === 'clipboard-sanitized-write', `the boundary allows ${JSON.stringify(after.boundary?.allowed)}`);
    results[trial] = { recoveredMs, crash: r.crashes[0], reloads: r.reloads, restoredChars: page.body?.length, expectedChars: typed.expected.length, permissions: page.permissions, decisions: after.boundary?.decisions?.slice(-12) };
  } finally {
    await finish(trial, app, dataDir);
    rmSync(typedFile, { force: true });
  }
}

// ---- crash loop ----------------------------------------------------------------------
async function loop(): Promise<void> {
  const trial = 'loop';
  const dataDir = freshDir(trial);
  const diag = join(evidence, 'crash-loop-diagnostics.json');
  const app = launchDev({ dataDir, timeoutMs: 120_000 });
  try {
    await until(() => askFile<Diagnostics>(app, 'diagnostics', diag).catch(() => null), (d) => d !== null && pageLoaded(d), 30_000, 'the first page');
    for (let i = 1; i <= 4; i += 1) {
      await app.ask(['--qa-crash-renderer']);
      if (i < 4) await until(() => askFile<Diagnostics>(app, 'diagnostics', diag), (d) => chosenOf(d).renderer.reloads >= i && pageLoaded(d), 30_000, `reload ${i}`);
    }
    const d = await until(() => askFile<Diagnostics>(app, 'diagnostics', diag), (x) => chosenOf(x).renderer.crashes.length >= 4, 15_000, 'the fourth crash');
    await sleep(1500);
    const settled = await askFile<Diagnostics>(app, 'diagnostics', diag);
    const r = chosenOf(settled).renderer;
    check(trial, r.crashes.length === 4 && r.reloads === 3 && r.gaveUp === true, `expected 4 crashes, 3 reloads and a stop, saw ${JSON.stringify({ crashes: r.crashes.length, reloads: r.reloads, gaveUp: r.gaveUp })}`);
    check(trial, settled.pid === app.pid, 'the app was relaunched');
    results[trial] = { crashes: r.crashes.length, reloads: r.reloads, gaveUp: r.gaveUp, firstSeen: d.at };
  } finally {
    await finish(trial, app, dataDir);
  }
}

// ---- window restoration --------------------------------------------------------------
interface WindowState {
  bounds: { x: number; y: number; width: number; height: number; maximized: boolean };
}

async function restoreTrial(trial: string, windowState: WindowState, judge: (settled: Diagnostics, w: WindowDescription) => void): Promise<void> {
  const dataDir = freshDir(trial, windowState);
  const diag = join(evidence, `crash-${trial}-diagnostics.json`);
  const app = launchDev({ dataDir, timeoutMs: 90_000 });
  try {
    const d = required(
      await until(() => askFile<Diagnostics>(app, 'diagnostics', diag).catch(() => null), (x) => x !== null && windowOf(x).visible === true && chosenOf(x).reveal !== null, 30_000, 'the revealed window'),
      'the revealed window',
    );
    await sleep(600);
    const settled = await askFile<Diagnostics>(app, 'diagnostics', diag);
    const w = windowOf(settled);
    results[trial] = { system: settled.shell.system, saved: windowState.bounds, placement: chosenOf(settled).placement, maximized: w.maximized, bounds: w.bounds, workArea: required(w.display, 'the display').workArea, primary: required(w.display, 'the display').primary, firstSeen: d.at };
    judge(settled, w);
  } finally {
    await finish(trial, app, dataDir);
  }
}

mkdirSync(evidence, { recursive: true });
const trials: [name: string, run: () => Promise<void>][] = [
  ['recover', recover],
  ['loop', loop],
  [
    'maximized',
    () =>
      restoreTrial('maximized', { bounds: { x: 120, y: 120, width: 1000, height: 700, maximized: true } }, (s, w) => {
        const windows = s.shell.system === 'windows';
        const { placement } = required(w.chosen, 'the window it chose');
        if (windows) check('maximized', w.maximized === false && placement.maximizeAfterReveal === false, 'on Windows under --no-activate the window must not be maximized (it would activate)');
        else check('maximized', w.maximized === true && placement.maximizedAtReveal === true, `the window saved maximized opened ${w.maximized ? 'maximized' : 'not maximized'}`);
      }),
  ],
  [
    'lost',
    () =>
      restoreTrial('lost', { bounds: { x: 40000, y: 30000, width: 900, height: 640, maximized: false } }, (_s, w) => {
        // What the rule means: a window saved on a display that is gone opens fully inside a
        // connected display's work area, centred, at its saved size, and the shell says why.
        // The shell's own choice (chosen.initial on chosen.placement.displayId) is judged first.
        // A test run may lay QA_WINDOW_OPTIONS over that choice to keep its windows on a chosen
        // display; then the window is judged against the display it is on, not the primary one.
        const saved = { width: 900, height: 640 };
        const chosen = required(w.chosen, 'the window it chose');
        const why = chosen.placement.why;
        const displays = required(w.displays, 'the connected displays');
        const home = displays.find((d) => d.id === chosen.placement.displayId);
        const inside = (b: { x: number; y: number; width: number; height: number }, a: { x: number; y: number; width: number; height: number }, slack = 0) =>
          b.x >= a.x - slack && b.y >= a.y - slack && b.x + b.width <= a.x + a.width + slack && b.y + b.height <= a.y + a.height + slack;
        check('lost', /on no connected display/.test(why) && /centred/.test(why) && /saved size/.test(why), `placement reason was "${why}"`);
        check('lost', home !== undefined, `the shell chose display ${chosen.placement.displayId}, which is not connected (${displays.map((d) => d.id).join(', ')})`);
        const initial = chosen.initial;
        if (home && initial.x !== undefined && initial.y !== undefined) {
          const b = { x: initial.x, y: initial.y, width: initial.width, height: initial.height };
          const a = home.workArea;
          check('lost', inside(b, a), `the chosen bounds ${JSON.stringify(b)} are not inside the work area ${JSON.stringify(a)}`);
          check('lost', b.width === Math.min(saved.width, a.width) && b.height === Math.min(saved.height, a.height), `the chosen size ${b.width}x${b.height} is not the saved ${saved.width}x${saved.height}`);
          const dx = Math.abs(b.x + b.width / 2 - (a.x + a.width / 2));
          const dy = Math.abs(b.y + b.height / 2 - (a.y + a.height / 2));
          check('lost', dx <= 1 && dy <= 1, `the chosen bounds are ${dx} px and ${dy} px off the centre of the work area`);
        } else check('lost', false, `the shell chose no position: ${JSON.stringify(initial)}`);
        // The window as it is now.
        const display = required(w.display, 'the display');
        const now = required(w.bounds, 'the window bounds');
        const grow = chosen.growth ?? { width: 0, height: 0 };
        const placedByTest = chosen.options.x !== undefined || chosen.options.y !== undefined;
        // Windows reports a hidden-title-bar window a few pixels larger than it was made (growth).
        check('lost', Math.abs(now.width - grow.width - saved.width) <= 1 && Math.abs(now.height - grow.height - saved.height) <= 1, `the window is ${now.width}x${now.height} (growth ${grow.width}x${grow.height}), not the saved ${saved.width}x${saved.height}`);
        if (placedByTest) {
          // The position is the test's, not the shell's: the window only has to be on a connected display.
          const corner = { x: now.x + 1, y: now.y + 1, width: 1, height: 1 };
          check('lost', displays.some((d) => inside(corner, d.workArea)), `the window ${JSON.stringify(now)} is on no connected display`);
        } else {
          check('lost', inside(now, display.workArea, Math.max(16, grow.width, grow.height)), `the window ${JSON.stringify(now)} is not inside the work area ${JSON.stringify(display.workArea)} of display ${display.id}`);
          check('lost', display.id === chosen.placement.displayId, `the window is on display ${display.id}, not the chosen ${chosen.placement.displayId}`);
          check('lost', initial.x !== undefined && Math.abs(now.x - initial.x) <= 16 && initial.y !== undefined && Math.abs(now.y - initial.y) <= 16, `the window ${JSON.stringify(now)} is not where the shell put it ${JSON.stringify(initial)}`);
        }
        const r = results['lost'] as Record<string, unknown> | undefined;
        if (r) Object.assign(r, { chosenDisplay: chosen.placement.displayId, chosenBounds: initial, placedByTest, displays });
      }),
  ],
];
for (const [name, run] of trials) {
  try {
    await run();
    console.log(`${failures.some((f) => f.startsWith(`${name}:`)) ? 'FAIL' : 'pass'} ${name}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`${name}: ${message}`);
    console.log(`FAIL ${name}: ${message}`);
  }
}
writeFileSync(join(evidence, 'crash-test.json'), JSON.stringify({ at: new Date().toISOString(), system: process.platform, results, failures, passed: failures.length === 0 }, null, 2));
for (const f of ['crash-diagnostics.json', 'crash-page.json', 'crash-loop-diagnostics.json', 'crash-maximized-diagnostics.json', 'crash-lost-diagnostics.json']) rmSync(join(evidence, f), { force: true });
if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log('crash and restore test passed');
