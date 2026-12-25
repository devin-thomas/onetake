// Test instrumentation for the development shell. main.ts loads it (as dist/electron/qa.mjs)
// only when the app is not packaged and a --qa-* flag is present; the packaged app does not
// include it (scripts/package.ts leaves it out, and the main bundle never imports it).
//
//   --qa-typing=<out.json>          key-event-to-frame latency while typing, short and long draft, and palette open time
//   --qa-type-then-wait=<out.json>  type a known text into the body, report the PID and last key time, then stay open
//                                   (the kill test terminates this process from outside)
//   --qa-read-body=<out.json>       report the restored body text, then quit
//   --qa-long=<n>                   with --qa-type-then-wait: start from a body of n characters
//   --qa-marks=<out.json>           launch and first-frame times, the display, and the result of --qa-bench
//   --qa-bench=<script.js>          run a scripted workload inside the page (measure/workload.js) and record what it returns
//   --qa-exit-after=<seconds>       quit after this long (the measurement harness uses it)
//
// The typing and kill tests need one text field with the id in FIELD and a saved
// document shaped by draftJson(). In OneTake the field is the cue (src/state/cue.ts).
//
// Measurement comes from @uppercut-labs/electron-qa-measurements, a development dependency
// imported here at run time and never bundled. Every key goes into the page through the
// DevTools protocol with the page told it has focus, and every kit call is given that
// injector, so the window is never focused and no system input is used.
//
// The verdict: fixed limits decide (typing p95 50 ms or less, no key over 100 ms, no frame over
// 50 ms while typing, the palette within 50 ms). See qa/premium-gate.ts.
import fs from 'node:fs';
import path from 'node:path';
import { app, screen } from 'electron';
import type { BrowserWindow, KeyboardInputEvent } from 'electron';
import type { InputEventLike, Bounds, KeyInjector, TypingResult, PaletteResult, KillRecord, WindowLike } from '@uppercut-labs/electron-qa-measurements';
import { judge, type GateResult } from '../qa/premium-gate.ts';
import { stackOf } from './errors.ts';

type Kit = typeof import('@uppercut-labs/electron-qa-measurements');
type WriteState = (key: string, json: string) => void;
export type QaOptions = {
  launchedAt: number;
  draftKey: string;
  system: 'windows' | 'macos' | 'linux';
};

/** The field these tests type into: the cue. */
const FIELD: string = '#field-body';
/** The saved document the page restores from (src/state/cue.ts), holding `body` as the cue. The label is not stored. */
function draftJson(_label: string, body: string): string {
  return JSON.stringify({ v: 1, cue: body, savedAt: Date.now() });
}

function arg(name: string): string | null {
  const hit: string | undefined = process.argv.find((a: string): boolean => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

function sleep(ms: number): Promise<unknown> {
  return new Promise((r: (value: unknown) => void): NodeJS.Timeout => setTimeout(r, ms));
}
function kitOf(): Promise<Kit> {
  return import('@uppercut-labs/electron-qa-measurements');
}

/**
 * The window as the kit's WindowLike, which takes input events with any `type` string where
 * Electron names its four key event types. It has no focus(): the kit cannot focus the window
 * through it, whatever it is asked.
 */
function windowFor(win: BrowserWindow): WindowLike {
  return {
    getBounds: (): Bounds => win.getBounds(),
    isVisible: (): boolean => win.isVisible(),
    isFocused: (): boolean => win.isFocused(),
    close: (): void => win.close(),
    webContents: {
      executeJavaScript: (source: string): Promise<unknown> => win.webContents.executeJavaScript(source) as Promise<unknown>,
      sendInputEvent: (event: InputEventLike): void => win.webContents.sendInputEvent({ ...event, type: event.type as KeyboardInputEvent['type'] } as KeyboardInputEvent),
      reload: (): void => win.webContents.reload(),
      once: (event: string, listener: () => void): Electron.WebContents => win.webContents.once(event as 'did-finish-load', listener),
    },
  };
}

/** The DevTools protocol on this window's page, with the page behaving as focused. */
async function protocolInjector(win: BrowserWindow, kit: Kit): Promise<KeyInjector> {
  let dbg: Electron.Debugger = win.webContents.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  const send = (method: string, params: Record<string, unknown> = {}): Promise<unknown> => dbg.sendCommand(method, params) as Promise<unknown>;
  await kit.emulatePageFocus(send);
  return kit.createProtocolInjector(send);
}

// No long task over 50 ms per key. The kit times each key to its frame but
// does not watch for long frames, so the page is given a PerformanceObserver for the browser's
// own long-animation-frame (and longtask) entries while each typing run lasts. The browser
// reports only frames over 50 ms; each is kept with its split into script and rendering, so a
// failure says whether the page's code or the paint was slow.
const LONG_FRAMES_START: string = `(() => {
  window.__qaLongFrames = [];
  const keep = (e, kind) => window.__qaLongFrames.push({
    kind,
    startMs: e.startTime,
    durationMs: e.duration,
    blockingMs: e.blockingDuration ?? null,
    renderStartMs: e.renderStart ?? null,
    styleAndLayoutStartMs: e.styleAndLayoutStart ?? null,
    scripts: (e.scripts || []).map((s) => ({ invoker: s.invoker, source: s.sourceURL, fn: s.sourceFunctionName, durationMs: s.duration, forcedStyleAndLayoutMs: s.forcedStyleAndLayoutDuration })),
  });
  const types = ['long-animation-frame', 'longtask'].filter((t) => PerformanceObserver.supportedEntryTypes.includes(t));
  window.__qaLongFrameObservers = types.map((t) => {
    const o = new PerformanceObserver((list) => { for (const e of list.getEntries()) keep(e, t); });
    o.observe({ type: t });
    return o;
  });
  return types;
})()`;
const LONG_FRAMES_READ: string = `(() => {
  for (const o of window.__qaLongFrameObservers || []) o.disconnect();
  return window.__qaLongFrames || [];
})()`;

/** One frame or task over 50 ms the page reported while keys were typed. */
export type LongFrame = {
  kind: 'long-animation-frame' | 'longtask';
  startMs: number;
  durationMs: number;
  blockingMs: number | null;
  renderStartMs: number | null;
  styleAndLayoutStartMs: number | null;
  scripts: { invoker: string; source: string; fn: string; durationMs: number; forcedStyleAndLayoutMs: number }[];
};
export type LongFrames = {
  observed: string[];
  frames: (LongFrame & { scriptMs: number; renderMs: number })[];
  worstMs: number;
};

/** Runs `typing` with the long-frame observer installed, and returns what it saw. */
async function withLongFrames<T>(win: BrowserWindow, typing: () => Promise<T>): Promise<[T, LongFrames]> {
  const observed: string[] = (await win.webContents.executeJavaScript(LONG_FRAMES_START));
  const result: Awaited<T> = await typing();
  await sleep(200); // the last frame's entry is reported after it ends
  const raw: LongFrame[] = (await win.webContents.executeJavaScript(LONG_FRAMES_READ));
  const frames = raw.map((f: LongFrame) => {
    const scriptMs: number = f.scripts.reduce((sum: number, s): number => sum + s.durationMs, 0);
    const renderMs: number = f.renderStartMs ? f.startMs + f.durationMs - f.renderStartMs : 0;
    return { ...f, scriptMs: Math.round(scriptMs), renderMs: Math.round(renderMs) };
  });
  return [result, { observed, frames, worstMs: frames.reduce((m: number, f): number => Math.max(m, Math.round(f.durationMs)), 0) }];
}

async function typingScenario(win: BrowserWindow, outFile: string, writeState: WriteState, options: QaOptions): Promise<void> {
  const kit = await kitOf();
  const display: Electron.Display = screen.getDisplayMatching(win.getBounds());
  let injector: KeyInjector = await protocolInjector(win, kit);
  await sleep(800);

  // An empty draft: 220 keys into the body.
  const [emptyDraft, emptyFrames]: [TypingResult, LongFrames] = await withLongFrames(win, (): Promise<TypingResult> => kit.measureTyping(windowFor(win), { field: FIELD, text: kit.generateText(220), injector }));

  // The palette: Ctrl+K (Command+K on macOS) to the frame that shows it.
  const palette: PaletteResult = await kit.measureCommandPalette(windowFor(win), { openSelector: '.palette', injector, modifier: options.system === 'macos' ? 'meta' : 'control' });

  // A long draft: restart the page with about 20,000 characters already in the body.
  writeState(options.draftKey, draftJson('Long draft', kit.generateText(20000)));
  await kit.reloadPage(windowFor(win));
  injector = await protocolInjector(win, kit);
  await sleep(800);
  const [longDraft, longFrames]: [TypingResult, LongFrames] = await withLongFrames(win, (): Promise<TypingResult> => kit.measureTyping(windowFor(win), { field: FIELD, text: kit.generateText(220), injector }));

  const gate: GateResult = await judge({ typing: { emptyDraft, longDraft }, longFrames: { emptyDraft: emptyFrames, longDraft: longFrames }, palette, windowFocusedAfterTyping: win.isFocused() });
  const report = {
    at: new Date().toISOString(),
    display: { hz: display.displayFrequency, scale: display.scaleFactor },
    window: kit.describeWindow(windowFor(win)),
    note: 'Times run from the key event timestamp to the end of the frame that rendered the change, on the page clock. They do not include the compositor or the display.',
    emptyDraft,
    longDraft,
    longFrames: { emptyDraft: emptyFrames, longDraft: longFrames },
    palette,
    gate,
    passed: gate.passed,
  };
  await kit.writeJsonReport(path.resolve(outFile), report);
}

async function typeThenWait(win: BrowserWindow, outFile: string, writeState: WriteState, options: QaOptions): Promise<void> {
  const kit = await kitOf();
  const longCount: number = Number(arg('qa-long') ?? 0);
  if (longCount > 0) {
    writeState(options.draftKey, draftJson('Kill test', kit.generateText(longCount)));
    await kit.reloadPage(windowFor(win));
  }
  const injector: KeyInjector = await protocolInjector(win, kit);
  await sleep(800);
  const text: string = `Kill test ${Date.now()}: this sentence must survive the process being terminated. `;
  const record: KillRecord = await kit.typeAndRecord(windowFor(win), { field: FIELD, text, injector });
  fs.writeFileSync(path.resolve(outFile), JSON.stringify(record));
}

async function readBody(win: BrowserWindow, outFile: string): Promise<void> {
  const kit = await kitOf();
  await sleep(600);
  const body: string | null = await kit.readField(windowFor(win), FIELD);
  fs.writeFileSync(path.resolve(outFile), JSON.stringify({ body }));
  win.close();
}

/**
 * Launch-to-first-frame marks and an optional scripted workload, for measure/run.py. The marks
 * are written as soon as the first frame is in, before the workload runs: run.py waits for
 * firstFrameAfterLoad to time everything after it, and the workload takes most of a minute.
 */
async function marksScenario(win: BrowserWindow, outFile: string, options: QaOptions): Promise<void> {
  const kit = await kitOf();
  const exitAfter: number = Number(arg('qa-exit-after') ?? 0);
  let marks: Record<string, unknown> = {
    ...(await kit.measureLaunchMarks(windowFor(win), {
      launchedAt: options.launchedAt,
      getDisplay: (bounds: Bounds | undefined): { hz: number; scale: number; primary: boolean } => {
        const d: Electron.Display = bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay();
        return { hz: d.displayFrequency, scale: d.scaleFactor, primary: d.id === screen.getPrimaryDisplay().id };
      },
    })),
  };
  const flush = (): void => fs.writeFileSync(path.resolve(outFile), JSON.stringify({ pid: process.pid, marks }, null, 2));
  flush();
  if (exitAfter > 0)
    setTimeout((): void => {
      flush();
      app.quit();
    }, exitAfter * 1000);
  const bench: string | null = arg('qa-bench');
  if (bench) {
    try {
      marks['bench'] = await win.webContents.executeJavaScript(fs.readFileSync(path.resolve(bench), 'utf8'));
    } catch (error: unknown) {
      marks['benchError'] = String(error);
    }
    flush();
  }
}

export async function run(win: BrowserWindow, writeState: WriteState, options: QaOptions): Promise<void> {
  try {
    const marks: string | null = arg('qa-marks');
    if (marks) return await marksScenario(win, marks, options);
    const typing: string | null = arg('qa-typing');
    const typeWait: string | null = arg('qa-type-then-wait');
    const read: string | null = arg('qa-read-body');
    if (typing) {
      await typingScenario(win, typing, writeState, options);
      win.close();
    } else if (typeWait) await typeThenWait(win, typeWait, writeState, options);
    else if (read) await readBody(win, read);
  } catch (error: unknown) {
    process.stderr.write(`qa: ${stackOf(error)}\n`);
    const out: string | null = arg('qa-typing') ?? arg('qa-type-then-wait') ?? arg('qa-read-body') ?? arg('qa-marks');
    if (out) fs.writeFileSync(path.resolve(out), JSON.stringify({ error: stackOf(error) }));
    if (!win.isDestroyed()) win.close();
  }
}
