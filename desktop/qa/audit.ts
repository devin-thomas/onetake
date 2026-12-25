// Audits the production build headlessly and writes qa/audit.json.
// Exits 1 with the failures printed when any gate fails.
//
// Every state is opened on a fixture of the stand-in bridge (src/bridge.fake.ts), so no shell,
// no tool and no window is involved; the browser is headless and muted. The gates:
//   css        no `transition: all`, no animated layout property, nothing over 300 ms
//              except a sheet (450 ms), read from the shipped stylesheets
//   timing     every timing function in the sheets and every easing token: no ease-in, no slow
//              start, no overshoot or pull-back (bounce 0); every entrance starts and
//              exit ends at scale 0.9 or more (keyframes, data-starting/ending-style)
//   motion     the same limits on animations that actually ran, and the curve each ran with;
//              popovers grow from their trigger; no motion for keyboard actions; no transform
//              motion under prefers-reduced-motion
//   axe        zero violations in both themes, every state, and no undecided item left
//   contrast   each node axe could not decide: text contrast from the pixels behind it, with
//              the text hidden, at least 4.5:1 (3:1 large); each aria-hidden node that can take
//              focus is inert or hands focus on at once
//   focus      every keyboard-focusable element changes appearance on focus
//   states     every focusable control in the main states, forced to hover, pressed and keyboard
//              focus (CSS.forcePseudoState): each differs from rest, none lowers its text's
//              contrast, the ring is 2 px or wider, and a mouse click draws no ring
//   names      every interactive element has an accessible name that contains its visible
//              label
//   text       no text under 12 px
//   type       every size from the type scale, one font stack, no semibold under 14 px
//   focusReturn Settings and About trap Tab and give focus back to their opener on Escape
//   filenames  the saved line names the file and the folder; a 200-character name is cut at its
//              end and shows whole on hover and keyboard focus
//   held       with every bridge call held 2 s, typing, the palette and Settings show in the
//              first frame after the key
//   tooltips   the first tooltip waits, the next opens at once, and after a rest waits again
//   reversal   closing Settings mid-opening continues from where it is
//   firstPaint nothing animates as the window first paints
//   flash      no white frame (dark) or black frame (light) from navigation to content
//   live       reduced motion, forced colours and more contrast take effect within 1 s live
//   loading    the loading state keeps the ready state's boxes; no layout shift
//   language   no banned term (qa/banned-terms.json), matched as a whole word, in any text
//              a person can read, Details and About included, and no template token, unrendered
//              value or file path
//   buttons    no filled button reads Details, Show details or OK
//   desktop    nothing that reads as a web form: no native range, select, number, checkbox
//              or radio input, no title tooltip, no pointer cursor, no capitals or
//              letter-spaced label, no blur, glow or gradient, no slogan heading
//   clipped    a scroll area that hides content shows a fading edge or a scrollbar
//   overflow   nothing outside the window at the app's default and minimum window size
//              (app.config.json), 125% scale and 200% zoom
//   spill      nothing a person operates spills out of its region or the window, regions do
//              not overlap, and the window has no scroll range; a root with hidden overflow
//              does not pass this by hiding the spill
//   stable     at each of those sizes, the title bar, the work area and the status bar sit in
//              the same place in every state, and the status bar has one height
//   wrap       no button's label wraps onto a second line, in any state at any audited size
//   cue        the cue keeps one resting border in every state, in both themes; and except at 200%
//              zoom (where the take area scrolls) it keeps one box, so Record never moves it
//   restore    unsaved work survives a reload and corrupt storage (checked in the page only)
//   journeys   each journey in qa/journeys.json runs by keyboard alone within its step
//              budget, once with Ctrl (Windows and Linux) and once with Command (macOS)
//   shortcuts  every command is in the palette with its shortcut written as the system writes
//              it, tooltips show shortcuts, and each shortcut works on both key families
//   overlay    keys typed straight after the key that opens an overlay land in it
//   forced     under a system contrast theme (forced colours), on a light and a dark system,
//              every keyboard-focusable element in every state still changes on focus
//   tokens     no colour literal or palette colour in src/ outside the token layer, and every
//              theme defines the same colour names
//   take       Stop and the count-in's Escape are acknowledged in the same task; every code in
//              docs/TOOL-CONTRACT.md's table has a sentence and the filled button the table
//              names; "Copy details" copies the developer text without showing it, into a
//              clipboard the audit captures (never the machine's); a repeated failure says so
//              and offers a different step
//   recording  a live timed take sampled every frame, with and without reduced motion: the
//              clock never runs backwards and its box keeps one width, the level bar shows the
//              value it announces in the same frame with nothing animating on it, Stop stays,
//              and the opening line shows only after 150 ms and then for at least 300 ms
//
// The states, the journey scripts, the shortcut effects and the take fixtures below describe
// OneTake's one window (the stand-in's fixtures are listed in src/bridge.fake.ts).
import { AxeBuilder } from '@axe-core/playwright';
import { readdirSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { PNG } from 'pngjs';
import { fill, launch, load, openPage, park, readConfig, root, serve, settle } from './lib.ts';
import type { MotionRecord, PageOptions } from './lib.ts';

type RGBA = [number, number, number, number];
declare global {
  interface Window {
    /** Installed by COLOR_LIB below. */
    __qaColor: {
      parse: (css: string) => RGBA;
      over: (top: RGBA, bottom: RGBA) => RGBA;
      ratio: (a: RGBA, b: RGBA) => number;
      background: (el: Element) => { color: RGBA; image: boolean };
      textOf: (el: Element) => RGBA;
    };
    __samples?: unknown[];
    /** Scroll positions measureContrast puts back. */
    __qaScrolled?: [Element, number][];
    /** The stand-in's held calls with `hold=<ms>` (src/bridge.fake.ts). */
    __heldCalls?: () => number;
  }
}

/** The parts of tokens/design-tokens.json the type checks read. */
interface TypeTokens {
  font: { sans: string };
  type: Record<string, { size: number }>;
}
const typeTokens = JSON.parse(readFileSync(join(root, 'tokens', 'design-tokens.json'), 'utf8')) as TypeTokens;
/** The type scale: every size of text on screen is one of these. */
const TYPE_SCALE = Object.values(typeTokens.type).map((t) => t.size).sort((a, b) => a - b);
/** The one font stack, as Chromium writes a computed font-family. */
const SANS = typeTokens.font.sans.split(',').map((f) => f.trim()).join(', ');
/** Semibold under 14 px allowed on purpose, each with its reason; none today. */
const HEAVY_OK: string[] = [];

/** One entry of qa/journeys.json. */
interface Journey {
  id: string;
  name: string;
  stepBudget: number;
}
/** qa/journeys.json: the essential journeys, and the commands that have no shortcut and why. */
interface JourneysFile {
  journeys: Journey[];
  commandsWithoutShortcut: { label: string; reason: string }[];
}
/** qa/banned-terms.json: words matched as whole words (any case), and words matched exactly. */
interface BannedTerms {
  terms: string[];
  exact: string[];
}

const config = readConfig();
const journeys = (JSON.parse(readFileSync(join(root, 'qa', 'journeys.json'), 'utf8')) as JourneysFile).journeys;
const termsFile = JSON.parse(readFileSync(join(root, 'qa', 'banned-terms.json'), 'utf8')) as Partial<BannedTerms>;
const bannedTerms: BannedTerms = { terms: termsFile.terms ?? [], exact: termsFile.exact ?? [] };
// The app's own default and minimum window, 125% scale of the default, and 200% zoom of the
// default (sizes the audit chose for itself would miss the app's real minimum).
const W = config.window;
const SIZES: [label: string, options: PageOptions][] = [
  [`${W.width}x${W.height} default`, { width: W.width, height: W.height, scale: 1 }],
  [`${W.minWidth}x${W.minHeight} minimum`, { width: W.minWidth, height: W.minHeight, scale: 1 }],
  [`${W.width}x${W.height} at 125% scale`, { width: W.width, height: W.height, scale: 1.25 }],
  [`${W.width}x${W.height} at 200% zoom`, { width: Math.round(W.width / 2), height: Math.round(W.height / 2), scale: 2 }],
];
const VIEW: PageOptions = { width: W.width, height: W.height, scale: 1 };
const CUE_KEY = `${config.storagePrefix}.draft.v1`;

type Run = (page: Page) => Promise<unknown>;
interface CssDeclaration {
  selector: string;
  name: string;
  raw: string;
  value: string;
  loops?: boolean;
}
/** A transform an animation or an entrance starts from (or an exit ends at). */
interface KeyframeScale {
  where: string;
  start: boolean;
  transform: string;
  scale: string;
}
interface MotionGate {
  pointer: Record<string, string[]>;
  keyboard: Record<string, string[]>;
  reducedMotion: { ran?: string[] };
  tooltipTransformOrigin?: { x: number; y: number; width: number; height: number };
}
interface AxeState {
  violations: { id: string; impact: string | null | undefined; nodes: number; first: string | undefined }[];
  incomplete: string[];
  passes: number;
}
type Geometry = Record<string, number[] | null>;
interface ShortcutResult {
  commands: number;
  withShortcut: number;
  worked: string[];
  tooltipShowsKeys?: boolean;
}
type JobGate = { cancelAcknowledged?: string | null | undefined; secondFailure?: { text: string; filled: string[] } } & Record<string, unknown>;
/** What the audit writes to qa/audit.json: one entry per gate that ran, in the shape the gate reports. */
interface Gates {
  css?: { selfTest: string; declarationsRead: number; longestMs: number; longestSheetMs: number; violations: string[] };
  timing?: { selfTest: string; timingDeclarationsRead: number; entrancesRead: number; tokens: string[]; violations: string[] };
  states?: { controlsChecked: number; byState: Record<string, number>; narrowestRingPx: number | null; clicks: Record<string, { focused: string; focusVisible: boolean; ring: boolean }> };
  contrast?: { nodesChecked: number; lowest: number | null; byState: Record<string, { node: string; ratio: number; needs: number; sampled: boolean }[]> };
  ariaHiddenFocus?: { nodesChecked: number; nodes: string[] };
  focusReturn?: Record<string, string>;
  filenames?: Record<string, unknown>;
  held?: Record<string, { ms: number; inFirstFrame: boolean; heldCalls: number }>;
  tooltipDelay?: { firstMs: number; nextMs: number; afterRestMs: number };
  reversal?: Record<string, unknown>;
  firstPaint?: Record<string, string[]>;
  flash?: Record<string, { frames: number; flashes: number; firstFrame: string }>;
  live?: Record<string, number | null>;
  type?: { sizesSeen: number[]; families: string[]; weightExceptions: string[] };
  loading?: { shifts: number; boxes: Record<string, unknown> };
  motion?: MotionGate;
  axe?: { statesChecked: number; violations: number; incompleteRules: string[]; byState: Record<string, AxeState> };
  text?: { smallestTextPx: number };
  focus?: { focusableElementsChecked: number };
  names?: { interactiveElementsChecked: number };
  language?: { bannedTerms: number };
  desktop?: { statesChecked: number };
  overflow?: Record<string, { scrollWidth: number; clientWidth: number; outside: number; spill: number }>;
  stable?: { sizes: string[]; anchors: string[]; statesPerSize: number };
  restore?: { restoredAfterReload: boolean; survivesCorruptStorage: boolean };
  journeys?: Record<string, { name: string; steps: number; stepBudget: number; passed: boolean }>;
  shortcuts?: Record<string, ShortcutResult>;
  forced?: { stateAndThemeRuns: number; focusableElementsChecked: number };
  tokens?: { filesRead: number; linesRead: number; themes: string[] };
  overlay?: Record<string, { query: string | null; body: string }>;
  ime?: { paletteQuery: string | null; paletteOpen: boolean; countInKept: boolean; cue: string };
  job?: JobGate;
  progress?: Record<string, unknown>;
}
interface Report {
  generatedFor: string;
  browser?: { channel: string; version: string };
  gates: Gates;
  info?: { targetsUnder24px: string[] };
  failures?: string[];
  passed?: boolean;
}

const failures: string[] = [];
const report: Report = { generatedFor: 'dist/page/', gates: {} };
const fail = (gate: string, message: string) => failures.push(`[${gate}] ${message}`);

const { url, close } = await serve();
const { browser, channel } = await launch();
report.browser = { channel, version: browser.version() };

// ---------------------------------------------------------------- states ---

const openPalette = async (page: Page): Promise<void> => {
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.palette');
};

/** Waits until the window shows this phase (the `data-phase` of `.app`). */
const phaseIs = (page: Page, phase: string, timeout = 5000) => page.waitForSelector(`.app[data-phase="${phase}"]`, { timeout });

/** A take from Ready: Record, then wait for the take to be recording. */
async function recordTake(page: Page, mod = 'Control'): Promise<void> {
  await page.keyboard.press(`${mod}+r`);
  await phaseIs(page, 'recording');
}

/** A short take that has been stopped and saved. */
async function savedTake(page: Page, mod = 'Control'): Promise<void> {
  await recordTake(page, mod);
  await page.waitForTimeout(400);
  await page.keyboard.press(`${mod}+.`);
  await phaseIs(page, 'saved');
}

async function reviewTake(page: Page, mod = 'Control'): Promise<void> {
  await savedTake(page, mod);
  await page.keyboard.press(`${mod}+p`);
  await phaseIs(page, 'reviewing');
}

async function openSettings(page: Page): Promise<void> {
  await page.keyboard.press('Control+,');
  await page.waitForSelector('.sheet [data-radio-value="wasapi:headset"], .sheet .setting-error');
}

/** Types into a settings field and leaves it, as a person does. */
async function setField(page: Page, selector: string, value: string): Promise<void> {
  await page.fill(selector, value);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(120);
}

/** Every code a take can fail with in the stand-in (src/bridge.fake.ts, `record-failed-<CODE>`). */
const RECORD_FAILURES = [
  'DESTINATION_UNSET', 'DESTINATION_MISSING', 'DESTINATION_UNWRITABLE', 'SESSION_INVALID', 'TIMER_INVALID',
  'INPUT_NONE', 'INPUT_PINNED_MISSING', 'INPUT_CHANNEL_INVALID', 'INPUT_OPEN_FAILED', 'INPUT_PERMISSION',
  'CAPTURE_INTERRUPTED', 'CAPTURE_OVERFLOW', 'WRITE_FAILED', 'WRITE_FAILED-NONE', 'INTERNAL', 'USAGE',
  'TOOL_CRASHED', 'TOOL_STALLED', 'TOOL_PROTOCOL', 'TOOL_NOT_FOUND', 'TOOL_INCOMPATIBLE', 'SOMETHING_NEW',
] as const;
/** Problems the settings report before anything is recorded. */
const SETTINGS_PROBLEMS = [
  'folder-DESTINATION_UNSET', 'folder-DESTINATION_MISSING', 'folder-DESTINATION_UNWRITABLE',
  'input-INPUT_NONE', 'input-INPUT_PINNED_MISSING', 'input-INPUT_CHANNEL_INVALID', 'input-INPUT_OPEN_FAILED', 'input-INPUT_PERMISSION',
  'session-invalid', 'damaged', 'damaged-TOOL_INCOMPATIBLE', 'tool-check-failed', 'broken',
] as const;

/** Every code a speech-model download can fail with in the stand-in (`models-failed-<CODE>`). */
const MODEL_FAILURES = ['DOWNLOAD_FAILED', 'DOWNLOAD_MISMATCH', 'MODELS_NO_SPACE', 'MODELS_UNWRITABLE', 'MODELS_BUSY'] as const;

/** From the offer in the take area, Download, then wait for `until`. */
async function downloadModels(page: Page, until: string): Promise<void> {
  await page.click('#models-download');
  await page.waitForSelector(until, { timeout: 5000 });
}

async function openSettingsAtModels(page: Page): Promise<void> {
  await openSettings(page);
  await page.locator('#label-models').scrollIntoViewIfNeeded();
}

const failed = async (page: Page): Promise<void> => {
  await page.keyboard.press('Control+r');
  await page.waitForSelector('[data-problem]', { timeout: 5000 });
};

// Name: the stand-in fixture it opens on and the steps that reach it. Every one is checked with
// axe and the page checks in both themes, under forced colours, and laid out at all four sizes.
const STATES: Record<string, { fixture: string; run: Run }> = {
  ready: { fixture: 'default', run: async () => {} },
  'ready-with-cue': { fixture: 'default', run: async (page) => fill(page) },
  palette: { fixture: 'default', run: async (page) => { await fill(page); await openPalette(page); } },
  'palette-no-match': { fixture: 'default', run: async (page) => { await openPalette(page); await page.keyboard.type('zzq'); } },
  about: {
    fixture: 'default',
    run: async (page) => {
      await openPalette(page);
      await page.keyboard.type('about');
      await page.keyboard.press('Enter');
      await page.waitForSelector('.dialog');
    },
  },
  settings: { fixture: 'default', run: openSettings },
  'settings-stereo': { fixture: 'stereo', run: openSettings },
  'settings-mono-input': { fixture: 'mono-input', run: openSettings },
  'settings-custom-name': { fixture: 'default', run: async (page) => { await openSettings(page); await setField(page, '#setting-session', 'Chapter two'); } },
  'settings-refused': { fixture: 'default', run: async (page) => { await openSettings(page); await setField(page, '#setting-count-in', '99'); } },
  'settings-name-refused': { fixture: 'default', run: async (page) => { await openSettings(page); await setField(page, '#setting-session', 'a/b'); } },
  'settings-unwritable': { fixture: 'unwritable', run: async (page) => { await openSettings(page); await setField(page, '#setting-count-in', '2'); } },
  'settings-inputs-failed': { fixture: 'inputs-failed', run: async (page) => { await page.keyboard.press('Control+,'); await page.waitForSelector('.sheet .setting-error'); } },
  'settings-dense': { fixture: 'dense', run: openSettings },
  'cue-cleared': { fixture: 'default', run: async (page) => { await fill(page); await page.keyboard.press('Control+Shift+D'); await page.waitForSelector('[data-notice]'); } },
  'timer-on': { fixture: 'timed', run: async () => {} },
  'timer-refused': { fixture: 'default', run: async (page) => { await page.keyboard.press('Control+t'); await page.keyboard.type('0'); await page.keyboard.press('Enter'); await page.waitForSelector('#timer-error'); } },
  'count-in': { fixture: 'count-in', run: async (page) => { await page.keyboard.press('Control+r'); await phaseIs(page, 'count-in'); } },
  opening: { fixture: 'opening-slow', run: async (page) => { await page.keyboard.press('Control+r'); await page.waitForSelector('.wait'); } },
  recording: { fixture: 'default', run: async (page) => { await fill(page); await recordTake(page); await page.waitForTimeout(300); } },
  'recording-timed': { fixture: 'timed', run: async (page) => { await recordTake(page); await page.waitForTimeout(300); } },
  'recording-clipped': { fixture: 'clipped', run: async (page) => { await recordTake(page); await page.waitForTimeout(1000); } },
  'recording-stalled': { fixture: 'stalled', run: async (page) => { await recordTake(page); await page.waitForSelector('text=No sound has reached', { timeout: 6000 }); } },
  'recording-stereo': { fixture: 'stereo', run: async (page) => { await recordTake(page); await page.waitForTimeout(300); } },
  'recording-transcript': { fixture: 'transcript', run: async (page) => { await fill(page); await recordTake(page); await page.waitForTimeout(4000); } },
  'recording-transcript-no-cue': { fixture: 'transcript', run: async (page) => { await recordTake(page); await page.waitForTimeout(4000); } },
  launch: { fixture: 'launch', run: async (page) => { await phaseIs(page, 'recording'); await page.waitForTimeout(300); } },
  saved: { fixture: 'default', run: async (page) => { await fill(page); await savedTake(page); } },
  'saved-transcript': { fixture: 'transcript', run: async (page) => { await fill(page); await recordTake(page); await page.waitForTimeout(3000); await page.keyboard.press('Control+.'); await phaseIs(page, 'saved'); } },
  'saved-padded': { fixture: 'timed', run: async (page) => savedTake(page) },
  'saved-clipped': { fixture: 'clipped', run: async (page) => { await recordTake(page); await page.waitForTimeout(1000); await page.keyboard.press('Control+.'); await phaseIs(page, 'saved'); } },
  reviewing: { fixture: 'default', run: async (page) => { await reviewTake(page); await page.waitForSelector('[data-position]'); } },
  'review-done': { fixture: 'default', run: async (page) => { await reviewTake(page); await page.waitForSelector('text=Play again', { timeout: 5000 }); } },
  'review-play-failed': { fixture: 'play-failed', run: async (page) => { await reviewTake(page); await page.waitForSelector('[data-problem]'); } },
  'review-take-missing': { fixture: 'play-missing', run: async (page) => { await reviewTake(page); await page.waitForSelector('[data-problem]'); } },
  'review-trash-failed': { fixture: 'trash-failed', run: async (page) => { await reviewTake(page); await page.click('#delete'); await page.waitForSelector('[data-problem]'); } },
  'review-trash-missing': { fixture: 'trash-missing', run: async (page) => { await reviewTake(page); await page.click('#delete'); await page.waitForSelector('[data-problem]'); } },
  trashed: { fixture: 'default', run: async (page) => { await reviewTake(page); await page.click('#delete'); await page.waitForSelector('[data-notice]'); } },
  recovery: { fixture: 'recovery', run: async (page) => { await page.waitForSelector('[data-notice]'); } },
  'folder-gone': { fixture: 'folder-gone', run: async (page) => { await page.click('#open-folder'); await page.waitForSelector('[data-problem]'); } },
  dense: { fixture: 'dense', run: async () => {} },
  'dense-recording': { fixture: 'dense', run: async (page) => { await recordTake(page); await page.waitForTimeout(300); } },
  'dense-saved': { fixture: 'dense', run: async (page) => savedTake(page) },
  loading: { fixture: 'loading', run: async (page) => { await page.waitForSelector('.wait'); } },
  'first-run': { fixture: 'first-run', run: async (page) => { await page.waitForSelector('#use-folder'); } },
  'first-run-refused': { fixture: 'first-run-refused', run: async (page) => { await page.waitForSelector('#use-folder'); await page.keyboard.press('Enter'); await page.waitForSelector('[data-problem]'); } },
  'models-offer': { fixture: 'models-missing', run: async (page) => void (await page.waitForSelector('[data-models="needed"]')) },
  'models-damaged': { fixture: 'models-damaged', run: async (page) => void (await page.waitForSelector('[data-models="needed"]')) },
  'models-offer-saved': { fixture: 'models-missing', run: async (page) => { await fill(page); await savedTake(page); await page.waitForSelector('[data-models="needed"]'); } },
  'models-downloading': { fixture: 'models-slow', run: async (page) => { await downloadModels(page, '[data-models="downloading"]'); await page.waitForTimeout(600); } },
  'models-installed': { fixture: 'models-missing', run: async (page) => downloadModels(page, '[data-notice]') },
  'settings-models': { fixture: 'models-missing', run: openSettingsAtModels },
  'settings-models-ready': { fixture: 'default', run: openSettingsAtModels },
  'settings-models-downloading': { fixture: 'models-slow', run: async (page) => { await openSettingsAtModels(page); await page.click('#settings-models-download'); await page.waitForSelector('#settings-models-cancel'); await page.waitForTimeout(600); } },
  ...Object.fromEntries(MODEL_FAILURES.map((code) => [`models-failed-${code}`, { fixture: `models-failed-${code}`, run: async (page: Page) => downloadModels(page, '[data-models="failed"]') }])),
  ...Object.fromEntries(SETTINGS_PROBLEMS.map((fixture) => [fixture, { fixture, run: async (page: Page) => void (await page.waitForSelector('[data-problem]')) }])),
  ...Object.fromEntries(RECORD_FAILURES.map((code) => [`record-failed-${code}`, { fixture: `record-failed-${code}`, run: failed }])),
  // A timer the recorder refuses is shown at the timer, where it is fixed, not as a problem screen.
  'record-failed-TIMER_INVALID': { fixture: 'record-failed-TIMER_INVALID', run: async (page) => { await page.keyboard.press('Control+r'); await page.waitForSelector('#timer-error'); } },
};

async function inState<T>(name: string, options: PageOptions, run: (page: Page) => Promise<T>): Promise<T> {
  const { context, page, errors } = await openPage(browser, options);
  try {
    const state = STATES[name];
    if (!state) throw new Error(`no state named ${name}`);
    await load(page, url, state.fixture);
    await state.run(page);
    await park(page);
    await settle(page);
    return await run(page);
  } finally {
    if (errors.length) fail('page', `${name}: ${errors.join(' | ')}`);
    await context.close();
  }
}

// ------------------------------------------------------------------ css ---

const LAYOUT = [
  'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height', 'top', 'right', 'bottom', 'left', 'inset',
  'margin', 'padding', 'border-width', 'font-size', 'line-height', 'flex-basis', 'gap', 'grid-template-columns',
];

async function cssGate() {
  const { context, page } = await openPage(browser, { width: 1280, height: 800 });
  await load(page, url);
  const collected = await page.evaluate(() => {
    const rootStyle = getComputedStyle(document.documentElement);
    const resolve = (text: string): string => {
      let out = text;
      for (let i = 0; i < 6 && out.includes('var('); i++) {
        out = out.replace(/var\(\s*(--[\w-]+)\s*(?:,[^()]*)?\)/g, (_: string, name: string) => rootStyle.getPropertyValue(name).trim() || '0s');
      }
      return out;
    };
    const found: CssDeclaration[] = [];
    const timing: CssDeclaration[] = [];
    const frames: KeyframeScale[] = [];
    const tokens: { name: string; value: string }[] = [];
    const EASING = /cubic-bezier\(|linear\(|^\s*(?:ease|ease-in|ease-out|ease-in-out)\s*$/;
    const walk = (list: CSSRuleList, prefix: string, starting: boolean): void => {
      for (const rule of [...list] as (CSSStyleRule & CSSGroupingRule)[]) {
        // @keyframes: what each animation starts from.
        if (rule instanceof CSSKeyframesRule) {
          for (const frame of [...rule.cssRules] as CSSKeyframeRule[]) {
            frames.push({ where: `@keyframes ${rule.name} ${frame.keyText}`, start: /(^|,\s*)(0%|from)\b/.test(frame.keyText), transform: resolve(frame.style.getPropertyValue('transform')), scale: resolve(frame.style.getPropertyValue('scale')) });
          }
          continue;
        }
        const startingRule = starting || rule.constructor.name === 'CSSStartingStyleRule';
        const selector = rule.selectorText ? rule.selectorText.replaceAll('&', prefix || '') : prefix;
        if (rule.style) {
          const loops = rule.style.getPropertyValue('animation-iteration-count') === 'infinite';
          for (const name of ['transition', 'transition-property', 'transition-duration', 'animation', 'animation-duration']) {
            const value = rule.style.getPropertyValue(name);
            if (value) found.push({ selector: selector || rule.cssText.slice(0, 40), name, raw: value, value: resolve(value), loops });
          }
          for (const name of ['transition', 'animation', 'transition-timing-function', 'animation-timing-function']) {
            const value = rule.style.getPropertyValue(name);
            if (value) timing.push({ selector: selector || rule.cssText.slice(0, 40), name, raw: value, value: resolve(value), loops });
          }
          // Where an entrance starts and an exit ends: Base UI's data-starting-style and
          // data-ending-style, and @starting-style.
          if (startingRule || /starting-style|ending-style/.test(selector)) {
            const transform = resolve(rule.style.getPropertyValue('transform'));
            const scale = resolve(rule.style.getPropertyValue('scale'));
            if (transform || scale) frames.push({ where: `${startingRule ? '@starting-style ' : ''}${selector}`, start: true, transform, scale });
          }
          // Easing tokens (src/styles/tokens.css and anything else that defines one).
          for (const name of [...rule.style]) {
            if (!name.startsWith('--')) continue;
            const value = rule.style.getPropertyValue(name).trim();
            if (EASING.test(value) && !tokens.some((t) => t.name === name && t.value === value)) tokens.push({ name, value });
          }
        }
        if (rule.cssRules?.length) walk(rule.cssRules, selector, startingRule);
      }
    };
    for (const sheet of document.styleSheets) walk(sheet.cssRules, '', false);
    return { found, timing, frames, tokens };
  });
  await context.close();
  const rules = collected.found;
  timingGate(collected.timing, collected.frames, collected.tokens);

  const splitTop = (text: string): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let current = '';
    for (const ch of text) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) {
        parts.push(current.trim());
        current = '';
      } else current += ch;
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
  };
  const toMs = (token: string) => (token.endsWith('ms') ? parseFloat(token) : parseFloat(token) * 1000);
  const times = (segment: string) => (segment.replace(/\([^()]*\)/g, '').match(/(?<![\w.-])\d*\.?\d+m?s\b/g) ?? []).map(toMs);

  let longest = 0;
  let longestSheet = 0;
  let violations: string[] = [];
  const real = rules.length;
  // Three planted rules prove the classifier works; they are removed again below.
  rules.push(
    { selector: '.planted-a', name: 'transition', raw: 'all 1s', value: 'all 1s' },
    { selector: '.planted-b', name: 'transition', raw: 'height .2s', value: 'height .2s' },
    { selector: '.planted-c', name: 'animation-duration', raw: '.5s', value: '.5s' },
  );
  for (const rule of rules) {
    const isSheet = /\.sheet\b/.test(rule.selector);
    const segments = splitTop(rule.value);
    if (rule.name === 'transition' || rule.name === 'transition-property') {
      for (const segment of segments) {
        const property = segment.split(/\s+/)[0] ?? '';
        if (property === 'all') violations.push(`${rule.selector} { ${rule.name}: ${rule.raw} } uses "all"`);
        if (LAYOUT.some((p) => property === p || property.startsWith(`${p}-`))) {
          violations.push(`${rule.selector} animates layout property ${property}`);
        }
      }
    }
    if (rule.name === 'transition-property') continue;
    const infinite = rule.loops || /\binfinite\b/.test(rule.value);
    for (const segment of segments) {
      const all = times(segment);
      const duration = rule.name.endsWith('duration') ? Math.max(0, ...all) : (all[0] ?? 0);
      if (infinite) continue; // spinner loop, reported under motion
      if (!rule.selector.startsWith('.planted-')) {
        if (isSheet) longestSheet = Math.max(longestSheet, duration);
        else longest = Math.max(longest, duration);
      }
      if (duration > (isSheet ? 450 : 300)) {
        violations.push(`${rule.selector} { ${rule.name}: ${rule.raw} } runs ${duration} ms`);
      }
    }
  }
  const planted = violations.filter((v) => v.includes('.planted-'));
  if (planted.length !== 4) fail('audit', `css self-test caught ${planted.length} of 4 planted violations`);
  violations = violations.filter((v) => !v.includes('.planted-'));
  report.gates.css = {
    selfTest: `${planted.length} of 4 planted violations caught`,
    declarationsRead: real,
    longestMs: longest,
    longestSheetMs: longestSheet,
    violations,
  };
  violations.forEach((v) => fail('css', v));
}

// --------------------------------------------------------------- timing ---
// Every timing function in the shipped stylesheets and every easing token: nothing eases in,
// nothing starts slowly (enter and leave use ease-out), and no curve overshoots its end or pulls
// back below its start (a spring's bounce is 0 by default). Every entrance starts, and
// every exit ends, at scale 0.9 or more, never at scale(0).

/** What a timing function does: where its output goes and how fast it starts and ends. */
interface Curve {
  text: string;
  max: number;
  min: number;
  startSlope: number;
  endSlope: number;
}
const KEYWORD_CURVES: Record<string, [number, number, number, number]> = {
  ease: [0.25, 0.1, 0.25, 1],
  'ease-in': [0.42, 0, 1, 1],
  'ease-out': [0, 0, 0.58, 1],
  'ease-in-out': [0.42, 0, 0.58, 1],
  linear: [0, 0, 1, 1],
};
const TIMING = /cubic-bezier\([^)]*\)|linear\([^)]*\)|steps\([^)]*\)|(?<![\w-])(?:ease-in-out|ease-in|ease-out|ease|linear|step-start|step-end)(?![\w-])/g;

function bezier([x1, y1, x2, y2]: [number, number, number, number], text: string): Curve {
  let max = 0;
  let min = 0;
  for (let i = 0; i <= 1000; i++) {
    const t = i / 1000;
    const y = 3 * (1 - t) ** 2 * t * y1 + 3 * (1 - t) * t ** 2 * y2 + t ** 3;
    max = Math.max(max, y);
    min = Math.min(min, y);
  }
  const startSlope = x1 > 0 ? y1 / x1 : y1 > 0 ? Infinity : x2 > 0 ? y2 / x2 : Infinity;
  const endSlope = x2 < 1 ? (1 - y2) / (1 - x2) : y2 < 1 ? Infinity : x1 < 1 ? (1 - y1) / (1 - x1) : Infinity;
  return { text, max, min, startSlope, endSlope };
}

/** A timing function's curve, or null for steps(), which jump instead of easing. */
function curveOf(text: string): Curve | null {
  const fn = /^(cubic-bezier|linear|steps)\((.*)\)$/s.exec(text.trim());
  if (!fn) {
    if (text === 'step-start' || text === 'step-end') return null;
    const k = KEYWORD_CURVES[text];
    return k ? bezier(k, text) : null;
  }
  const [, kind, body = ''] = fn;
  if (kind === 'steps') return null;
  if (kind === 'cubic-bezier') {
    const n = body.split(',').map(Number);
    return bezier([n[0] ?? 0, n[1] ?? 0, n[2] ?? 1, n[3] ?? 1], text);
  }
  // linear(): points with optional input positions; positions left out are spread evenly.
  const points = body.split(',').map((entry) => {
    const [value = '0', ...at] = entry.trim().split(/\s+/);
    return { y: Number(value), x: at.length ? parseFloat(at[0] ?? '') / 100 : Number.NaN };
  });
  points.forEach((p, i) => {
    if (Number.isNaN(p.x)) p.x = i === 0 ? 0 : i === points.length - 1 ? 1 : Number.NaN;
  });
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]!;
    if (!Number.isNaN(p.x)) continue;
    let j = i;
    while (Number.isNaN(points[j]!.x)) j++;
    const a = points[i - 1]!.x;
    const b = points[j]!.x;
    for (let k = i; k < j; k++) points[k]!.x = a + ((b - a) * (k - i + 1)) / (j - i + 1);
  }
  const ys = points.map((p) => p.y);
  const slope = (p: { x: number; y: number }, q: { x: number; y: number }) => (q.x > p.x ? (q.y - p.y) / (q.x - p.x) : Infinity);
  return {
    text,
    max: Math.max(...ys),
    min: Math.min(...ys),
    startSlope: points.length > 1 ? slope(points[0]!, points[1]!) : 1,
    endSlope: points.length > 1 ? slope(points.at(-2)!, points.at(-1)!) : 1,
  };
}

/** What is wrong with one timing function, or null. */
function judgeCurve(text: string): string | null {
  const curve = curveOf(text);
  if (!curve) return null;
  if (curve.max > 1.0005) return `overshoots to ${curve.max.toFixed(3)} (a bounce; bounce is 0 by default)`;
  if (curve.min < -0.0005) return `pulls back to ${curve.min.toFixed(3)} before it moves`;
  if (curve.startSlope < 0.999 && curve.endSlope > 1.001) return 'eases in';
  if (curve.startSlope < 0.999) return 'starts slowly (ease or ease-in-out); enter and leave use ease-out';
  return null;
}

/** The smallest scale a transform or scale value names, or null when it names none. */
function smallestScale(transform: string, scale: string): number | null {
  const values: number[] = [];
  for (const m of transform.matchAll(/\bscale(?:X|Y|3d)?\(([^)]*)\)/g)) values.push(...(m[1] ?? '').split(',').map((v) => (v.trim().endsWith('%') ? parseFloat(v) / 100 : parseFloat(v))).filter((v) => !Number.isNaN(v)));
  if (scale && scale !== 'none') values.push(...scale.trim().split(/\s+/).map((v) => (v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v))).filter((v) => !Number.isNaN(v)));
  return values.length ? Math.min(...values) : null;
}

function timingGate(declarations: CssDeclaration[], frames: KeyframeScale[], tokens: { name: string; value: string }[]): void {
  const violations: string[] = [];
  const check = (where: string, list: CssDeclaration[], frameList: KeyframeScale[], tokenList: { name: string; value: string }[]): void => {
    for (const d of list) {
      if (d.loops || /\binfinite\b/.test(d.value)) continue; // a spinner's loop is linear by design
      const segments = d.value.split(/,(?![^(]*\))/).map((t) => t.trim()).filter(Boolean);
      for (const segment of segments) {
        const fns = segment.match(TIMING) ?? [];
        // A transition or animation shorthand with no timing function eases with the default, ease.
        if ((d.name === 'transition' || d.name === 'animation') && !fns.length && !/^none\b/.test(segment)) {
          violations.push(`${where}${d.selector} { ${d.name}: ${d.raw} } has no timing function, so it eases with the default ease, which starts slowly`);
        }
        for (const fn of fns) {
          const problem = judgeCurve(fn);
          if (problem) violations.push(`${where}${d.selector} { ${d.name}: ${d.raw} }: ${fn} ${problem}`);
        }
      }
    }
    for (const f of frameList) {
      if (!f.start) continue;
      const smallest = smallestScale(f.transform, f.scale);
      if (smallest !== null && smallest < 0.9) violations.push(`${where}${f.where} starts or ends at scale ${smallest} (an entrance starts at 0.9 or more, never from scale(0))`);
    }
    for (const t of tokenList) {
      for (const fn of t.value.match(TIMING) ?? []) {
        const problem = judgeCurve(fn);
        if (problem) violations.push(`${where}token ${t.name}: ${fn} ${problem}`);
      }
    }
  };
  // Planted rules prove the classifier: each of these must be caught, and is removed below.
  check(
    'planted: ',
    [
      { selector: '.planted-in', name: 'transition', raw: 'opacity 100ms ease-in', value: 'opacity 100ms ease-in' },
      { selector: '.planted-bounce', name: 'transition-timing-function', raw: 'cubic-bezier(0.34, 1.56, 0.64, 1)', value: 'cubic-bezier(0.34, 1.56, 0.64, 1)' },
      { selector: '.planted-default', name: 'transition', raw: 'opacity 100ms', value: 'opacity 100ms' },
    ],
    [
      { where: '@keyframes planted-pop 0%', start: true, transform: 'scale(0)', scale: '' },
      { where: '.planted-enter[data-starting-style]', start: true, transform: '', scale: '0.5' },
    ],
    [{ name: '--planted-spring', value: 'linear(0, 0.6, 1.08, 0.98, 1)' }],
  );
  const planted = violations.length;
  if (planted !== 6) fail('audit', `timing self-test caught ${planted} of 6 planted violations`);
  violations.length = 0;
  check('', declarations, frames, tokens);
  report.gates.timing = {
    selfTest: `${planted} of 6 planted violations caught`,
    timingDeclarationsRead: declarations.length,
    entrancesRead: frames.length,
    tokens: tokens.map((t) => `${t.name}: ${t.value}`),
    violations: [...violations],
  };
  violations.forEach((v) => fail('timing', v));
}

// --------------------------------------------------------------- motion ---

const RECORDER = (): void => {
  window.__seen = new WeakSet();
  window.__motion = [];
  const describe = (el: Element | null): string => {
    if (!el) return 'unknown';
    const cls = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean).slice(0, 3).join('.') : '';
    return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ''}`;
  };
  const tick = () => {
    for (const animation of document.getAnimations()) {
      if (window.__seen.has(animation)) continue;
      window.__seen.add(animation);
      const effect = animation.effect as KeyframeEffect | null;
      const timing: ComputedEffectTiming = effect?.getComputedTiming?.() ?? {};
      const target = effect?.target ?? null;
      let properties: string[] = [];
      try {
        properties = [...new Set((effect as KeyframeEffect).getKeyframes().flatMap((k) => Object.keys(k)))].filter(
          (k) => !['offset', 'easing', 'composite', 'computedOffset'].includes(k),
        );
      } catch {
        properties = [];
      }
      let easings: string[] = [];
      try {
        easings = [effect?.getTiming().easing ?? 'linear', ...(effect as KeyframeEffect).getKeyframes().map((k) => k.easing ?? 'linear')];
      } catch {
        easings = [];
      }
      window.__motion.push({
        easings: [...new Set(easings)],
        kind: animation.constructor.name,
        name: (animation as Animation & { transitionProperty?: string; animationName?: string }).transitionProperty ?? (animation as Animation & { animationName?: string }).animationName ?? 'script',
        properties,
        duration: Number(timing.duration) || 0,
        iterations: timing.iterations === Infinity ? 'infinite' : timing.iterations,
        target: describe(target),
        inSheet: Boolean(target?.closest?.('.sheet')),
      });
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

const drain = (page: Page): Promise<MotionRecord[]> =>
  page.evaluate(() => {
    const out = window.__motion;
    window.__motion = [];
    return out;
  });

const LAYOUT_JS = ['width', 'height', 'top', 'left', 'right', 'bottom', 'margin', 'padding', 'fontSize', 'inset'];
// Endless animations that are allowed: the spinner, and the scroll-driven fade at the end of a scroll area.
const ENDLESS_OK = ['spin', 'scroll-cue'];

function judge(records: MotionRecord[], label: string): string[] {
  const violations: string[] = [];
  for (const r of records) {
    const props = r.properties.length ? r.properties : [r.name];
    if (r.iterations === 'infinite' || ENDLESS_OK.includes(r.name)) {
      if (!ENDLESS_OK.includes(r.name)) violations.push(`${label}: endless animation ${r.name} on ${r.target}`);
      continue;
    }
    // The curve an animation actually ran with (the timing gate reads the sheets).
    for (const easing of r.easings ?? []) {
      const problem = judgeCurve(easing);
      if (problem) violations.push(`${label}: ${r.name} on ${r.target} ran with ${easing}, which ${problem}`);
    }
    const limit = r.inSheet ? 450 : 300;
    if (r.duration > limit) violations.push(`${label}: ${r.name} on ${r.target} runs ${r.duration} ms (limit ${limit})`);
    for (const p of props) {
      if (LAYOUT_JS.some((l) => p === l || p.startsWith(l))) violations.push(`${label}: layout property ${p} animates on ${r.target}`);
    }
  }
  return violations;
}

async function motionGate() {
  const out: MotionGate = { pointer: {}, keyboard: {}, reducedMotion: {} };
  // The Settings button in the footer: it has a tooltip and opens the one sheet.
  const settingsButton = '#open-settings';

  // Pointer session: everything a mouse user triggers.
  {
    const { context, page } = await openPage(browser, { width: VIEW.width, height: VIEW.height });
    await page.addInitScript(RECORDER);
    await load(page, url);
    await fill(page);
    await drain(page);
    const steps: [string, () => Promise<void>][] = [
      ['hover and press a button', async () => {
        await page.hover('#timer-switch');
        await page.mouse.down();
        await page.waitForTimeout(160);
        await page.mouse.up();
        await page.waitForTimeout(250);
        await page.click('#timer-switch');
        await page.mouse.move(300, 4);
        await page.waitForTimeout(250);
      }],
      ['tooltip', async () => {
        await page.hover(settingsButton);
        await page.waitForTimeout(800);
        await page.mouse.move(300, 4);
        await page.waitForTimeout(200);
      }],
      ['open and close the settings sheet', async () => {
        await page.click(settingsButton);
        await page.waitForSelector('.sheet');
        await page.waitForTimeout(500);
        await page.getByRole('button', { name: 'Close' }).click();
        await page.waitForTimeout(450);
      }],
      ['open and close a dialog', async () => {
        await page.click(settingsButton);
        await page.waitForSelector('.sheet');
        await page.waitForTimeout(500);
        await page.getByRole('button', { name: /^About/ }).click();
        await page.waitForSelector('.dialog');
        await page.waitForTimeout(350);
        await page.locator('.dialog').getByRole('button', { name: 'Close' }).click();
        await page.waitForTimeout(350);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(450);
      }],
    ];
    for (const [label, run] of steps) {
      await run();
      const records = await drain(page);
      out.pointer[label] = records.map((r) => `${r.name} ${r.duration}ms on ${r.target}`);
      judge(records, `pointer/${label}`).forEach((v) => fail('motion', v));
    }
    await context.close();
  }

  // Popovers animate from their trigger: the origin must not be the centre.
  {
    const { context, page } = await openPage(browser, VIEW);
    await load(page, url);
    await page.hover(settingsButton);
    await page.waitForSelector('.tooltip');
    const origin = await page.evaluate(() => {
      const popup = document.querySelector('.tooltip') as Element;
      const box = popup.getBoundingClientRect();
      const [x = NaN, y = NaN] = getComputedStyle(popup).transformOrigin.split(' ').map(parseFloat);
      return { x, y, width: box.width, height: box.height };
    });
    out.tooltipTransformOrigin = origin;
    const centred = Math.abs(origin.x - origin.width / 2) < 2 && Math.abs(origin.y - origin.height / 2) < 2;
    if (centred) fail('motion', 'the tooltip animates from its centre, not from its trigger');
    await context.close();
  }

  // Keyboard session: actions started from the keyboard must not animate.
  {
    const { context, page } = await openPage(browser, VIEW);
    await page.addInitScript(RECORDER);
    await load(page, url);
    await fill(page);
    await page.locator('#field-body').focus();
    await page.keyboard.press('End');
    await drain(page);
    const steps: [string, () => Promise<void>][] = [
      ['Ctrl+K opens the palette', async () => {
        await openPalette(page);
        await page.waitForTimeout(200);
      }],
      ['arrow keys move through commands', async () => {
        for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowDown');
        await page.waitForTimeout(150);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);
      }],
      ['Ctrl+, opens Settings and arrows choose a microphone', async () => {
        await openSettings(page);
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('ArrowUp');
        await page.waitForTimeout(150);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(500);
      }],
      ['Ctrl+T turns the timer on and off', async () => {
        await page.keyboard.press('Control+t');
        await page.waitForTimeout(150);
        await page.keyboard.press('Control+t');
        await page.waitForTimeout(250);
      }],
      ['a shortcut that shows a notice', async () => {
        await page.keyboard.press('Control+Shift+D');
        await page.waitForSelector('[data-notice]');
        await page.waitForTimeout(300);
      }],
    ];
    for (const [label, run] of steps) {
      await run();
      // Wait indicators (skeleton, spinner) are exempt: their delayed appearance is a timing rule.
      const records = (await drain(page)).filter(
        (r) => r.iterations !== 'infinite' && !ENDLESS_OK.includes(r.name) && r.duration > 0 && !/skeleton|spinner/.test(r.target),
      );
      out.keyboard[label] = records.map((r) => `${r.name} ${r.duration}ms on ${r.target}`);
      if (records.length) fail('motion', `keyboard/${label}: ${records.length} animation(s) ran: ${out.keyboard[label].join(', ')}`);
    }
    await context.close();
  }

  // Reduced motion: opacity may fade; transforms must not animate.
  {
    const { context, page } = await openPage(browser, { ...VIEW, reducedMotion: 'reduce' });
    await page.addInitScript(RECORDER);
    await load(page, url);
    await fill(page);
    await drain(page);
    await page.hover(settingsButton);
    await page.waitForTimeout(700);
    await page.click('#timer-switch');
    await page.waitForTimeout(300);
    await page.click(settingsButton);
    await page.waitForSelector('.sheet');
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: 'Close' }).click();
    await page.waitForTimeout(400);
    const records = (await drain(page)).filter((r) => r.duration > 0);
    out.reducedMotion.ran = records.map((r) => `${r.name} ${r.duration}ms on ${r.target}`);
    const moving = records.filter((r) => [r.name, ...r.properties].some((p) => /transform|translate|scale|rotate/.test(p)));
    moving.forEach((r) => fail('motion', `reduced motion: ${r.name} still animates on ${r.target}`));
    await context.close();
  }

  report.gates.motion = out;
}

// -------------------------------------------------- per-state page checks ---

/** An element a person operates, with the two properties only some controls have. */
type Control = HTMLElement & { disabled?: boolean; labels?: NodeListOf<HTMLLabelElement> | null };

const PAGE_CHECKS = async (terms: BannedTerms & { scale?: number[]; heavyOk?: string[] }) => {
  const frames = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  const visible = (el: Element): boolean => {
    if (el.closest('[inert]')) return false;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  const describe = (el: Element): string => {
    const id = el.id ? `#${el.id}` : '';
    const cls = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '';
    const label = el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 30) ?? '';
    return `${el.tagName.toLowerCase()}${id}${cls ? `.${cls}` : ''} "${label}"`;
  };

  // -- text size
  const small: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let smallest = Infinity;
  const sizes = new Set<number>();
  const families = new Set<string>();
  const offScale: string[] = [];
  const otherFamily: string[] = [];
  const heavySmall: string[] = [];
  const rootFamily = getComputedStyle(document.body).fontFamily;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node.textContent ?? '').trim()) continue;
    const el = node.parentElement;
    if (!el || !visible(el) || el.closest('script,style')) continue;
    const style = getComputedStyle(el);
    const size = parseFloat(style.fontSize);
    smallest = Math.min(smallest, size);
    if (size < 12) small.push(`${describe(el)} at ${size}px`);
    // One type ramp, one family, and weights by size: every size is a step of
    // the token scale, every text is in the one stack, and nothing under 14 px is semibold or bold.
    sizes.add(size);
    families.add(style.fontFamily);
    if (terms.scale?.length && !terms.scale.includes(size)) offScale.push(`${describe(el)} at ${size}px`);
    if (rootFamily && style.fontFamily !== rootFamily) otherFamily.push(`${describe(el)} in ${style.fontFamily}`);
    const weight = Number(style.fontWeight);
    if (weight >= 600 && size < 14 && !(terms.heavyOk ?? []).some((sel) => el.closest(sel))) heavySmall.push(`${describe(el)} at ${size}px weight ${weight}`);
  }

  // -- plain language: no banned term in any text a person can read, Details and About
  //    included. Developer text is never on screen; "Copy details" copies it without showing it.
  //    Whole words only: "rate" must not match "generate", nor "lab" "available" (a substring
  //    match gives false hits).
  const banned: string[] = [];
  if (terms.terms.length || terms.exact.length) {
    const escape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const whole = (list: string[], flags: string) => (list.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${list.map(escape).join('|')})(?![\\p{L}\\p{N}])`, flags) : null);
    const loose = whole(terms.terms, 'iu');
    const exact = whole(terms.exact, 'u');
    const BANNED = { test: (text: string) => Boolean(loose?.test(text) || exact?.test(text)) };
    const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = words.nextNode(); node; node = words.nextNode()) {
      const el = node.parentElement;
      if (!el || !visible(el) || el.closest('script,style')) continue;
      if (BANNED.test(node.textContent ?? '')) banned.push(`"${(node.textContent ?? '').trim().slice(0, 70)}"`);
    }
    for (const el of document.querySelectorAll('[placeholder],[aria-label]')) {
      if (!visible(el)) continue;
      const text = `${el.getAttribute('placeholder') ?? ''} ${el.getAttribute('aria-label') ?? ''}`;
      if (BANNED.test(text)) banned.push(`attribute "${text.trim()}"`);
    }
  }

  // -- what a word list cannot catch: a template token, an unrendered value or a file path
  //    (the language gate's pattern scan). Text inputs are left out: the cue is the person's own text.
  const patterns: string[] = [];
  const PATTERN = /\{[A-Za-z_]\w*\}|\$\{|%[A-Z_]{2,}%|\bundefined\b|\bNaN\b|\[object Object\]|\b[A-Za-z]:\\[A-Za-z]|\\\\[A-Za-z]|(?:^|\s)\/(?:Users|home|tmp|var)\//;
  {
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const el = node.parentElement;
      if (!el || !visible(el) || el.closest('script,style,textarea')) continue;
      if (PATTERN.test(node.textContent ?? '')) patterns.push(`"${(node.textContent ?? '').trim().slice(0, 70)}"`);
    }
    for (const el of document.querySelectorAll('[aria-label],[placeholder]')) {
      if (visible(el) && PATTERN.test(`${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('placeholder') ?? ''}`)) patterns.push(`attribute on ${describe(el)}`);
    }
  }

  // -- no filled button that only reveals or dismisses
  const filledWrong: string[] = [];
  for (const el of document.querySelectorAll('.btn-primary, [data-filled]')) {
    if (!visible(el)) continue;
    const text = (el.textContent ?? '').trim();
    if (/^(show |hide )?details$|^ok$/i.test(text)) filledWrong.push(`${describe(el)} is a filled button reading "${text}"`);
  }

  // -- what makes a web page of a desktop app
  const webForm: string[] = [];
  for (const el of document.querySelectorAll('select, input[type="range"], input[type="number"], input[type="checkbox"], input[type="radio"], [title]')) {
    if (visible(el) && !el.closest('svg')) webForm.push(`${describe(el)} is a native form control or carries a title tooltip`);
  }
  for (const el of document.body.querySelectorAll('*')) {
    if (!visible(el)) continue;
    const st = getComputedStyle(el);
    if (st.cursor === 'pointer') webForm.push(`${describe(el)} has a pointer cursor`);
    if (st.backdropFilter && st.backdropFilter !== 'none') webForm.push(`${describe(el)} blurs what is behind it`);
    if (/gradient/.test(st.backgroundImage)) webForm.push(`${describe(el)} has a gradient background`);
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? '').trim().length > 1);
    if (!own) continue;
    if (st.textTransform === 'uppercase') webForm.push(`${describe(el)} is set in capitals`);
    if (parseFloat(st.letterSpacing) > parseFloat(st.fontSize) * 0.04) webForm.push(`${describe(el)} is letter-spaced like a label above a heading`);
    if (/^h[1-6]$/i.test(el.tagName) && /[.!?]\s+\S|, not /.test((el.textContent ?? '').trim())) webForm.push(`heading "${(el.textContent ?? '').trim().slice(0, 50)}" reads as a slogan`);
  }

  // -- a button's label stays on one line: a label that wraps reads as two controls
  const wrapped: string[] = [];
  for (const el of document.querySelectorAll<HTMLElement>('.btn')) {
    if (!visible(el)) continue;
    const tops: number[] = [];
    const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      if (!(node.textContent ?? '').trim() || node.parentElement?.closest('[aria-hidden="true"], .sr-only')) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) if (r.width > 1 && r.height > 1) tops.push(r.top);
    }
    const size = parseFloat(getComputedStyle(el).fontSize);
    if (tops.length && Math.max(...tops) - Math.min(...tops) > size * 0.6) wrapped.push(describe(el));
  }
  const cueBox = document.querySelector('.cue-box');
  const cueBorder = cueBox ? getComputedStyle(cueBox).borderTopColor + ' ' + getComputedStyle(cueBox).borderTopWidth : null;

  // -- a scroll area that hides content must show it: a fading edge or a scrollbar
  const clipped: string[] = [];
  for (const el of document.querySelectorAll<HTMLElement>('*')) {
    if (!visible(el)) continue;
    const style = getComputedStyle(el);
    if (!/auto|scroll/.test(style.overflowY) || el.scrollHeight <= el.clientHeight + 1) continue;
    if (el.matches('textarea')) continue; // native text scrolling
    const atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    const hasBar = el.offsetWidth - el.clientWidth > 0;
    const hasFade = style.maskImage !== 'none' && style.maskImage !== '';
    if (!atEnd && !hasBar && !hasFade) clipped.push(`${describe(el)} hides ${el.scrollHeight - el.clientHeight}px with no cue`);
  }

  // -- accessible names and focus styles
  const interactive = [
    ...document.querySelectorAll<Control>(
      'button, a[href], input:not([type="hidden"]), select, textarea, [tabindex], [role="option"], [role="tab"], [role="combobox"], [role="listbox"]',
    ),
  ].filter(
    (el) =>
      visible(el) &&
      !el.disabled &&
      el.getAttribute('aria-disabled') !== 'true' &&
      // Base UI's focus guards are hidden sentinels, not controls.
      !el.hasAttribute('data-base-ui-focus-guard') &&
      el.getAttribute('aria-hidden') !== 'true',
  );

  const nameOf = (el: Control): string => {
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const text = labelledby.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ').trim();
      if (text) return text;
    }
    const aria = el.getAttribute('aria-label');
    if (aria?.trim()) return aria.trim();
    if (el.labels?.length) return [...el.labels].map((l) => l.textContent ?? '').join(' ').trim();
    if (el.matches('input, textarea, select')) return (el.getAttribute('title') ?? el.getAttribute('placeholder') ?? '').trim();
    return (el.textContent ?? '').trim() || (el.getAttribute('title') ?? '').trim();
  };
  const unnamed = interactive
    .filter((el) => !el.matches('[tabindex="-1"]:not(button):not([role])'))
    .filter((el) => !nameOf(el))
    .map(describe);
  // The accessible name contains the visible label (WCAG 2.5.3), so a person who says what
  // they see reaches the control by voice.
  const squash = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase();
  const labelNotInName = interactive
    .filter((el) => el.matches('button, a[href], [role="option"], [role="tab"]') && el.hasAttribute('aria-label'))
    .filter((el) => {
      const shown = squash([...el.childNodes].filter((n) => n.nodeType === 3 || (n.nodeType === 1 && (n as Element).getAttribute('aria-hidden') !== 'true')).map((n) => n.textContent ?? '').join(' '));
      return shown && !squash(nameOf(el)).includes(shown);
    })
    .map(describe);

  // What a person could see change on focus: only paint that exists. An outline or border colour
  // counts only where a line is drawn (a colour on an outline of style none is not a change, and
  // under forced colours it is the only part of a ring that still shows).
  const signature = (el: HTMLElement): string => {
    const parts: string[] = [];
    let node: HTMLElement | null = el;
    for (let depth = 0; node && depth < 5; depth++, node = node.parentElement) {
      const s = getComputedStyle(node);
      const before = getComputedStyle(node, '::before');
      const outline = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 ? `${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor}` : 'no outline';
      const border = s.borderTopStyle !== 'none' && parseFloat(s.borderTopWidth) > 0 ? s.borderTopColor : 'no border';
      parts.push([outline, s.boxShadow, s.backgroundColor, border, before.backgroundColor].join('|'));
    }
    const active = el.getAttribute('aria-activedescendant');
    const activeEl = active ? document.getElementById(active) : el.querySelector?.('[data-active="true"]');
    if (activeEl) {
      const s = getComputedStyle(activeEl);
      parts.push([s.outlineStyle, s.outlineWidth, s.backgroundColor].join('|'));
    }
    return parts.join('\n');
  };

  const focusable = interactive.filter((el) => el.tabIndex >= 0);
  const previous = document.activeElement as HTMLElement | null;
  const noFocusStyle: string[] = [];
  const notFocusable: string[] = [];
  for (const el of focusable) {
    (document.activeElement as HTMLElement | null)?.blur?.();
    const before = signature(el);
    el.focus({ preventScroll: true });
    if (document.activeElement !== el) {
      notFocusable.push(describe(el));
      continue;
    }
    if (signature(el) === before) {
      // Some focus styles arrive with the next render (the list picks a visible row).
      await frames();
      if (signature(el) === before) noFocusStyle.push(describe(el));
    }
  }
  previous?.focus?.({ preventScroll: true });

  // -- target size (reported, not a gate)
  const smallTargets = interactive
    .filter((el) => el.matches('button, a[href], [role="option"], [role="tab"]'))
    .filter((el) => {
      const box = el.getBoundingClientRect();
      return box.width < 24 || box.height < 24;
    })
    .map((el) => {
      const box = el.getBoundingClientRect();
      return `${describe(el)} ${Math.round(box.width)}x${Math.round(box.height)}`;
    });

  // -- horizontal overflow
  const vw = document.documentElement.clientWidth;
  const outside: string[] = [];
  for (const el of document.body.querySelectorAll('*')) {
    if (!visible(el)) continue;
    const box = el.getBoundingClientRect();
    if (box.right > vw + 1 || box.left < -1) outside.push(`${describe(el)} spans ${Math.round(box.left)}..${Math.round(box.right)} of ${vw}`);
  }
  const action = document.querySelector('[data-primary-action]');
  const actionBox = action?.getBoundingClientRect();

  // -- spill: nothing a person operates spills out of its region or the window, and regions
  //    do not overlap. A root with `overflow: hidden` makes "the window never scrolls" pass
  //    trivially, so this checks what is cut off rather than whether it scrolls.
  const vh = window.innerHeight;
  const spill: string[] = [];
  const REGIONS: [string, string][] = [
    ['.titlebar', '.titlebar button, .titlebar h1, .titlebar-status'],
    ['.card', '.card button, .card input, .card textarea, .card [role="meter"], .card p'],
    ['[data-status-bar]', '[data-status-bar] button, [data-status-bar] .footer-mic'],
  ];
  for (const [regionSelector, inside] of REGIONS) {
    const region = document.querySelector(regionSelector);
    if (!region || !visible(region)) continue;
    const r = region.getBoundingClientRect();
    if (r.top < -1 || r.left < -1 || r.bottom > vh + 1 || r.right > vw + 1) spill.push(`${regionSelector} spans ${Math.round(r.top)}..${Math.round(r.bottom)} of ${vh} high, ${Math.round(r.left)}..${Math.round(r.right)} of ${vw} wide`);
    for (const el of document.querySelectorAll(inside)) {
      if (!visible(el)) continue;
      let scroller = el.parentElement;
      while (scroller && scroller !== region && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
      if (scroller && scroller !== region && region.contains(scroller)) continue; // reached by scrolling
      const box = el.getBoundingClientRect();
      if (box.top < r.top - 1 || box.bottom > r.bottom + 1 || box.left < r.left - 1 || box.right > r.right + 1) spill.push(`${describe(el)} spills out of ${regionSelector} (${Math.round(box.top)}..${Math.round(box.bottom)} in ${Math.round(r.top)}..${Math.round(r.bottom)})`);
    }
  }
  const regions = ['.titlebar', '.workspace', '[data-status-bar]'].map((sel) => document.querySelector(sel)).filter((el): el is Element => el !== null && visible(el));
  for (let i = 0; i < regions.length; i++) {
    for (let j = i + 1; j < regions.length; j++) {
      const ra = regions[i];
      const rb = regions[j];
      if (!ra || !rb) continue;
      const a = ra.getBoundingClientRect();
      const b = rb.getBoundingClientRect();
      if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) spill.push(`${describe(ra)} overlaps ${describe(rb)}`);
    }
  }
  const scroller = document.scrollingElement ?? document.documentElement;
  return {
    smallestTextPx: smallest,
    smallText: small,
    sizes: [...sizes],
    families: [...families],
    rootFamily,
    offScale,
    otherFamily,
    heavySmall,
    wrapped,
    cueBorder,
    banned,
    patterns,
    filledWrong,
    webForm: [...new Set(webForm)].slice(0, 12),
    clipped,
    interactiveCount: interactive.length,
    focusableCount: focusable.length,
    unnamed,
    labelNotInName,
    noFocusStyle,
    notFocusable,
    smallTargets,
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: vw,
    outside: outside.slice(0, 12),
    spill,
    scrollRange: { x: scroller.scrollWidth - scroller.clientWidth, y: scroller.scrollHeight - scroller.clientHeight },
    primaryActionReachable: actionBox ? actionBox.bottom <= window.innerHeight + 1 && actionBox.right <= vw + 1 : null,
  };
};

// ---------------------------------------------------------------- colour ---
// Colours as the page computes them, in sRGB from 0 to 1, and WCAG contrast between them. Chromium
// serialises computed colours as rgb(), oklch() or color(srgb ...); the canvas reads anything else.

/** Installs `window.__qaColor` in the page: colour parsing, background resolution and contrast. */
const COLOR_LIB = (): void => {
  type RGBA = [number, number, number, number];
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const encode = (v: number) => {
    const c = Math.min(1, Math.max(0, v));
    return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
  };
  const decode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const num = (t: string | undefined, scale = 1) => (t === undefined || t === 'none' ? 0 : t.endsWith('%') ? (parseFloat(t) / 100) * scale : parseFloat(t));
  const parse = (css: string): RGBA => {
    const text = css.trim();
    if (text === 'transparent' || text === '') return [0, 0, 0, 0];
    let m = /^rgba?\(([^)]*)\)$/.exec(text);
    if (m) {
      const p = (m[1] ?? '').split(/[\s,/]+/).filter(Boolean);
      return [num(p[0], 255) / 255, num(p[1], 255) / 255, num(p[2], 255) / 255, p[3] === undefined ? 1 : num(p[3])];
    }
    m = /^color\(srgb\s+([^)]*)\)$/.exec(text);
    if (m) {
      const [rgb = '', alpha] = (m[1] ?? '').split('/');
      const p = rgb.trim().split(/\s+/);
      return [num(p[0]), num(p[1]), num(p[2]), alpha === undefined ? 1 : num(alpha.trim())];
    }
    m = /^oklch\(([^)]*)\)$/.exec(text);
    if (m) {
      const [lch = '', alpha] = (m[1] ?? '').split('/');
      const p = lch.trim().split(/\s+/);
      const L = num(p[0]);
      const C = num(p[1], 0.4);
      const h = (num(p[2]) * Math.PI) / 180;
      const a = C * Math.cos(h);
      const b = C * Math.sin(h);
      const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
      const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
      const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
      return [
        encode(4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s),
        encode(-1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s),
        encode(-0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s),
        alpha === undefined ? 1 : num(alpha.trim()),
      ];
    }
    if (!ctx) return [0, 0, 0, 0];
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = 'rgba(0, 0, 0, 0)';
    ctx.fillStyle = text;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [(d[0] ?? 0) / 255, (d[1] ?? 0) / 255, (d[2] ?? 0) / 255, (d[3] ?? 0) / 255];
  };
  const over = (top: RGBA, bottom: RGBA): RGBA => {
    const a = top[3] + bottom[3] * (1 - top[3]);
    if (a === 0) return [0, 0, 0, 0];
    const mix = (i: 0 | 1 | 2) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a;
    return [mix(0), mix(1), mix(2), a];
  };
  const luminance = (c: RGBA) => 0.2126 * decode(c[0]) + 0.7152 * decode(c[1]) + 0.0722 * decode(c[2]);
  const ratio = (a: RGBA, b: RGBA) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };
  /** The colour behind an element, painted backgrounds composited up to the first opaque one. */
  const background = (el: Element): { color: RGBA; image: boolean } => {
    const layers: RGBA[] = [];
    let image = false;
    for (let node: Element | null = el; node; node = node.parentElement) {
      const s = getComputedStyle(node);
      if (s.backgroundImage && s.backgroundImage !== 'none') image = true;
      const c = parse(s.backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 0.999) break;
    }
    let color: RGBA = [1, 1, 1, 1];
    for (const layer of layers.reverse()) color = over(layer, color);
    return { color, image };
  };
  const textOf = (el: Element): RGBA => parse(getComputedStyle(el).color);
  window.__qaColor = { parse, over, ratio, background, textOf };
};

/** Contrast of one node's text from the screen's own pixels, with the text itself hidden. */
async function measureContrast(page: Page, target: string): Promise<{ ratio: number; needs: number; sampled: boolean; how: string; text: string }> {
  await page.evaluate(COLOR_LIB);
  const info = await page.evaluate((selector) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const lib = window.__qaColor;
    // A node below a scroll area's fold is read where a person reads it: scrolled to the middle of
    // its area, out of the fading edge. The scroll positions are put back afterwards.
    const scrolled: [Element, number][] = [];
    for (let node = el.parentElement; node; node = node.parentElement) if (node.scrollHeight > node.clientHeight) scrolled.push([node, node.scrollTop]);
    window.__qaScrolled = scrolled;
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const field = el.matches('input, textarea') ? (el as HTMLInputElement) : null;
    const placeholder = field && !field.value;
    const style = getComputedStyle(el);
    const fg = lib.parse(placeholder ? getComputedStyle(el, '::placeholder').color : style.color);
    const rects: DOMRect[] = [];
    if (field) rects.push(field.getBoundingClientRect());
    else {
      const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = texts.nextNode(); node; node = texts.nextNode()) {
        if (!(node.textContent ?? '').trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) if (r.width > 1 && r.height > 1) rects.push(r);
      }
    }
    if (!rects.length) rects.push(el.getBoundingClientRect());
    const x0 = Math.max(0, Math.min(...rects.map((r) => r.left)));
    const y0 = Math.max(0, Math.min(...rects.map((r) => r.top)));
    const x1 = Math.min(innerWidth, Math.max(...rects.map((r) => r.right)));
    const y1 = Math.min(innerHeight, Math.max(...rects.map((r) => r.bottom)));
    if (!document.getElementById('qa-hide')) {
      const css = document.createElement('style');
      css.id = 'qa-hide';
      css.textContent = '[data-qa-hide], [data-qa-hide] *, [data-qa-hide]::placeholder { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }';
      document.head.append(css);
    }
    el.setAttribute('data-qa-hide', '');
    const computed = lib.background(el);
    return {
      fg,
      size: parseFloat(style.fontSize),
      weight: Number(style.fontWeight),
      text: (field ? (field.value || field.placeholder) : (el.textContent ?? '')).trim().slice(0, 40),
      clip: { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) },
      computedRatio: lib.ratio(lib.over(fg, computed.color), computed.color),
      image: computed.image,
    };
  }, target);
  if (!info) return { ratio: 0, needs: 4.5, sampled: false, how: 'the node is gone', text: '' };
  const needs = info.size >= 24 || (info.size >= 18.66 && info.weight >= 700) ? 3 : 4.5;
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  const shot = PNG.sync.read(await page.screenshot({ clip: info.clip, animations: 'disabled', caret: 'hide' }));
  await page.evaluate((selector) => {
    document.querySelector(selector)?.removeAttribute('data-qa-hide');
    for (const [node, top] of window.__qaScrolled ?? []) node.scrollTop = top;
  }, target);
  // Let the scroll areas redraw their fading edge for where they are again.
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  // The background is every colour that covers at least 3% of the text's box; the worst one counts.
  const counts = new Map<string, number>();
  for (let i = 0; i < shot.data.length; i += 4) {
    const key = `${shot.data[i]},${shot.data[i + 1]},${shot.data[i + 2]}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const total = shot.data.length / 4;
  const backgrounds = [...counts].filter(([, n]) => n / total >= 0.03).map(([key]) => key.split(',').map((v) => Number(v) / 255));
  const ratios = await page.evaluate(
    ({ fg, backgrounds }) => backgrounds.map((b) => {
      const lib = window.__qaColor;
      const bg: [number, number, number, number] = [b[0] ?? 0, b[1] ?? 0, b[2] ?? 0, 1];
      return lib.ratio(lib.over(fg, bg), bg);
    }),
    { fg: info.fg, backgrounds },
  );
  const sampled = ratios.length ? Math.min(...ratios) : info.computedRatio;
  return { ratio: sampled, needs, sampled: ratios.length > 0, how: `pixels behind the text, ${ratios.length} background colour(s); computed colours give ${info.computedRatio.toFixed(2)}:1${info.image ? ', over an image or gradient' : ''}`, text: info.text };
}

/**
 * Whether an aria-hidden node axe flagged is one a person could reach: it is decided reachable
 * unless it is inert, is a focus guard that hands focus straight back into the overlay, or sits
 * behind an open modal overlay that covers it (the pointer lands on the backdrop) and traps Tab
 * (the focusReturn gate proves the trap for Settings, About and the palette).
 */
async function hiddenFocusVerdict(page: Page, target: string): Promise<{ ok: boolean; why: string }> {
  return page.evaluate(async (selector) => {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) return { ok: true, why: 'gone' };
    const candidates = [el, ...el.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [tabindex]')].filter((n) => n.tabIndex >= 0);
    if (!candidates.length) return { ok: true, why: 'nothing in it can take focus' };
    const modal = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].find((d) => d.getBoundingClientRect().width > 0);
    const before = document.activeElement as HTMLElement | null;
    const reachable: string[] = [];
    const notes: string[] = [];
    for (const node of candidates) {
      if (node.closest('[inert]')) {
        notes.push('inert');
        continue;
      }
      if (node.hasAttribute('data-base-ui-focus-guard')) {
        node.focus();
        await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
        if (document.activeElement === node) reachable.push(`a focus guard that keeps focus: ${node.outerHTML.slice(0, 80)}`);
        else notes.push('a focus guard that hands focus into the overlay');
        continue;
      }
      const box = node.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) {
        notes.push('not drawn');
        continue;
      }
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      const covered = !hit || !(hit === node || node.contains(hit));
      if (modal && covered && !modal.contains(node)) notes.push('behind an open modal overlay that covers it and traps Tab');
      else reachable.push(`${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ''}${covered ? ' (covered, but no modal overlay traps Tab)' : ' (under the pointer)'}`);
    }
    before?.focus?.();
    return reachable.length ? { ok: false, why: reachable.join(' | ') } : { ok: true, why: [...new Set(notes)].join(', ') };
  }, target);
}

async function stateGates() {
  const axe: Record<string, AxeState> = {};
  let smallest = Infinity;
  let focusableChecked = 0;
  let interactiveChecked = 0;
  const targets = new Set<string>();
  const contrast: NonNullable<Gates['contrast']>['byState'] = {};
  let contrastChecked = 0;
  let lowestContrast = Infinity;
  const hiddenChecked = new Set<string>();
  const sizesSeen = new Set<number>();
  const familiesSeen = new Set<string>();

  for (const theme of ['light', 'dark'] as const) {
    let border: { name: string; value: string } | null = null;
    for (const name of Object.keys(STATES)) {
      await inState(name, { ...VIEW, theme }, async (page) => {
        const result = await new AxeBuilder({ page }).analyze();
        axe[`${name}/${theme}`] = {
          violations: result.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, first: v.nodes[0]?.target?.join(' ') })),
          incomplete: result.incomplete.map((v) => `${v.id} (${v.nodes.length})`),
          passes: result.passes.length,
        };
        for (const v of result.violations) {
          fail('axe', `${name}/${theme}: ${v.id} (${v.impact}) on ${v.nodes.length} node(s), first ${v.nodes[0]?.target?.join(' ')}: ${v.nodes[0]?.failureSummary?.split('\n')[1]?.trim() ?? ''}`);
        }

        // What axe could not decide, decided here: contrast from computed colours or
        // the pixels, and whether an aria-hidden element a person could Tab to really is one.
        for (const item of result.incomplete) {
          if (item.id === 'color-contrast') {
            for (const node of item.nodes) {
              const target = node.target.map(String).join(' ');
              const measured = await measureContrast(page, target);
              contrastChecked += 1;
              (contrast[`${name}/${theme}`] ??= []).push({ node: target, ratio: measured.ratio, needs: measured.needs, sampled: measured.sampled });
              lowestContrast = Math.min(lowestContrast, measured.ratio);
              if (measured.ratio < measured.needs) fail('contrast', `${name}/${theme}: ${target} "${measured.text}" is ${measured.ratio.toFixed(2)}:1, under ${measured.needs}:1 (${measured.how})`);
            }
          } else if (item.id === 'aria-hidden-focus') {
            for (const node of item.nodes) {
              const target = node.target.map(String).join(' ');
              const verdict = await hiddenFocusVerdict(page, target);
              hiddenChecked.add(`${target}: ${verdict.why}`);
              if (!verdict.ok) fail('contrast', `${name}/${theme}: aria-hidden ${target} holds something a person can reach: ${verdict.why}`);
            }
          } else {
            fail('axe', `${name}/${theme}: axe could not decide ${item.id} on ${item.nodes.length} node(s), and no check here decides it`);
          }
        }

        // Put the page in keyboard modality so :focus-visible applies to script focus.
        await page.keyboard.press('Shift');
        await page.evaluate(() => (document.documentElement.dataset.modality = 'keyboard'));
        const c = await page.evaluate(PAGE_CHECKS, { ...bannedTerms, scale: TYPE_SCALE, heavyOk: HEAVY_OK });
        c.sizes.forEach((v) => sizesSeen.add(v));
        c.families.forEach((v) => familiesSeen.add(v));
        if (c.rootFamily !== SANS) fail('type', `${name}/${theme}: the page's font is ${c.rootFamily}, not the token stack ${SANS}`);
        c.offScale.forEach((t) => fail('type', `${name}/${theme}: a size outside the type scale (${TYPE_SCALE.join(', ')} px): ${t}`));
        c.otherFamily.forEach((t) => fail('type', `${name}/${theme}: a second font stack: ${t}`));
        c.heavySmall.forEach((t) => fail('type', `${name}/${theme}: semibold or bold under 14 px: ${t}`));
        smallest = Math.min(smallest, c.smallestTextPx);
        focusableChecked += c.focusableCount;
        interactiveChecked += c.interactiveCount;
        c.smallTargets.forEach((t) => targets.add(t));
        c.smallText.forEach((t) => fail('text', `${name}/${theme}: ${t}`));
        c.wrapped.forEach((t) => fail('wrap', `${name}/${theme}: the label wraps onto two lines: ${t}`));
        // The cue keeps one resting border in every state: its colour and width never change.
        if (c.cueBorder) {
          const ref = border ?? (border = { name, value: c.cueBorder });
          if (c.cueBorder !== ref.value) fail('cue', `${name}/${theme}: the cue's border is ${c.cueBorder}, in ${ref.name} ${ref.value}`);
        }
        c.banned.forEach((t) => fail('language', `${name}/${theme}: banned term in primary text: ${t}`));
        c.patterns.forEach((t) => fail('language', `${name}/${theme}: a template token, unrendered value or path: ${t}`));
        c.clipped.forEach((t) => fail('clipped', `${name}/${theme}: ${t}`));
        c.unnamed.forEach((t) => fail('names', `${name}/${theme}: no accessible name: ${t}`));
        c.labelNotInName.forEach((t) => fail('names', `${name}/${theme}: the accessible name does not contain the visible label: ${t}`));
        c.filledWrong.forEach((t) => fail('buttons', `${name}/${theme}: ${t}`));
        c.webForm.forEach((t) => fail('desktop', `${name}/${theme}: ${t}`));
        c.noFocusStyle.forEach((t) => fail('focus', `${name}/${theme}: no focus-visible change: ${t}`));
        c.notFocusable.forEach((t) => fail('focus', `${name}/${theme}: cannot take focus: ${t}`));
      });
    }
  }

  report.gates.axe = {
    statesChecked: Object.keys(axe).length,
    violations: Object.values(axe).reduce((n, a) => n + a.violations.length, 0),
    incompleteRules: [...new Set(Object.values(axe).flatMap((a) => a.incomplete.map((i) => i.split(' ')[0] ?? i)))],
    byState: axe,
  };
  report.gates.contrast = { nodesChecked: contrastChecked, lowest: Number.isFinite(lowestContrast) ? Math.round(lowestContrast * 100) / 100 : null, byState: contrast };
  report.gates.ariaHiddenFocus = { nodesChecked: hiddenChecked.size, nodes: [...hiddenChecked] };
  report.gates.type = { sizesSeen: [...sizesSeen].sort((a, b) => a - b), families: [...familiesSeen], weightExceptions: HEAVY_OK };
  report.gates.text = { smallestTextPx: smallest };
  report.gates.focus = { focusableElementsChecked: focusableChecked };
  report.gates.names = { interactiveElementsChecked: interactiveChecked };
  report.gates.language = { bannedTerms: bannedTerms.terms.length + bannedTerms.exact.length };
  report.gates.desktop = { statesChecked: Object.keys(axe).length };
  report.info = { targetsUnder24px: [...targets] };
}

// --------------------------------------------------------------- forced ---
// A system contrast theme (Windows "Contrast themes", forced colours): Chromium replaces the
// page's colours with the system's few and drops box shadows, so a focus ring drawn as a shadow
// vanishes. Every state, on a light and a dark system: every keyboard-focusable element still
// changes appearance on focus, and no page error.

async function forcedGate(): Promise<void> {
  let checked = 0;
  let states = 0;
  for (const theme of (['light', 'dark'] as const)) {
    for (const name of Object.keys(STATES)) {
      await inState(name, { ...VIEW, theme, forcedColors: 'active' }, async (page) => {
        states += 1;
        const active = await page.evaluate(() => matchMedia('(forced-colors: active)').matches);
        if (!active) fail('forced', `${name}/${theme}: forced colours did not take effect, so this gate proves nothing`);
        await page.keyboard.press('Shift');
        await page.evaluate(() => (document.documentElement.dataset.modality = 'keyboard'));
        const c = await page.evaluate(PAGE_CHECKS, bannedTerms);
        checked += c.focusableCount;
        c.noFocusStyle.forEach((t) => fail('forced', `${name}/${theme}: no visible focus change under forced colours: ${t}`));
      });
    }
  }
  report.gates.forced = { stateAndThemeRuns: states, focusableElementsChecked: checked };
}

// --------------------------------------------------------------- tokens ---
// Colour comes only from the token layer (tokens/design-tokens.json, built into
// src/styles/tokens.css): no colour literal in the page's code or its own stylesheet, and no
// Tailwind palette colour that bypasses the semantic names. An alpha mask (mask-image) may use
// #000 and transparent, which are not colours a person sees.

/** The parts of tokens/design-tokens.json that the audit reads. */
interface DesignTokens {
  color?: Record<string, Record<string, unknown> | undefined>;
}

function tokensGate(): void {
  const LITERAL = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb|color)\(/;
  const PALETTE = /\b(?:bg|text|border|ring|fill|stroke|outline|from|to|via|shadow|decoration|divide|accent|caret)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|black|white)(?:-\d{2,3})?\b|\b(?:bg|text|border)-\[#/;
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (/\.(tsx?|css)$/.test(entry.name) && rel !== 'src/styles/tokens.css') files.push(rel);
    }
  };
  walk('src');
  let lines = 0;
  for (const file of files) {
    readFileSync(join(root, file), 'utf8').split('\n').forEach((text, i) => {
      lines += 1;
      const code = text.replace(/\/\/.*$|\/\*.*?\*\//g, '');
      if (/mask-image/.test(code) && !LITERAL.test(code.replace(/#000\b/g, ''))) return;
      if (LITERAL.test(code)) fail('tokens', `${file}:${i + 1}: a colour literal outside the token layer: ${text.trim().slice(0, 100)}`);
      if (PALETTE.test(code)) fail('tokens', `${file}:${i + 1}: a palette colour that bypasses the semantic tokens: ${text.trim().slice(0, 100)}`);
    });
  }
  // The light and dark themes define the same colour names (other groups under `color`, such
  // as `tier`, are shared by both and are not themes).
  const tokens = JSON.parse(readFileSync(join(root, 'tokens', 'design-tokens.json'), 'utf8')) as DesignTokens;
  const themes: string[] = (['light', 'dark'] as const).filter((t) => tokens.color?.[t]);
  const keys = themes.map((t) => Object.keys(tokens.color?.[t] ?? {}).sort().join());
  if (themes.length < 2 || new Set(keys).size !== 1) fail('tokens', `tokens/design-tokens.json: the themes (${themes.join(', ')}) do not define the same colour names`);
  report.gates.tokens = { filesRead: files.length, linesRead: lines, themes };
}

// ------------------------------------------------------------- overflow ---

// What a person must always find in the same place, in every state: the title bar, the work
// area and the status bar, and the status bar's height.
const ANCHORS = ['.titlebar', '.workspace', '.card', '[data-status-bar]'];
/** Held still at every size but 200% zoom, where the take area scrolls instead. */
const FIXED_AT_SIZE = ['.cue-box'];
const geometry = (page: Page, anchors: string[] = ANCHORS): Promise<Geometry> =>
  page.evaluate((anchors) => {
    const out: Record<string, number[] | null> = {};
    for (const selector of anchors) {
      const el = document.querySelector(selector);
      const box = el?.getBoundingClientRect();
      out[selector] = box ? [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)] : null;
    }
    return out;
  }, anchors);

async function overflowGate() {
  const out: NonNullable<Gates['overflow']> = {};
  const stable: Record<string, Geometry> = {};
  const none: BannedTerms = { terms: [], exact: [] };
  for (const [label, options] of SIZES) {
    let reference: { name: string; g: Geometry } | null = null;
    for (const name of Object.keys(STATES)) {
      await inState(name, options, async (page) => {
        const c = await page.evaluate(PAGE_CHECKS, none);
        out[`${label}/${name}`] = { scrollWidth: c.scrollWidth, clientWidth: c.clientWidth, outside: c.outside.length, spill: c.spill.length };
        if (c.scrollWidth > c.clientWidth) fail('overflow', `${label}/${name}: page scrolls sideways (${c.scrollWidth} > ${c.clientWidth})`);
        c.outside.forEach((o) => fail('overflow', `${label}/${name}: ${o}`));
        c.wrapped.forEach((t) => fail('wrap', `${label}/${name}: the label wraps onto two lines: ${t}`));
        if (c.primaryActionReachable === false) fail('overflow', `${label}/${name}: the primary action is outside the window`);
        c.spill.forEach((o) => fail('spill', `${label}/${name}: ${o}`));
        if (c.scrollRange.x > 0 || c.scrollRange.y > 0) fail('spill', `${label}/${name}: the window itself scrolls (${JSON.stringify(c.scrollRange)})`);
        const anchors = label.includes('zoom') ? ANCHORS : [...ANCHORS, ...FIXED_AT_SIZE];
        const g = await geometry(page, anchors);
        stable[`${label}/${name}`] = g;
        const ref = reference ?? (reference = { name, g });
        for (const selector of anchors) {
          if (JSON.stringify(g[selector]) !== JSON.stringify(ref.g[selector])) {
            fail('stable', `${label}/${name}: ${selector} is at ${JSON.stringify(g[selector])}, in ${ref.name} at ${JSON.stringify(ref.g[selector])}`);
          }
        }
      });
    }
  }
  report.gates.overflow = out;
  report.gates.stable = { sizes: SIZES.map(([l]) => l), anchors: ANCHORS, statesPerSize: Object.keys(STATES).length };
}

// -------------------------------------------------------------- restore ---
// The cue is the person's work: it survives a reload, and corrupt storage does not break the app.

async function restoreGate() {
  const { context, page } = await openPage(browser, VIEW);
  await load(page, url);
  await fill(page);
  const read = () => page.evaluate(() => (document.querySelector('#field-body') as HTMLTextAreaElement).value);
  const before = await read();
  await page.reload();
  await page.waitForSelector('.app');
  const after = await read();
  const same = before === after && before.length > 0;
  if (!same) fail('restore', `the cue differs after reload: ${JSON.stringify(before.slice(0, 40))} vs ${JSON.stringify(after.slice(0, 40))}`);

  await page.evaluate((key) => localStorage.setItem(key, '{not json'), CUE_KEY);
  await page.reload();
  const usable = await page.waitForSelector('#field-body', { timeout: 3000 }).then(() => true, () => false);
  if (!usable) fail('restore', 'the app did not render with corrupt stored data');
  await context.close();
  report.gates.restore = { restoredAfterReload: same, survivesCorruptStorage: usable };
}

// ------------------------------------------------------------- journeys ---
// Each journey in qa/journeys.json has a script here: an array of steps, each one thing a person
// does (type a run of text, or press one key combination), and a check of the result. A step may
// wait for what a person would wait to see before the next key (the take recording before Stop);
// waiting is not a step. No pointer is used. The step count may not pass the journey's budget.
// Every journey runs twice: with Ctrl (the stand-in says Windows) and with Command (the stand-in
// says macOS). "Mod" in a key names the family's modifier.

const KEY_FAMILIES: ['windows' | 'macos', 'Control' | 'Meta'][] = [
  ['windows', 'Control'],
  ['macos', 'Meta'],
];
/** One thing a person does in a journey. */
interface Step {
  label: string;
  run: (page: Page, mod: string) => Promise<void>;
}
const type = (text: string): Step => ({ label: `type "${text.slice(0, 24)}"`, run: (page) => page.keyboard.type(text) });
const press = (keys: string, until?: string): Step => ({
  label: `press ${keys}`,
  run: async (page, mod) => {
    await page.keyboard.press(keys.replace('Mod', mod));
    if (until) await page.waitForSelector(until, { timeout: 5000 });
  },
});
const callsTo = (page: Page, name: string) => page.evaluate((n) => (window.__desktopCalls ?? []).filter((c) => c.name === n).map((c) => c.args), name);
const phaseOf = (page: Page) => page.evaluate(() => document.querySelector('.app')?.getAttribute('data-phase') ?? null);

interface JourneyScript {
  fixture: string;
  /** What has happened before the journey starts (a saved take); not counted. */
  before?: (page: Page, mod: string) => Promise<void>;
  /** What must be on screen before the first step. */
  ready?: string;
  steps: Step[];
  check: (page: Page) => Promise<string | null>;
}

const JOURNEY_SCRIPTS: Record<string, JourneyScript> = {
  'first-run': {
    fixture: 'first-run',
    ready: '#use-folder:focus',
    steps: [press('Enter', '#record:not(:disabled)')],
    check: async (page) => ((await phaseOf(page)) === 'ready' && (await callsTo(page, 'useSuggestedFolder')).length === 1 ? null : 'the folder was not confirmed'),
  },
  'take-untimed': {
    fixture: 'default',
    steps: [type('Read the opening slowly.'), press('Mod+r', '.app[data-phase="recording"]'), press('Mod+.')],
    check: async (page) => {
      const saved = await page.waitForSelector('[data-saved]', { timeout: 5000 }).then(() => true, () => false);
      const cue = await page.evaluate(() => (document.querySelector('#field-body') as HTMLTextAreaElement).value);
      return saved && cue === 'Read the opening slowly.' ? null : `saved ${saved}, cue ${JSON.stringify(cue)}`;
    },
  },
  'take-timed': {
    fixture: 'default',
    steps: [press('Mod+t', '#timer-seconds:focus'), type('3'), press('Mod+r', '.app[data-phase="recording"]')],
    check: async (page) => {
      const saved = await page.waitForSelector('[data-saved]', { timeout: 8000 }).then(() => true, () => false);
      const facts = await page.evaluate(() => document.querySelector('.facts-line')?.textContent ?? '');
      return saved && /^3\.0 s/.test(facts) ? null : `the timed take did not end at 3 seconds: saved ${saved}, "${facts}"`;
    },
  },
  'next-take': {
    fixture: 'default',
    before: (page, mod) => savedTake(page, mod),
    steps: [press('Mod+r', '.app[data-phase="recording"]')],
    check: async (page) => ((await callsTo(page, 'startRecording')).length === 2 && (await callsTo(page, 'trashTake')).length === 0 ? null : 'the next take did not start, or the last one was not kept'),
  },
  'review-keep': {
    fixture: 'default',
    before: (page, mod) => savedTake(page, mod),
    steps: [press('Mod+p', '[data-position]'), press('Mod+n', '.app[data-phase="ready"]')],
    check: async (page) => ((await callsTo(page, 'playTake')).length === 1 && (await callsTo(page, 'trashTake')).length === 0 ? null : 'the take was not played and kept'),
  },
  'review-delete': {
    fixture: 'default',
    before: (page, mod) => savedTake(page, mod),
    steps: [press('Mod+p', '#keep:focus'), press('Tab', '#delete:focus'), press('Enter')],
    check: async (page) => {
      const notice = await page.waitForSelector('[data-notice]', { timeout: 3000 }).then(() => true, () => false);
      return notice && (await callsTo(page, 'trashTake')).length === 1 ? null : 'the take was not moved to the Recycle Bin';
    },
  },
  'cancel-count-in': {
    fixture: 'count-in',
    steps: [press('Mod+r', '.app[data-phase="count-in"]'), press('Escape')],
    check: async (page) => {
      await page.waitForTimeout(3500);
      return (await phaseOf(page)) === 'ready' && (await callsTo(page, 'cancelRecording')).length === 1 ? null : `after Escape the window shows "${await phaseOf(page)}"`;
    },
  },
  'change-input': {
    fixture: 'default',
    steps: [press('Mod+,', '.sheet:has([data-radio-value="wasapi:headset"]) [role="radio"]:focus'), press('ArrowDown'), press('Escape')],
    check: async (page) => {
      await page.waitForTimeout(500);
      const set = (await callsTo(page, 'setSettings')).map((args) => JSON.stringify(args[0]));
      const closed = (await page.$('.sheet')) === null;
      const focus = await page.evaluate(() => document.activeElement?.id);
      return set.includes('{"input":"wasapi:usb"}') && closed && focus === 'field-body' ? null : `chose ${JSON.stringify(set)}, sheet closed ${closed}, focus on ${focus}`;
    },
  },
  'pinned-missing': {
    fixture: 'input-INPUT_PINNED_MISSING',
    ready: '#problem-primary:focus',
    steps: [press('Enter', '#record'), press('Mod+r', '.app[data-phase="recording"]')],
    check: async (page) => ((await callsTo(page, 'setSettings')).some((args) => JSON.stringify(args[0]) === '{"input":"default"}') ? null : 'the system default was not chosen'),
  },
  'download-models': {
    fixture: 'models-missing',
    ready: '[data-models="needed"]',
    steps: [press('Tab', '#models-download:focus'), press('Enter', '#models-cancel:focus')],
    check: async (page) => {
      const notice = await page.waitForSelector('[data-notice]', { timeout: 5000 }).then(() => true, () => false);
      const text = await page.evaluate(() => document.querySelector('[data-notice]')?.textContent ?? '');
      const line = await page.$('[data-models]');
      return notice && /ready/.test(text) && !line && (await callsTo(page, 'downloadSpeechModels')).length === 1 ? null : `notice ${notice} "${text}", line still shown ${line !== null}`;
    },
  },
  'models-not-now': {
    fixture: 'models-missing',
    ready: '[data-models="needed"]',
    steps: [press('Tab', '#models-download:focus'), press('Tab', '#models-not-now:focus'), press('Enter', '#field-body:focus'), press('Mod+r', '.app[data-phase="recording"]')],
    check: async (page) => {
      const line = await page.$('[data-models]');
      const saved = (await callsTo(page, 'saveState')).filter((args) => String(args[0]).includes('speech-models-offer')).length;
      return !line && saved === 1 && (await callsTo(page, 'downloadSpeechModels')).length === 0 && (await callsTo(page, 'startRecording')).length === 1 ? null : `line shown ${line !== null}, Not now saved ${saved}`;
    },
  },
  'broken-settings': {
    fixture: 'broken',
    ready: '[data-primary-action]:focus',
    steps: [press('Enter'), press('Enter', '#record:not(:disabled)')],
    check: async (page) => ((await callsTo(page, 'openSettingsFile')).length === 1 && (await phaseOf(page)) === 'ready' ? null : 'the settings were not opened and reloaded'),
  },
};

async function journeyGate() {
  const out: NonNullable<Gates['journeys']> = {};
  for (const journey of journeys) {
    const script = JOURNEY_SCRIPTS[journey.id];
    if (!script) {
      fail('journeys', `${journey.id}: listed in qa/journeys.json but has no script in qa/audit.ts`);
      continue;
    }
    for (const [platform, mod] of KEY_FAMILIES) {
      const { context, page, errors } = await openPage(browser, VIEW);
      let problem: string | null = null;
      try {
        await load(page, url, script.fixture, `platform=${platform}`);
        await script.before?.(page, mod);
        if (script.ready) await page.waitForSelector(script.ready, { timeout: 5000 });
        for (const step of script.steps) await step.run(page, mod);
        problem = await script.check(page);
      } catch (error) {
        problem = String(error).split('\n')[0] ?? 'failed';
      }
      out[`${journey.id}/${platform}`] = { name: journey.name, steps: script.steps.length, stepBudget: journey.stepBudget, passed: !problem };
      if (problem) fail('journeys', `${journey.id} (${platform} keys): ${problem}`);
      if (script.steps.length > journey.stepBudget) fail('journeys', `${journey.id}: ${script.steps.length} steps, budget ${journey.stepBudget}`);
      if (errors.length) fail('page', `journey ${journey.id} (${platform}): ${errors.join(' | ')}`);
      await context.close();
    }
  }
  report.gates.journeys = out;
}

// ------------------------------------------------------------ shortcuts ---
// What each shortcut must visibly do, by the label of its palette row. A row with no shortcut
// must be listed in qa/journeys.json `commandsWithoutShortcut` with the reason it is not a
// repeated action. Each label is one string written as the system writes it ("Ctrl+Shift+D";
// "⇧⌘D"), and each key works on both families.

const inPhase = (page: Page, phases: string[]) => page.waitForFunction((list) => list.includes(document.querySelector('.app')?.getAttribute('data-phase') ?? ''), phases, { timeout: 2500 }).then(() => true, () => false);

const SHORTCUT_EFFECTS: Record<string, (page: Page) => Promise<boolean>> = {
  Record: (page) => inPhase(page, ['starting', 'count-in', 'recording']),
  'Turn the timer on': (page) => page.evaluate(() => document.querySelector('#timer-switch')?.getAttribute('aria-checked') === 'true'),
  'Clear the cue': (page) => page.waitForSelector('[data-notice]', { timeout: 1500 }).then(async () => (await page.evaluate(() => (document.querySelector('#field-body') as HTMLTextAreaElement).value)) === '', () => false),
  'Open folder': async (page) => (await callsTo(page, 'openFolder')).length === 1,
  'Open settings': (page) => page.waitForSelector('.sheet', { timeout: 1500 }).then(() => true, () => false),
  'Use the dark theme': (page) => page.evaluate(() => document.documentElement.dataset.theme === 'dark'),
  'Use the light theme': (page) => page.evaluate(() => document.documentElement.dataset.theme === 'light'),
};
// A command that only applies in another state is set up first. `keepFocus` leaves focus where the
// setup put it instead of in the cue.
const SHORTCUT_SETUP: Record<string, { fixture: string; setup: (page: Page, mod: string) => Promise<void>; effect: (page: Page) => Promise<boolean>; keepFocus?: boolean }> = {
  Stop: { fixture: 'default', setup: (page, mod) => recordTake(page, mod), effect: (page) => inPhase(page, ['finalizing', 'saved']) },
  Next: { fixture: 'default', setup: (page, mod) => savedTake(page, mod), effect: (page) => inPhase(page, ['ready']) },
  Review: { fixture: 'default', setup: (page, mod) => savedTake(page, mod), effect: (page) => inPhase(page, ['reviewing']) },
  'Turn the timer off': { fixture: 'timed', setup: async () => {}, effect: (page) => page.evaluate(() => document.querySelector('#timer-switch')?.getAttribute('aria-checked') === 'false') },
  'Go to the cue': {
    fixture: 'default',
    keepFocus: true,
    setup: async (page) => {
      await page.locator('#timer-switch').focus();
    },
    effect: (page) => page.evaluate(() => document.activeElement?.id === 'field-body'),
  },
};
const LABEL_FORMAT: Record<string, RegExp> = { windows: /^(Ctrl\+)?(Alt\+)?(Shift\+)?[^+\s]+$/, macos: /^⌥?⇧?⌘?[^+\s⌘⇧⌥]+$/ };
const toPlaywright = (label: string, platform: string): string => {
  if (platform === 'macos') {
    const mods = [...label].filter((ch) => '⌥⇧⌘'.includes(ch)).map((ch) => (({ '⌥': 'Alt', '⇧': 'Shift', '⌘': 'Meta' }) as Record<string, string>)[ch]);
    const key = [...label].filter((ch) => !'⌥⇧⌘'.includes(ch)).join('');
    return [...mods, key === '↩' ? 'Enter' : key].join('+');
  }
  return label.replace('Ctrl', 'Control');
};

async function shortcutsGate() {
  const exempt = (JSON.parse(readFileSync(join(root, 'qa', 'journeys.json'), 'utf8')) as JourneysFile).commandsWithoutShortcut.map((c) => c.label.replace('{productName}', config.productName));
  const out: Record<string, ShortcutResult> = {};
  for (const [platform, mod] of KEY_FAMILIES) {
    const rows: { label: string; keys: string[] }[] = [];
    // The palette lists only what can run now, so it is read in each state where some command can:
    // ready (timer off and on), recording, saved and in review.
    const places: [string, (page: Page) => Promise<void>][] = [
      ['default', async () => {}],
      ['timed', async () => {}],
      ['default', (page) => recordTake(page, mod)],
      ['default', (page) => savedTake(page, mod)],
      ['default', (page) => reviewTake(page, mod)],
    ];
    for (const [fixture, reach] of places) {
      const { context, page } = await openPage(browser, VIEW);
      await load(page, url, fixture, `platform=${platform}`);
      await fill(page);
      await reach(page);
      await page.locator('#field-body').focus();
      await page.keyboard.press(`${mod}+k`);
      await page.waitForSelector('.palette');
      const seen = await page.evaluate(() =>
        [...document.querySelectorAll('.palette [role="option"]')].map((row) => ({
          label: row.querySelector('span')?.textContent?.trim() ?? '',
          keys: [...row.querySelectorAll('[data-keys] kbd')].map((k) => (k.textContent ?? '').trim()),
        })),
      );
      for (const row of seen) if (!rows.some((r) => r.label === row.label)) rows.push(row);
      await context.close();
    }
    const result: ShortcutResult = { commands: rows.length, withShortcut: 0, worked: [] };
    for (const row of rows) {
      if (!row.keys.length) {
        if (!exempt.includes(row.label)) fail('shortcuts', `"${row.label}" has no shortcut and is not listed in commandsWithoutShortcut`);
        continue;
      }
      result.withShortcut += 1;
      const keys = row.keys[0] ?? '';
      if (row.keys.length !== 1 || !LABEL_FORMAT[platform]?.test(keys)) fail('shortcuts', `${platform}: "${row.label}" shows ${JSON.stringify(row.keys)}, not one key cap written as the system writes it`);
      const special = SHORTCUT_SETUP[row.label];
      const effect = special?.effect ?? SHORTCUT_EFFECTS[row.label];
      if (!effect) {
        fail('shortcuts', `"${row.label}" has no effect check in qa/audit.ts`);
        continue;
      }
      const run = await openPage(browser, VIEW);
      await load(run.page, url, special?.fixture ?? 'default', `platform=${platform}`);
      await fill(run.page);
      await special?.setup?.(run.page, mod);
      if (!special?.keepFocus) await run.page.locator('#field-body').focus();
      await run.page.keyboard.press(toPlaywright(keys, platform));
      await run.page.waitForTimeout(120);
      if (await effect(run.page)) result.worked.push(row.label);
      else fail('shortcuts', `${platform}: ${row.keys[0]} did not do "${row.label}"`);
      await run.context.close();
    }
    // Tooltips show the shortcut of the control they describe, as the system writes it.
    const tipPage = await openPage(browser, VIEW);
    await load(tipPage.page, url, 'default', `platform=${platform}`);
    await tipPage.page.hover('#open-settings');
    const tip = await tipPage.page.waitForSelector('.tooltip', { timeout: 2000 }).then((el) => el?.textContent(), () => '');
    result.tooltipShowsKeys = platform === 'macos' ? /⌘/.test(tip ?? '') : /Ctrl\+/.test(tip ?? '');
    if (!result.tooltipShowsKeys) fail('shortcuts', `${platform}: the Settings button's tooltip does not show its shortcut (${tip})`);
    await tipPage.context.close();
    out[platform] = result;
  }
  report.gates.shortcuts = out;
}

// -------------------------------------------------------------- overlay ---
// Keys typed straight after the key that opens an overlay land in it: the overlay takes focus in
// the same turn as the key, not a frame later. Closing it gives focus back to the
// cue, where it was.

async function overlayGate() {
  const out: NonNullable<Gates['overlay']> = {};
  for (const [platform, mod] of KEY_FAMILIES) {
    const { context, page } = await openPage(browser, VIEW);
    await load(page, url, 'default', `platform=${platform}`);
    await page.locator('#field-body').focus();
    await page.keyboard.press(`${mod}+k`);
    await page.keyboard.type('abo', { delay: 0 });
    const state = await page.evaluate(() => ({ query: document.querySelector<HTMLInputElement>('.palette input')?.value ?? null, body: (document.querySelector('#field-body') as HTMLTextAreaElement).value }));
    out[platform] = state;
    if (state.query !== 'abo' || state.body.includes('abo')) fail('overlay', `${platform}: keys typed after opening the palette went elsewhere: ${JSON.stringify(state)}`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    const back = await page.evaluate(() => document.activeElement?.id);
    if (back !== 'field-body') fail('overlay', `${platform}: closing the palette left focus on ${back ?? 'the page'}, not the cue`);
    await context.close();
  }
  report.gates.overlay = out;
}

// ------------------------------------------------------------------ ime ---
// While an input method composes (Japanese, Chinese, Korean), its Enter picks a candidate and its
// Escape drops the composition: none of our keys may act on them. Composition goes in through the
// DevTools protocol's IME calls; the IME's own keys arrive as keyCode 229, as Chromium sends them.

async function imeGate() {
  const { context, page } = await openPage(browser, VIEW);
  const cdp = await context.newCDPSession(page);
  const imeKey = (key: string) => cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 }).then(() => cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 }));
  await load(page, url, 'count-in');
  // The palette: Enter while composing a search picks the candidate; it runs no command.
  await page.locator('#field-body').focus();
  await page.keyboard.press('Control+k');
  // Romaji and pinyin input show letters while composing: 'set' already matches Settings, so an
  // Enter that acted here would open it.
  await cdp.send('Input.imeSetComposition', { text: 'set', selectionStart: 3, selectionEnd: 3 });
  await imeKey('Enter');
  await page.waitForTimeout(150);
  const paletteOpen = await page.locator('.palette').isVisible();
  await cdp.send('Input.insertText', { text: '設定' });
  const paletteQuery = await page.evaluate(() => document.querySelector<HTMLInputElement>('.palette input')?.value ?? null);
  if (!paletteOpen || paletteQuery !== '設定') {
    // Stop here: the rest would run under whatever the stray Enter opened and fail for that instead.
    if (!paletteOpen) fail('ime', 'Enter while an input method composed a palette search ran a command and closed the palette');
    else fail('ime', `the composed palette search did not land as committed text: ${JSON.stringify(paletteQuery)}`);
    report.gates.ime = { paletteQuery, paletteOpen, countInKept: false, cue: '' };
    await context.close();
    return;
  }
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  // The cue during a count-in: the IME's Escape drops the composition; the count-in carries on.
  await page.keyboard.press('Control+r');
  await phaseIs(page, 'count-in');
  await page.locator('#field-body').focus();
  await cdp.send('Input.imeSetComposition', { text: 'よみ', selectionStart: 2, selectionEnd: 2 });
  await imeKey('Escape');
  await page.waitForTimeout(100);
  const countInKept = (await page.locator('.app').getAttribute('data-phase')) === 'count-in';
  if (!countInKept) fail('ime', "the input method's Escape in the cue stopped the count-in");
  await cdp.send('Input.insertText', { text: '読み' });
  const cue = await page.locator('#field-body').inputValue();
  if (!cue.includes('読み')) fail('ime', `composed text did not reach the cue: ${JSON.stringify(cue)}`);
  report.gates.ime = { paletteQuery, paletteOpen, countInKept, cue };
  await context.close();
}

// ----------------------------------------------------------------- take ---
// Stop and the count-in's Escape are acknowledged in the same task as the key or click. Every code
// in the contract's table has a sentence and the filled button the table names; "Copy details"
// copies the developer text, which never appears on screen; a repeated failure says so and offers
// a different step.

/** The filled button each fixture's problem must offer (docs/TOOL-CONTRACT.md, last column). */
const FILLED: Record<string, string> = {
  'record-failed-DESTINATION_UNSET': 'Choose folder',
  'record-failed-DESTINATION_MISSING': 'Choose folder',
  'record-failed-DESTINATION_UNWRITABLE': 'Choose folder',
  'record-failed-SESSION_INVALID': 'Open settings',
  'record-failed-TIMER_INVALID': 'Record',
  'record-failed-INPUT_NONE': 'Try again',
  'record-failed-INPUT_PINNED_MISSING': 'Use the system default',
  'record-failed-INPUT_CHANNEL_INVALID': 'Open settings',
  'record-failed-INPUT_OPEN_FAILED': 'Try again',
  'record-failed-INPUT_PERMISSION': 'Open privacy settings',
  'record-failed-CAPTURE_INTERRUPTED': 'Show in folder',
  'record-failed-CAPTURE_OVERFLOW': 'Show in folder',
  'record-failed-WRITE_FAILED': 'Show in folder',
  'record-failed-WRITE_FAILED-NONE': 'Open folder',
  'record-failed-INTERNAL': 'Dismiss',
  'record-failed-USAGE': 'Dismiss',
  'record-failed-TOOL_CRASHED': 'Try again',
  'record-failed-TOOL_STALLED': 'Try again',
  'record-failed-TOOL_PROTOCOL': 'Dismiss',
  'record-failed-TOOL_NOT_FOUND': 'Dismiss',
  'record-failed-TOOL_INCOMPATIBLE': 'Dismiss',
  'record-failed-SOMETHING_NEW': 'Dismiss',
  'folder-DESTINATION_UNSET': 'Choose folder',
  'folder-DESTINATION_MISSING': 'Choose folder',
  'folder-DESTINATION_UNWRITABLE': 'Choose folder',
  'input-INPUT_NONE': 'Try again',
  'input-INPUT_PINNED_MISSING': 'Use the system default',
  'input-INPUT_CHANNEL_INVALID': 'Open settings',
  'input-INPUT_OPEN_FAILED': 'Try again',
  'input-INPUT_PERMISSION': 'Open privacy settings',
  'session-invalid': 'Open settings',
  damaged: 'Copy details',
  'damaged-TOOL_INCOMPATIBLE': 'Copy details',
  'tool-check-failed': 'Copy details',
  broken: 'Open settings file',
  'first-run-refused': 'Choose another folder',
  'review-play-failed': 'Keep',
  'review-take-missing': 'Dismiss',
  'review-trash-failed': 'Keep',
  'review-trash-missing': 'Dismiss',
  'folder-gone': 'Choose folder',
  'settings-unwritable': 'Try again',
  recovery: 'Record',
};

async function takeGate() {
  const out: JobGate = {};
  // Stop while recording: the window leaves the recording state in the same task as the click.
  {
    const { context, page } = await openPage(browser, VIEW);
    await load(page, url, 'default');
    await recordTake(page);
    const after = await page.evaluate(async () => {
      document.querySelector<HTMLElement>('#stop')?.click();
      for (let i = 0; i < 3; i++) await new Promise<void>((r) => queueMicrotask(() => r()));
      return document.querySelector('.app')?.getAttribute('data-phase');
    });
    out.cancelAcknowledged = after;
    if (after !== 'finalizing') fail('take', `Stop was not acknowledged at once: the window shows "${after}"`);
    await context.close();
  }
  // Escape during the count-in: back to ready at once, with no file.
  {
    const { context, page } = await openPage(browser, VIEW);
    await load(page, url, 'count-in');
    await page.keyboard.press('Control+r');
    await phaseIs(page, 'count-in');
    const after = await page.evaluate(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      for (let i = 0; i < 3; i++) await new Promise<void>((r) => queueMicrotask(() => r()));
      return document.querySelector('.app')?.getAttribute('data-phase');
    });
    out.countInEscape = after;
    if (after !== 'ready') fail('take', `Escape in the count-in was not acknowledged at once: the window shows "${after}"`);
    await page.waitForTimeout(3500);
    if ((await callsTo(page, 'startRecording')).length !== 1 || (await phaseOf(page)) !== 'ready') fail('take', 'after Escape in the count-in a take went on');
    await context.close();
  }
  // Every problem's sentence and filled button.
  for (const [name, expected] of Object.entries(FILLED)) {
    const state = STATES[name];
    if (!state) {
      fail('take', `${name}: no state reaches this fixture`);
      continue;
    }
    const { context, page } = await openPage(browser, VIEW);
    await load(page, url, state.fixture);
    await state.run(page);
    await page.waitForTimeout(150);
    const seen = await page.evaluate(() => {
      const scope = document.querySelector('.sheet') ?? document;
      const problem = scope.querySelector('[data-problem] p, .sheet-alert > span, .setting-error > span, [data-notice] p, #timer-error');
      const filled = [...scope.querySelectorAll('.btn-primary, [data-primary-action]')].filter((b) => (b as HTMLElement).offsetParent !== null).map((b) => (b.textContent ?? '').trim());
      return { text: problem?.textContent?.trim() ?? '', filled: [...new Set(filled)], page: document.body.innerText };
    });
    if (!/[a-z].*\.$/.test(seen.text)) fail('take', `${name}: no sentence says what happened ("${seen.text}")`);
    if (!seen.filled.includes(expected)) fail('take', `${name}: the filled buttons read ${JSON.stringify(seen.filled)}, expected "${expected}"`);
    // Copy details, wherever it is offered, copies the developer text without showing it and says so on itself.
    const copyButton = page.getByRole('button', { name: 'Copy details' }).first();
    if (expected === 'Copy details' || (await copyButton.count()) > 0) {
      await copyButton.click();
      const copied = await page.evaluate(() => window.__copied.at(-1) ?? '');
      if (!copied) fail('take', `${name}: "Copy details" copied nothing`);
      if (copied && seen.page.includes(copied.split('\n')[0] ?? copied)) fail('take', `${name}: the developer text is on screen`);
      const confirmed = await page.getByRole('button', { name: 'Copied' }).count();
      if (!confirmed) fail('take', `${name}: "Copy details" did not say it copied`);
    }
    out[name] = { text: seen.text, filled: seen.filled };
    await context.close();
  }
  // A second failure of the same kind says so and offers a different step.
  {
    const { context, page } = await openPage(browser, VIEW);
    await load(page, url, 'record-failed-INPUT_OPEN_FAILED');
    await failed(page);
    await page.locator('#problem-primary').click();
    await page.waitForFunction(() => /again/.test(document.querySelector('[data-problem] p')?.textContent ?? ''), null, { timeout: 3000 }).catch(() => {});
    const second = await page.evaluate(() => ({ text: document.querySelector('[data-problem] p')?.textContent ?? '', filled: [...document.querySelectorAll('[data-primary-action]')].map((b) => (b.textContent ?? '').trim()) }));
    out.secondFailure = second;
    if (!/again/.test(second.text) || second.filled[0] === 'Try again') fail('take', `a repeated failure reads the same and offers the same step: ${JSON.stringify(second)}`);
    await context.close();
  }
  // The contract's codes all have a fixture here (the table and the shell's own codes).
  const contract = readFileSync(join(root, 'docs', 'TOOL-CONTRACT.md'), 'utf8');
  const codes = new Set([...contract.matchAll(/^\| `([A-Z_]+)` \|/gm)].map((m) => m[1] ?? ''));
  // The speech-model download's codes are shown in the offer and in Settings, each by its own state.
  const reached = Object.keys(FILLED).join(' ') + ' PLAYBACK_FAILED TAKE_MISSING TRASH_FAILED CONFIG_BROKEN CONFIG_UNWRITABLE RECOVERY_FAILED ' + MODEL_FAILURES.map((code) => `models-failed-${code}`).join(' ');
  for (const code of codes) if (!reached.includes(code)) fail('take', `${code} is in docs/TOOL-CONTRACT.md but no fixture reaches it`);
  report.gates.job = out;
}

// ------------------------------------------------------------ recording ---
// A timed take as a person sees it, sampled every frame of a live run on the stand-in bridge, once
// with reduced motion off and once with it on: the clock never runs backwards and keeps one width,
// the level bar shows the value it announces in the same frame and nothing animates on it, Stop is
// there for as long as the take records, and the take ends saved. The opening line shows only
// after 150 ms, and for at least 300 ms once shown. The stand-in's timing stands in for the
// tool's (docs/TOOL-CONTRACT.md's stages), so keep its stages honest.

interface TakeSample {
  t: number;
  phase: string | null;
  clock: string | null;
  clockWidth: number | null;
  meterValue: number | null;
  meterScale: number | null;
  stop: boolean;
  wait: string | null;
  animations: number;
}

/** Samples the action area every frame from now until the take is saved or `ms` pass. */
const sampleTake = (page: Page, ms: number): Promise<TakeSample[]> =>
  page.evaluate(
    (limit) =>
      new Promise<TakeSample[]>((resolve) => {
        const out: TakeSample[] = [];
        const begun = performance.now();
        const read = () => {
          const area = document.querySelector('#actions');
          const phase = document.querySelector('.app')?.getAttribute('data-phase') ?? null;
          const clock = area?.querySelector<HTMLElement>('[data-clock]');
          const meter = area?.querySelector<HTMLElement>('[data-meter]');
          const fill = meter?.querySelector<HTMLElement>('.meter-fill');
          out.push({
            t: Math.round(performance.now() - begun),
            phase,
            clock: clock?.textContent ?? null,
            clockWidth: clock ? Math.round(clock.getBoundingClientRect().width * 10) / 10 : null,
            meterValue: meter ? Number(meter.getAttribute('aria-valuenow')) : null,
            meterScale: fill ? Number(/scaleX\(([\d.]+)\)/.exec(fill.style.transform)?.[1] ?? Number.NaN) : null,
            stop: Boolean(area?.querySelector('#stop:not(:disabled)')),
            wait: area?.querySelector('.wait')?.textContent ?? null,
            animations: area ? document.getAnimations().filter((a) => a.playState === 'running' && a.effect instanceof KeyframeEffect && a.effect.target instanceof Node && area.contains(a.effect.target)).length : 0,
          });
          if (phase === 'saved' || performance.now() - begun > limit) resolve(out);
          else requestAnimationFrame(read);
        };
        read();
      }),
    ms,
  );

const toSeconds = (clock: string) => {
  const [m = '0', s = '0'] = clock.split(':');
  return Number(m) * 60 + Number(s);
};

async function recordingGate() {
  const out: Record<string, unknown> = {};
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    const label = reducedMotion === 'reduce' ? 'reduced motion' : 'motion';
    const { context, page } = await openPage(browser, { ...VIEW, reducedMotion });
    await load(page, url, 'timed');
    const sampled = sampleTake(page, 8000);
    await page.keyboard.press('Control+r');
    const samples = await sampled;
    const recording = samples.filter((s) => s.phase === 'recording');
    const last = samples.at(-1);
    if (last?.phase !== 'saved') fail('recording', `${label}: the take ended as "${last?.phase}", not saved, after ${last?.t} ms`);
    if (recording.length < 30) fail('recording', `${label}: the recording was seen in only ${recording.length} frames`);
    for (let i = 1; i < recording.length; i++) {
      const a = recording[i - 1]!;
      const b = recording[i]!;
      // A timed take counts down: what is left never grows.
      if (a.clock && b.clock && toSeconds(b.clock) > toSeconds(a.clock)) fail('recording', `${label}: the clock went back from ${a.clock} to ${b.clock} at ${b.t} ms`);
    }
    const widths = new Set(recording.map((s) => s.clockWidth));
    if (widths.size > 1) fail('recording', `${label}: the clock's box changed width: ${[...widths].join(', ')}`);
    for (const s of recording) {
      if (s.meterValue !== null && s.meterScale !== null && Math.abs(s.meterValue / 100 - s.meterScale) > 0.006) fail('recording', `${label}: at ${s.t} ms the bar drew ${s.meterScale} for the value ${s.meterValue}`);
    }
    if (new Set(recording.map((s) => s.meterValue)).size < 5) fail('recording', `${label}: the level did not move`);
    if (recording.some((s) => !s.stop)) fail('recording', `${label}: Stop was missing while the take recorded`);
    const moving = Math.max(0, ...recording.map((s) => s.animations));
    if (moving > 0) fail('recording', `${label}: ${moving} animations ran in the take's area while recording`);
    if (samples.some((s) => s.wait)) fail('recording', `${label}: a wait line showed though the microphone opened in under 150 ms`);
    out[label] = { frames: samples.length, recordingFrames: recording.length, endedAs: last?.phase, clockWidths: [...widths] };
    await context.close();
  }
  // A slow opening: the line shows after 150 ms, and once shown stays at least 300 ms.
  {
    const { context, page } = await openPage(browser, VIEW);
    await load(page, url, 'opening-slow');
    const sampled = sampleTake(page, 4000);
    await page.keyboard.press('Control+r');
    const samples = await sampled;
    const shown = samples.filter((s) => s.wait);
    const first = shown[0];
    const lastShown = shown.at(-1);
    const startedAt = samples.find((s) => s.phase === 'starting')?.t ?? 0;
    if (!first) fail('recording', 'a 900 ms opening showed no line');
    else {
      if (first.t - startedAt < 140) fail('recording', `the opening line showed ${first.t - startedAt} ms after Record, before 150 ms`);
      if ((lastShown?.t ?? 0) - first.t < 280) fail('recording', `the opening line showed for only ${(lastShown?.t ?? 0) - first.t} ms`);
    }
    out['opening-slow'] = { lineFrom: first ? first.t - startedAt : null, lineFor: first && lastShown ? lastShown.t - first.t : null };
    await context.close();
  }
  report.gates.progress = out;
}

// --------------------------------------------------------------- states ---
// Every keyboard-focusable control in the main states, both themes: hover, pressed (hover with
// active) and keyboard focus, forced through the DevTools protocol (CSS.forcePseudoState), each
// look different from rest; none of them lowers the contrast of the control's text against what
// is behind it; and keyboard focus draws a ring at least 2 px wide. After a mouse click no ring
// shows, also where the screen moves focus by itself. Text fields have no pressed look (a press
// there puts the caret) and draw their ring on a mouse click as Windows text boxes do.

const STATE_NAMES = ['ready', 'ready-with-cue', 'timer-on', 'palette', 'about', 'settings', 'saved', 'reviewing', 'recording', 'first-run', 'record-failed-INPUT_OPEN_FAILED', 'dense', 'settings-dense'];

interface Look {
  sig: string;
  contrast: number | null;
  ring: number;
}

async function statesGate(): Promise<void> {
  const byState: Record<string, number> = {};
  let checked = 0;
  let narrowest = Infinity;
  for (const theme of ['light', 'dark'] as const) {
    for (const name of STATE_NAMES) {
      await inState(name, { ...VIEW, theme }, async (page) => {
        // Keyboard modality: transitions do not run (so a forced state is read at its end) and the
        // pointer-only rule that hides a ring after a click is off.
        await page.evaluate(() => (document.documentElement.dataset.modality = 'keyboard'));
        await page.evaluate(COLOR_LIB);
        const ids = await page.evaluate(() => {
          const visible = (el: Element) => {
            if (el.closest('[inert]')) return false;
            const s = getComputedStyle(el);
            const box = el.getBoundingClientRect();
            return s.visibility !== 'hidden' && s.display !== 'none' && box.width > 0 && box.height > 0;
          };
          const out: { id: string; describe: string; text: boolean; pressable: boolean; hoverable: boolean; ringExempt: boolean }[] = [];
          let n = 0;
          // With an overlay open, only what is in the topmost one can be reached.
          const scope = document.querySelector('.dialog') ?? document.querySelector('.palette') ?? document.querySelector('.sheet') ?? document.body;
          for (const el of scope.querySelectorAll<HTMLElement>('button, a[href], input:not([type="hidden"]), textarea, [tabindex], [role="radio"], [role="switch"]')) {
            if (!visible(el) || el.tabIndex < 0 || (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('data-base-ui-focus-guard') || el.getAttribute('aria-hidden') === 'true') continue;
            const id = String(n++);
            el.dataset.qaSid = id;
            const text = el.matches('input, textarea');
            const role = el.getAttribute('role');
            // A cut file name (role note) takes focus only so its whole name can be read: it is not a
            // control, has no hover or pressed look, and shows its name in a tooltip. The
            // palette's query holds focus for the palette's whole life; its focus shows as the field's
            // tint and the caret, and a ring under forced colours.
            const note = role === 'note';
            out.push({ id, describe: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30)}"`, text, pressable: !text && !note, hoverable: !note, ringExempt: Boolean(el.closest('.palette')) && text });
          }
          return out;
        });
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('DOM.enable');
        await cdp.send('CSS.enable');
        const { root: doc } = await cdp.send('DOM.getDocument', { depth: 0 });
        const look = (id: string): Promise<Look> =>
          page.evaluate((sid) => {
            const el = document.querySelector<HTMLElement>(`[data-qa-sid="${sid}"]`);
            if (!el) return { sig: 'gone', contrast: null, ring: 0 };
            const lib = window.__qaColor;
            const paint = (node: Element, pseudo?: string) => {
              const s = getComputedStyle(node, pseudo);
              const outline = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 && lib.parse(s.outlineColor)[3] > 0 ? `${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor}` : 'no outline';
              return [s.color, s.backgroundColor, s.borderTopColor, s.borderBottomColor, outline, s.boxShadow, s.transform, s.scale, s.opacity, s.textDecorationLine].join('|');
            };
            const parts = [paint(el), paint(el, '::before'), paint(el, '::after')];
            for (const child of [...el.querySelectorAll('*')].slice(0, 12)) parts.push(paint(child));
            // A ring may be drawn on the control or on the box that holds it (the cue's box).
            let ring = 0;
            for (let node: Element | null = el, depth = 0; node && depth < 3; node = node.parentElement, depth++) {
              const s = getComputedStyle(node);
              parts.push(paint(node));
              if (s.outlineStyle !== 'none' && lib.parse(s.outlineColor)[3] > 0) ring = Math.max(ring, parseFloat(s.outlineWidth) || 0);
              for (const m of s.boxShadow.matchAll(/(-?[\d.]+)px\s+(-?[\d.]+)px\s+(-?[\d.]+)px\s+(-?[\d.]+)px/g)) {
                if (Number(m[1]) === 0 && Number(m[2]) === 0) ring = Math.max(ring, Number(m[4]));
              }
            }
            const hasText = (el.textContent ?? '').trim().length > 0 || el.matches('input, textarea');
            const fgEl = el.matches('input, textarea') || el.firstElementChild === null ? el : (el.querySelector(':scope > span:not([aria-hidden="true"]):not(.kbd)') ?? el);
            const bg = lib.background(el).color;
            // An empty field shows its placeholder, so that is the text whose contrast counts.
            const empty = el.matches('input, textarea') && !(el as HTMLInputElement).value;
            const fg = empty ? lib.parse(getComputedStyle(el, '::placeholder').color) : lib.textOf(fgEl);
            const contrast = hasText ? lib.ratio(lib.over(fg, bg), bg) : null;
            return { sig: parts.join('\n'), contrast, ring };
          }, id);
        const force = async (id: string, classes: string[]) => {
          const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: doc.nodeId, selector: `[data-qa-sid="${id}"]` });
          await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: classes });
        };
        // Each state is real where it can be without acting: the pointer is moved over the control
        // and focus put on it, as well as forced, so rules that reach it through :has() apply too.
        const keyboard = () => page.evaluate(() => (document.documentElement.dataset.modality = 'keyboard'));
        const hoverOn = async (id: string) => {
          const box = await page.evaluate((sid) => {
            const r = document.querySelector(`[data-qa-sid="${sid}"]`)?.getBoundingClientRect();
            return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
          }, id);
          if (box) await page.mouse.move(box.x, box.y);
          await keyboard();
        };
        const focusOn = (id: string | null) =>
          page.evaluate((sid) => {
            if (sid === null) (document.activeElement as HTMLElement | null)?.blur?.();
            else document.querySelector<HTMLElement>(`[data-qa-sid="${sid}"]`)?.focus({ preventScroll: true });
          }, id);
        for (const control of ids) {
          await force(control.id, []);
          await park(page);
          await keyboard();
          await focusOn(null);
          const rest = await look(control.id);
          const states: [string, string[], boolean][] = [
            ['hover', ['hover'], control.hoverable],
            ['pressed', ['hover', 'active'], control.pressable],
            ['keyboard focus', ['focus', 'focus-visible'], true],
          ];
          for (const [label, classes, applies] of states) {
            if (!applies) continue;
            if (label === 'keyboard focus') {
              await park(page);
              await keyboard();
              await focusOn(control.id);
            } else await hoverOn(control.id);
            await force(control.id, classes);
            const now = await look(control.id);
            await force(control.id, []);
            await focusOn(null);
            const where = `${name}/${theme}: ${control.describe}`;
            if (now.sig === rest.sig) fail('states', `${where} looks the same on ${label} as at rest`);
            if (rest.contrast !== null && now.contrast !== null && now.contrast < rest.contrast - 0.005) fail('states', `${where}: ${label} lowers its contrast from ${rest.contrast.toFixed(2)}:1 to ${now.contrast.toFixed(2)}:1`);
            if (label === 'keyboard focus' && !control.ringExempt) {
              narrowest = Math.min(narrowest, now.ring);
              if (now.ring < 2) fail('states', `${where}: the focus ring is ${now.ring} px, under 2 px`);
            }
          }
          checked += 1;
          byState[`${name}/${theme}`] = (byState[`${name}/${theme}`] ?? 0) + 1;
        }
        await cdp.detach();
      });
    }
  }

  // A mouse click draws no ring: on the control clicked, or where the screen then moves focus.
  const clicks: NonNullable<Gates['states']>['clicks'] = {};
  const ringNow = (page: Page) =>
    page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return { focused: 'the page', focusVisible: false, ring: false, text: false };
      const s = getComputedStyle(el);
      const transparent = /rgba\(\d+, \d+, \d+, 0\)|transparent|\/ 0\)/.test(s.outlineColor);
      const ring = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 && !transparent;
      return { focused: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30)}"`, focusVisible: el.matches(':focus-visible'), ring, text: el.matches('input, textarea') };
    });
  for (const theme of ['light', 'dark'] as const) {
    const { context, page } = await openPage(browser, { ...VIEW, theme });
    const record = async (label: string) => {
      await page.waitForTimeout(80);
      const r = await ringNow(page);
      clicks[`${theme}/${label}`] = { focused: r.focused, focusVisible: r.focusVisible, ring: r.ring };
      if (r.ring && !r.text) fail('states', `${theme}: after ${label} by mouse, ${r.focused} shows a focus ring`);
    };
    await load(page, url);
    await page.click('#timer-switch');
    await record('clicking the timer switch');
    await page.click('#timer-switch');
    await page.click('#open-settings');
    await page.waitForSelector('.sheet');
    await page.waitForTimeout(500);
    await record('clicking Settings (the sheet moves focus)');
    await page.locator('.sheet [role="radio"]').nth(1).click();
    await record('clicking a microphone');
    await page.locator('.sheet').getByRole('button', { name: /^About/ }).click();
    await page.waitForSelector('.dialog');
    await page.waitForTimeout(350);
    await record('clicking About (the dialog moves focus)');
    await page.locator('.dialog').getByRole('button', { name: 'Close' }).click();
    await page.waitForTimeout(350);
    await record('closing About (focus goes back)');
    await context.close();
    const second = await openPage(browser, { ...VIEW, theme });
    await load(second.page, url);
    await second.page.click('#record');
    await phaseIs(second.page, 'recording');
    await second.page.waitForTimeout(300);
    await second.page.click('#stop');
    await phaseIs(second.page, 'saved');
    await second.page.waitForTimeout(200);
    const r1 = await ringNow(second.page);
    clicks[`${theme}/stopping a take (the saved screen moves focus)`] = { focused: r1.focused, focusVisible: r1.focusVisible, ring: r1.ring };
    if (r1.ring && !r1.text) fail('states', `${theme}: after Stop by mouse, ${r1.focused} shows a focus ring`);
    await second.page.click('#review');
    await phaseIs(second.page, 'reviewing');
    await second.page.waitForTimeout(200);
    const r2 = await ringNow(second.page);
    clicks[`${theme}/clicking Review (Keep takes focus)`] = { focused: r2.focused, focusVisible: r2.focusVisible, ring: r2.ring };
    if (r2.ring && !r2.text) fail('states', `${theme}: after Review by mouse, ${r2.focused} shows a focus ring`);
    await second.context.close();
  }
  report.gates.states = { controlsChecked: checked, byState, narrowestRingPx: Number.isFinite(narrowest) ? narrowest : null, clicks };
}

// ---------------------------------------------------------- focusReturn ---
// Settings, About and the palette take focus, keep it while open (Tab and Shift+Tab cycle inside)
// and give it back to what opened them when Escape closes them.

async function focusReturnGate(): Promise<void> {
  const out: Record<string, string> = {};
  const active = (page: Page) => page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return el ? `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''} "${(el.textContent ?? el.getAttribute('aria-label') ?? '').trim().slice(0, 30)}"` : 'nothing';
  });
  const trapped = async (page: Page, overlay: string, label: string) => {
    const stops = await page.evaluate((sel) => document.querySelector(sel)?.querySelectorAll('button, input, textarea, [tabindex="0"], [role="radio"][tabindex="0"]').length ?? 0, overlay);
    for (const key of ['Tab', 'Shift+Tab']) {
      for (let i = 0; i < stops + 3; i++) {
        await page.keyboard.press(key);
        // Base UI's focus guards (hidden, aria-hidden) hand focus back inside on the next frame.
        await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
        const inside = await page.evaluate((sel) => Boolean(document.querySelector(sel)?.contains(document.activeElement)), overlay);
        if (!inside) {
          fail('focusReturn', `${label} (trap): ${key} pressed ${i + 1} time(s) took focus out of the overlay, to ${await active(page)}`);
          return false;
        }
      }
    }
    return true;
  };
  const closed = (page: Page, sel: string) => page.waitForSelector(sel, { state: 'detached', timeout: 2000 }).then(() => true, () => false);
  const { context, page } = await openPage(browser, VIEW);
  await load(page, url);
  // Settings from its button.
  await page.locator('#open-settings').focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('.sheet [data-radio-value]');
  await trapped(page, '.sheet', 'Settings');
  // About from Settings: back to the About button, then Settings back to its button.
  await page.locator('.sheet').getByRole('button', { name: /^About/ }).focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('.dialog');
  await trapped(page, '.dialog', 'About');
  await page.keyboard.press('Escape');
  await closed(page, '.dialog');
  out['About, opened from Settings'] = await active(page);
  const backToAbout = await page.evaluate(() => Boolean(document.querySelector('.sheet')?.contains(document.activeElement)) && /^About/.test(document.activeElement?.textContent?.trim() ?? ''));
  if (!backToAbout) fail('focusReturn', `Escape in About left focus on ${out['About, opened from Settings']}, not on Settings' About button`);
  if (!(await page.$('.sheet'))) fail('focusReturn', 'Escape in About closed Settings as well');
  await page.keyboard.press('Escape');
  await closed(page, '.sheet');
  out['Settings, opened from its button'] = await active(page);
  if ((await page.evaluate(() => document.activeElement?.id)) !== 'open-settings') fail('focusReturn', `Escape in Settings left focus on ${out['Settings, opened from its button']}, not on the Settings button`);
  // Settings from the cue (Ctrl+,): back to the cue.
  await page.locator('#field-body').focus();
  await page.keyboard.press('Control+,');
  await page.waitForSelector('.sheet [data-radio-value]');
  await page.keyboard.press('Escape');
  await closed(page, '.sheet');
  out['Settings, opened with Ctrl+, from the cue'] = await active(page);
  if ((await page.evaluate(() => document.activeElement?.id)) !== 'field-body') fail('focusReturn', `Escape in Settings opened from the cue left focus on ${out['Settings, opened with Ctrl+, from the cue']}`);
  // About from the palette: the palette is gone, so focus goes back to the cue the palette came from.
  await openPalette(page);
  await page.keyboard.type('about');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.dialog');
  await page.keyboard.press('Escape');
  await closed(page, '.dialog');
  out['About, opened from the palette'] = await active(page);
  if ((await page.evaluate(() => document.activeElement?.id)) !== 'field-body') fail('focusReturn', `Escape in About opened from the palette left focus on ${out['About, opened from the palette']}, not the cue`);
  // The palette keeps Tab inside too, and gives focus back to the cue.
  await openPalette(page);
  await trapped(page, '.palette', 'the palette');
  await page.keyboard.press('Escape');
  await closed(page, '.palette');
  out['the palette'] = await active(page);
  if ((await page.evaluate(() => document.activeElement?.id)) !== 'field-body') fail('focusReturn', `Escape in the palette left focus on ${out['the palette']}, not the cue`);
  await context.close();
  report.gates.focusReturn = out;
}

// ------------------------------------------------------------ filenames ---
// The saved screen names the file and the folder in words; a 200-character take name, and the
// next take's name in Settings, are cut at their end and the whole name shows on hover and on
// keyboard focus.

async function filenamesGate(): Promise<void> {
  const out: Record<string, unknown> = {};
  {
    const { context, page } = await openPage(browser, VIEW);
    await load(page, url);
    await savedTake(page);
    const line = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('[data-saved]');
      const name = el?.querySelector<HTMLElement>('.filename');
      return { text: el?.innerText.replace(/\s+/g, ' ').trim() ?? '', cut: name ? name.scrollWidth > name.clientWidth + 1 : null };
    });
    out.saved = line;
    // The default fixture's folder is "Takes", and its first take Takes-<stamp>-1.wav (src/bridge.fake.ts).
    if (!/Takes-\d+-1\.wav/.test(line.text) || !/\bto Takes\b/.test(line.text)) fail('filenames', `the saved line does not name the file and the folder: "${line.text}"`);
    if (line.cut) fail('filenames', 'a short take name is cut on the saved line');
    await context.close();
  }
  const cases: [string, string, (page: Page) => Promise<void>, string][] = [
    ['saved, 200-character take name', 'dense', (page) => savedTake(page), '[data-saved] .filename'],
    ['recording, 200-character take name', 'dense', (page) => recordTake(page), '#actions .filename'],
    ['Settings, the next take named from a 200-character take name', 'dense', openSettings, '#next-take .filename'],
  ];
  for (const [label, fixture, reach, selector] of cases) {
    const { context, page } = await openPage(browser, VIEW);
    await load(page, url, fixture);
    await reach(page);
    await page.waitForTimeout(200);
    const el = await page.$(selector);
    if (!el) {
      fail('filenames', `${label}: no name at ${selector}`);
      await context.close();
      continue;
    }
    const facts = await el.evaluate((node) => {
      const s = getComputedStyle(node);
      return { full: node.textContent ?? '', cut: node.scrollWidth > node.clientWidth + 1, ellipsis: s.textOverflow === 'ellipsis', direction: s.direction, label: node.getAttribute('aria-label'), focusable: (node as HTMLElement).tabIndex >= 0 };
    });
    const result: Record<string, unknown> = { length: facts.full.length, cut: facts.cut };
    if (facts.full.length < 150) fail('filenames', `${label}: the fixture's name is ${facts.full.length} characters, not a long name`);
    if (!facts.cut) fail('filenames', `${label}: a ${facts.full.length}-character name is not cut`);
    if (!facts.ellipsis || facts.direction !== 'ltr') fail('filenames', `${label}: the name is not cut at its end with an ellipsis (${facts.direction}, text-overflow ${facts.ellipsis ? 'ellipsis' : 'none'})`);
    // Hover: a tooltip with the whole name.
    await el.hover();
    const hovered = await page.waitForFunction((full) => [...document.querySelectorAll('.tooltip')].some((t) => (t.textContent ?? '').includes(full)), facts.full, { timeout: 2000 }).then(() => true, () => false);
    result.hover = hovered;
    if (!hovered) fail('filenames', `${label}: hovering the cut name does not show the whole name`);
    await park(page);
    await page.waitForTimeout(500);
    // Keyboard focus: Tab reaches it, and its name (or a tooltip) holds the whole name.
    let reached = false;
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    for (let i = 0; i < 30 && !reached; i++) {
      await page.keyboard.press('Tab');
      reached = await el.evaluate((node) => document.activeElement === node || node.contains(document.activeElement));
    }
    const named = reached && (facts.label === facts.full || (await page.evaluate((full) => [...document.querySelectorAll('.tooltip')].some((t) => (t.textContent ?? '').includes(full)), facts.full)));
    result.keyboard = reached ? (named ? 'reached, whole name in its accessible name or a tooltip' : 'reached, whole name not given') : 'not reached by Tab';
    if (!named) fail('filenames', `${label}: keyboard focus does not give the whole name (${String(result.keyboard)})`);
    out[label] = result;
    await context.close();
  }
  report.gates.filenames = out;
}

// ----------------------------------------------------------------- held ---
// Every bridge call held for 2 s, as a stalled tool or shell would: typing in the cue, opening the
// palette and opening Settings each show in the first frame after the key.

async function heldGate(): Promise<void> {
  const out: NonNullable<Gates['held']> = {};
  const { context, page } = await openPage(browser, VIEW);
  await load(page, url, 'default', 'hold=2000');
  const respond = async (label: string, key: string, kind: 'cue' | 'palette' | 'settings') => {
    await page.evaluate((what) => {
      window.__samples = [];
      const onKey = (event: KeyboardEvent) => {
        if (['Control', 'Shift', 'Meta', 'Alt'].includes(event.key)) return;
        window.removeEventListener('keydown', onKey, true);
        // The event's own time where it is earlier than now (the protocol's input can stamp it later).
        const sent = Math.min(event.timeStamp, performance.now());
        const before = (document.querySelector('#field-body') as HTMLTextAreaElement).value.length;
        requestAnimationFrame(() => {
          const at = performance.now();
          const shown = what === 'cue' ? (document.querySelector('#field-body') as HTMLTextAreaElement).value.length > before : what === 'palette' ? document.querySelector('.palette') !== null : document.querySelector('.sheet') !== null;
          window.__samples = [{ ms: at - sent, shown, held: window.__heldCalls?.() ?? 0 }];
        });
      };
      window.addEventListener('keydown', onKey, true);
    }, kind);
    await page.keyboard.press(key);
    await page.waitForFunction(() => (window.__samples ?? []).length > 0, null, { timeout: 2000 });
    const [sample] = (await page.evaluate(() => window.__samples)) as { ms: number; shown: boolean; held: number }[];
    if (!sample) return;
    out[label] = { ms: Math.round(sample.ms * 10) / 10, inFirstFrame: sample.shown, heldCalls: sample.held };
    if (sample.held < 1) fail('held', `${label}: no bridge call was held at the time, so this proves nothing`);
    if (!sample.shown) fail('held', `${label}: nothing showed in the first frame after the key while the bridge was held`);
    else if (sample.ms > 50) fail('held', `${label}: the first frame came ${sample.ms.toFixed(1)} ms after the key while the bridge was held`);
  };
  await page.locator('#field-body').focus();
  // Each step makes its own calls (the draft saves; Settings reads the microphones), and those are held.
  await page.keyboard.type('Held ');
  await respond('typing in the cue', 'a', 'cue');
  await respond('Ctrl+K opens the palette', 'Control+k', 'palette');
  await page.keyboard.press('Escape');
  await respond('Ctrl+, opens Settings', 'Control+,', 'settings');
  await context.close();
  report.gates.held = out;
}

// ------------------------------------------------------------- tooltips ---
// The first tooltip waits; one hovered straight after opens at once; after a rest the next waits
// again (Tooltip.Provider in App.tsx: delay 500 ms, timeout 400 ms).

async function tooltipGate(): Promise<void> {
  const { context, page } = await openPage(browser, VIEW);
  await load(page, url);
  await park(page);
  // Times until the tooltip of this control (by its text, so the last one closing is not counted) shows.
  const timeTo = async (selector: string, text: string) => {
    await page.evaluate((want) => {
      window.__samples = [performance.now()];
      const seen = () => {
        const tip = [...document.querySelectorAll('.tooltip')].find((t) => (t.textContent ?? '').startsWith(want) && !t.hasAttribute('data-ending-style'));
        if (tip && (window.__samples ?? []).length === 1) window.__samples?.push(performance.now());
        else requestAnimationFrame(seen);
      };
      requestAnimationFrame(seen);
    }, text);
    await page.hover(selector);
    await page.waitForFunction(() => (window.__samples ?? []).length === 2, null, { timeout: 3000 });
    const [a = 0, b = 0] = (await page.evaluate(() => window.__samples)) as number[];
    return Math.round(b - a);
  };
  // The first tooltip: Settings. Then straight to the folder button beside it.
  const firstMs = await timeTo('#open-settings', 'Settings');
  const nextMs = await timeTo('#open-folder', 'Open Takes');
  await park(page);
  await page.waitForTimeout(1200);
  const afterRestMs = await timeTo('#open-settings', 'Settings');
  report.gates.tooltipDelay = { firstMs, nextMs, afterRestMs };
  if (firstMs < 400) fail('tooltips', `the first tooltip opened after ${firstMs} ms; it waits about 500 ms`);
  if (nextMs > 120) fail('tooltips', `a tooltip hovered straight after another took ${nextMs} ms; it opens at once`);
  if (afterRestMs < 400) fail('tooltips', `after a rest the next tooltip opened after ${afterRestMs} ms; it waits again`);
  await context.close();
}

// ------------------------------------------------------------- reversal ---
// Closing Settings while it is still opening carries on from where it is: no jump back to the
// start or forward to the end. Read every frame from the sheet's computed opacity and transform
// across a pointer open and an outside click 120 ms later. The palette opens by keyboard with no
// animation at all, so it has nothing to reverse.

async function reversalGate(): Promise<void> {
  const out: Record<string, unknown> = {};
  const { context, page } = await openPage(browser, VIEW);
  await load(page, url);
  await page.evaluate(() => {
    window.__samples = [];
    const tick = () => {
      const el = document.querySelector('.sheet');
      if (el) {
        const s = getComputedStyle(el);
        const m = new DOMMatrixReadOnly(s.transform === 'none' ? undefined : s.transform);
        window.__samples?.push({ t: performance.now(), opacity: Number(s.opacity), x: m.m41, ending: el.hasAttribute('data-ending-style'), animations: el.getAnimations().length });
      }
      if ((window.__samples ?? []).length < 200) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.click('#open-settings');
  await page.waitForTimeout(120);
  await page.mouse.click(12, VIEW.height / 2);
  await page.waitForSelector('.sheet', { state: 'detached', timeout: 3000 }).catch(() => {});
  const samples = (await page.evaluate(() => window.__samples)) as { t: number; opacity: number; x: number; ending: boolean }[];
  const turn = samples.findIndex((s) => s.ending);
  out.frames = samples.length;
  out.turnAt = turn;
  if (turn < 2) {
    fail('reversal', `closing Settings during its opening was not seen (${samples.length} frames, the close at frame ${turn})`);
  } else {
    const before = samples[turn - 1]!;
    const after = samples[turn]!;
    const opening = samples.slice(0, turn);
    const step = (key: 'opacity' | 'x') => Math.max(...opening.slice(1).map((s, i) => Math.abs(s[key] - opening[i]![key])), key === 'x' ? 1 : 0.02);
    const start = opening[0]!;
    out.before = before;
    out.after = after;
    out.opening = { opacityStep: step('opacity'), xStep: step('x'), start };
    for (const key of ['opacity', 'x'] as const) {
      if (Math.abs(after[key] - before[key]) > step(key) * 1.5 + (key === 'x' ? 1 : 0.02)) fail('reversal', `closing Settings mid-opening jumped ${key} from ${before[key].toFixed(2)} to ${after[key].toFixed(2)} in one frame (opening moved at most ${step(key).toFixed(2)} a frame)`);
    }
    if (before.opacity > start.opacity + 0.2 && Math.abs(after.opacity - start.opacity) < 0.02) fail('reversal', 'closing Settings mid-opening jumped back to where the opening started');
  }
  await context.close();
  report.gates.reversal = out;
}

// ----------------------------------------------------------- firstPaint ---
// Nothing animates as the window first paints, from navigation start until the page has settled,
// except an entrance designed for it (none today) and the two wait indicators' delayed show.

/** Animations allowed while the window first paints, by name, with the decision that allows them. */
const FIRST_PAINT_OK: string[] = [];

async function firstPaintGate(): Promise<void> {
  const out: Record<string, string[]> = {};
  for (const fixture of ['default', 'timed', 'first-run', 'dense', 'recovery', 'loading', 'input-INPUT_PINNED_MISSING']) {
    const { context, page } = await openPage(browser, VIEW);
    await page.addInitScript(RECORDER);
    await load(page, url, fixture);
    await page.waitForTimeout(1200);
    const records = (await drain(page)).filter((r) => r.duration > 0 && r.iterations !== 'infinite' && !ENDLESS_OK.includes(r.name) && !/skeleton|spinner|wait/.test(r.target) && !FIRST_PAINT_OK.includes(r.name));
    out[fixture] = records.map((r) => `${r.name} ${r.duration}ms on ${r.target}`);
    records.forEach((r) => fail('firstPaint', `${fixture}: ${r.name} ran for ${r.duration} ms on ${r.target} as the window first painted`));
    await context.close();
  }
  report.gates.firstPaint = out;
}

// ---------------------------------------------------------------- flash ---
// From navigation to the first painted content and a moment after, every frame the compositor
// draws (a DevTools screencast) is the theme's own: no white frame in the dark theme and no black
// frame in the light one.

async function flashGate(): Promise<void> {
  const out: NonNullable<Gates['flash']> = {};
  for (const theme of ['dark', 'light'] as const) {
    const { context, page } = await openPage(browser, { ...VIEW, theme });
    const cdp = await context.newCDPSession(page);
    const frames: { data: string; at: number }[] = [];
    cdp.on('Page.screencastFrame', (frame) => {
      frames.push({ data: frame.data, at: Date.now() });
      void cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
    });
    await cdp.send('Page.enable');
    await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1, maxWidth: VIEW.width, maxHeight: VIEW.height });
    await page.waitForTimeout(400);
    const navigated = Date.now();
    await load(page, url);
    await page.waitForTimeout(600);
    await cdp.send('Page.stopScreencast');
    await cdp.detach();
    const after = frames.filter((f) => f.at >= navigated);
    let flashes = 0;
    let first = '';
    after.forEach((frame, i) => {
      const png = PNG.sync.read(Buffer.from(frame.data, 'base64'));
      let white = 0;
      let black = 0;
      let n = 0;
      let sum = 0;
      for (let p = 0; p < png.data.length; p += 16) {
        const r = png.data[p] ?? 0;
        const g = png.data[p + 1] ?? 0;
        const b = png.data[p + 2] ?? 0;
        if (r >= 240 && g >= 240 && b >= 240) white++;
        if (r <= 40 && g <= 40 && b <= 40) black++;
        sum += (r + g + b) / 3;
        n++;
      }
      if (i === 0) first = `mean ${Math.round(sum / n)}`;
      const flash = theme === 'dark' ? white / n >= 0.98 : black / n >= 0.98;
      if (flash) {
        flashes++;
        fail('flash', `${theme}: frame ${i + 1} after navigation is a full ${theme === 'dark' ? 'white' : 'black'} frame`);
      }
    });
    if (!after.length) fail('flash', `${theme}: the screencast caught no frame after navigation, so this proves nothing`);
    out[theme] = { frames: after.length, flashes, firstFrame: first };
    await context.close();
  }
  report.gates.flash = out;
}

// ----------------------------------------------------------------- live ---
// The system's reduced motion, contrast theme and higher-contrast setting, changed while the page
// runs (Emulation.setEmulatedMedia), take effect within one second, and changing them back too.

async function liveGate(): Promise<void> {
  const out: Record<string, number | null> = {};
  const { context, page } = await openPage(browser, VIEW);
  await load(page, url);
  const cdp = await context.newCDPSession(page);
  const probe = () =>
    page.evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      return { press: root.getPropertyValue('--press-scale').trim(), fg3: root.getPropertyValue('--fg-3').trim(), record: getComputedStyle(document.querySelector('#record') as Element).backgroundColor };
    });
  const rest = await probe();
  const cases: [string, { name: string; value: string }, (p: typeof rest) => boolean][] = [
    ['reduced motion', { name: 'prefers-reduced-motion', value: 'reduce' }, (p) => p.press === '1'],
    ['contrast theme (forced colours)', { name: 'forced-colors', value: 'active' }, (p) => p.record !== rest.record],
    ['more contrast', { name: 'prefers-contrast', value: 'more' }, (p) => p.fg3 !== rest.fg3],
  ];
  for (const [label, feature, changed] of cases) {
    for (const [phase, features, want] of [['on', [feature], true], ['off', [], false]] as const) {
      const begun = Date.now();
      await cdp.send('Emulation.setEmulatedMedia', { features: [...features] });
      let took: number | null = null;
      while (Date.now() - begun < 1000) {
        if (changed(await probe()) === want) {
          took = Date.now() - begun;
          break;
        }
        await page.waitForTimeout(16);
      }
      out[`${label} ${phase}`] = took;
      if (took === null) fail('live', `${label} turned ${phase} while the page ran did not take effect within a second`);
    }
  }
  await cdp.detach();
  await context.close();
  report.gates.live = out;
}

// -------------------------------------------------------------- loading ---
// The loading state holds the ready state's layout: as the settings arrive, the title bar, the
// work area, the cue, the action area, Record and the footer keep their boxes, and no layout shift is
// recorded (PerformanceObserver 'layout-shift').

async function loadingGate(): Promise<void> {
  const boxes = ['.titlebar', '.workspace', '.card', '.cue-box', '#actions', '#record', '[data-status-bar]'];
  const { context, page } = await openPage(browser, VIEW);
  await load(page, url, 'loading');
  await page.waitForSelector('.wait');
  await page.evaluate(() => {
    window.__samples = [];
    // A shift counts when something a person sees moves: a source that paints itself (text of its
    // own, a background, a border or a shadow). A bare layout box whose contents were replaced
    // (the wait line giving way to the timer row) moves nothing visible, and anything inside it that
    // stayed and moved is reported as a source of its own.
    const paints = (node: Node | null | undefined): boolean => {
      if (!(node instanceof Element)) return Boolean(node);
      const s = getComputedStyle(node);
      const own = [...node.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? '').trim());
      return own || s.backgroundColor !== 'rgba(0, 0, 0, 0)' || s.backgroundImage !== 'none' || parseFloat(s.borderTopWidth) > 0 || s.boxShadow !== 'none' || node.matches('svg, img, button, input, textarea');
    };
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as (PerformanceEntry & { value: number; sources?: { node?: Node | null }[] })[]) {
        const sources = entry.sources ?? [];
        window.__samples?.push({ value: entry.value, seen: sources.some((s) => paints(s.node)), nodes: sources.map((s) => (s.node instanceof Element ? `${s.node.tagName.toLowerCase()}.${s.node.className}` : String(s.node?.nodeName))) });
      }
    }).observe({ type: 'layout-shift' });
  });
  const loading = await geometry(page, boxes);
  await page.waitForSelector('#record:not(:disabled)', { timeout: 6000 });
  await settle(page);
  const ready = await geometry(page, boxes);
  const entries = (await page.evaluate(() => window.__samples)) as { value: number; seen: boolean; nodes: string[] }[];
  const shifts = entries.filter((s) => s.seen);
  for (const selector of boxes) {
    if (JSON.stringify(loading[selector]) !== JSON.stringify(ready[selector])) fail('loading', `${selector} is at ${JSON.stringify(loading[selector])} while loading and at ${JSON.stringify(ready[selector])} when ready`);
  }
  shifts.forEach((s) => fail('loading', `a layout shift of ${s.value.toFixed(4)} as the settings arrived, moving ${s.nodes.join(', ')}`));
  report.gates.loading = { shifts: shifts.length, boxes: { loading, ready, unpaintedBoxesMoved: entries.filter((s) => !s.seen) } };
  await context.close();
}

// ------------------------------------------------------------------ run ---

// AUDIT_ONLY=timing,states runs only the gates named (qa/planted-breaks.ts uses it to run the one
// gate a break targets); its audit.json then says which ran, and it never counts as a full pass.
const GATES: [string, () => Promise<void> | void][] = [
  ['css', cssGate], // also runs the timing gate, from the same read of the stylesheets
  ['motion', motionGate],
  ['axe', stateGates], // axe, contrast, focus, names, text, type, language, buttons, desktop, wrap, cue
  ['forced', forcedGate],
  ['tokens', tokensGate],
  ['overflow', overflowGate],
  ['restore', restoreGate],
  ['journeys', journeyGate],
  ['shortcuts', shortcutsGate],
  ['overlay', overlayGate],
  ['ime', imeGate],
  ['take', takeGate],
  ['recording', recordingGate],
  ['states', statesGate],
  ['focusReturn', focusReturnGate],
  ['filenames', filenamesGate],
  ['held', heldGate],
  ['tooltips', tooltipGate],
  ['reversal', reversalGate],
  ['firstPaint', firstPaintGate],
  ['flash', flashGate],
  ['live', liveGate],
  ['loading', loadingGate],
];
const only = (process.env['AUDIT_ONLY'] ?? '').split(',').map((g) => g.trim()).filter(Boolean);
for (const name of only) if (!GATES.some(([g]) => g === name)) fail('audit', `AUDIT_ONLY names ${name}, which is not a gate (${GATES.map(([g]) => g).join(', ')})`);
try {
  for (const [name, run] of GATES) {
    if (only.length && !only.includes(name)) continue;
    await run();
  }
} catch (error) {
  fail('audit', `the audit itself failed: ${(error instanceof Error ? (error.stack ?? error.message) : String(error)).split('\n').slice(0, 3).join(' ')}`);
} finally {
  await browser.close();
  await close();
}

report.failures = failures;
report.passed = failures.length === 0 && !only.length;
if (only.length) report.generatedFor = `dist/page/ (only ${only.join(', ')})`;
await writeFile(join(root, 'qa', 'audit.json'), JSON.stringify(report, null, 2));

const g = report.gates;
console.log(`css        ${g.css?.declarationsRead ?? 0} declarations, longest ${g.css?.longestMs ?? '?'} ms, self-test ${g.css?.selfTest ?? 'not run'}`);
console.log(`axe        ${g.axe ? `${g.axe.violations} violations in ${g.axe.statesChecked} state and theme runs` : 'not run'}`);
console.log(`focus      ${g.focus?.focusableElementsChecked ?? 0} focus checks; names ${g.names?.interactiveElementsChecked ?? 0}; smallest text ${g.text?.smallestTextPx ?? '?'} px`);
console.log(`forced     ${g.forced ? `${g.forced.focusableElementsChecked} focus checks in ${g.forced.stateAndThemeRuns} state and theme runs under forced colours` : 'not run'}`);
console.log(`tokens     ${g.tokens ? `${g.tokens.linesRead} lines in ${g.tokens.filesRead} files, themes ${g.tokens.themes.join(', ')}` : 'not run'}`);
console.log(`overflow   ${g.overflow ? Object.keys(g.overflow).length : 0} layout cases at ${SIZES.length} sizes, spill and stable checked in each`);
console.log(`restore    ${g.restore ? `reload ${g.restore.restoredAfterReload}, corrupt storage ${g.restore.survivesCorruptStorage}` : 'not run'}`);
console.log(`journeys   ${g.journeys ? Object.entries(g.journeys).map(([id, j]) => `${id} ${j.steps}/${j.stepBudget} steps`).join(', ') : 'not run'}`);
console.log(`shortcuts  ${g.shortcuts ? Object.entries(g.shortcuts).map(([p, r]) => `${p}: ${r.withShortcut} of ${r.commands} commands, ${r.worked.length} worked`).join('; ') : 'not run'}`);
console.log(`overlay    ${g.overlay ? Object.entries(g.overlay).map(([p, r]) => `${p}: typed into the palette "${r.query}"`).join('; ') : 'not run'}`);
console.log(`ime        ${g.ime ? `palette open after the IME's Enter: ${g.ime.paletteOpen}; count-in kept after its Escape: ${g.ime.countInKept}; committed \"${g.ime.paletteQuery}\"` : 'not run'}`);
console.log(`recording  ${g.progress ? Object.entries(g.progress).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('; ') : 'not run'}`);
console.log(`take       ${g.job ? `Stop acknowledged as "${g.job.cancelAcknowledged}", Escape in the count-in as "${String(g.job['countInEscape'])}", ${Object.keys(g.job).length - 3} problem fixtures, repeated failure "${g.job.secondFailure?.text ?? ''}"` : 'not run'}`);
console.log(`timing     ${g.timing ? `${g.timing.timingDeclarationsRead} timing declarations, ${g.timing.entrancesRead} entrances, ${g.timing.tokens.length} easing tokens, self-test ${g.timing.selfTest}` : 'not run'}`);
console.log(`states     ${g.states ? `${g.states.controlsChecked} controls forced to hover, pressed and focus; narrowest ring ${g.states.narrowestRingPx} px; ${Object.keys(g.states.clicks).length} mouse clicks with no ring` : 'not run'}`);
console.log(`contrast   ${g.contrast ? `${g.contrast.nodesChecked} nodes axe left undecided, measured; lowest ${g.contrast.lowest}:1; aria-hidden focus ${g.ariaHiddenFocus?.nodesChecked ?? 0} nodes decided` : 'not run'}`);
console.log(`type       ${g.type ? `sizes ${g.type.sizesSeen.join(', ')} px; ${g.type.families.length} font stack(s)` : 'not run'}`);
console.log(`focusRet   ${g.focusReturn ? Object.entries(g.focusReturn).map(([k, v]) => `${k} -> ${v}`).join('; ') : 'not run'}`);
console.log(`filenames  ${g.filenames ? Object.keys(g.filenames).join('; ') : 'not run'}`);
console.log(`held       ${g.held ? Object.entries(g.held).map(([k, v]) => `${k} ${v.ms} ms (first frame ${v.inFirstFrame}, ${v.heldCalls} held)`).join('; ') : 'not run'}`);
console.log(`tooltips   ${g.tooltipDelay ? `first ${g.tooltipDelay.firstMs} ms, next ${g.tooltipDelay.nextMs} ms, after a rest ${g.tooltipDelay.afterRestMs} ms` : 'not run'}`);
console.log(`reversal   ${g.reversal ? `${String(g.reversal['frames'])} frames, close at frame ${String(g.reversal['turnAt'])}` : 'not run'}`);
console.log(`firstPaint ${g.firstPaint ? `${Object.keys(g.firstPaint).length} fixtures, ${Object.values(g.firstPaint).flat().length} animations` : 'not run'}`);
console.log(`flash      ${g.flash ? Object.entries(g.flash).map(([k, v]) => `${k}: ${v.frames} frames, ${v.flashes} flashes`).join('; ') : 'not run'}`);
console.log(`live       ${g.live ? Object.entries(g.live).map(([k, v]) => `${k} ${v} ms`).join('; ') : 'not run'}`);
console.log(`loading    ${g.loading ? `${g.loading.shifts} layout shifts as the settings arrived` : 'not run'}`);
if (failures.length) {
  console.error(`\naudit FAILED: ${failures.length} failure(s)`);
  console.error(failures.join('\n'));
  process.exit(1);
}
console.log('\naudit passed');
