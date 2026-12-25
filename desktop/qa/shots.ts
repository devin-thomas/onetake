// Captures every state at the app's default and minimum window, two device
// scales, the dark theme (and light in a full run) and every system's key family, headless. These pictures are
// what an independent reviewer gets: screenshots only, never the code, the audit or
// the builder's notes. Each state opens on a fixture of the stand-in bridge
// (src/bridge.fake.ts), so every designed state can be photographed directly.
// Usage: node qa/shots.ts [outDir] [--quick]
//   --quick  the default size only, one scale, the dark theme (for critique rounds)
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Page } from 'playwright-core';
import { fill, launch, load, modFor, openPage, park, readConfig, root, serve, settle } from './lib.ts';
import type { PageOptions } from './lib.ts';

const W = readConfig().window;

const args = process.argv.slice(2);
const quick = args.includes('--quick');
const outDir = resolve(root, args.find((a) => !a.startsWith('--')) ?? 'qa/shots');
// --page: only the default size at --scale (default 2), both themes, the states named by --states,
// on Windows. The download page's pictures come from here: the same fixtures and still frames.
// --fixture=<name> replaces the default fixture of those states (transcript: live words), and
// --still-seconds=<s> is where a take stops (1.2 s unless given).
const option = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const page = args.includes('--page');
const pageScale = Number(option('scale') ?? 2);
const pageStates = option('states')?.split(',') ?? [];
const pageFixture = option('fixture');
const stillSeconds = option('still-seconds');

const SIZES: [number, number][] = quick ? [[W.width, W.height]] : [[W.width, W.height], [W.minWidth, W.minHeight]];
// The page is the same on every system except the title bar inset and the key labels.
const PLATFORMS = quick ? ['windows', 'macos'] : ['windows', 'macos', 'linux'];
const SCALES = quick ? [1] : [1, 1.25];
// Dark is the default theme: a critique round sees it alone, a full run adds light.
const THEMES = quick ? (['dark'] as const) : (['dark', 'light'] as const);

/** The steps that reach a state, given the page and the key family's modifier. */
type Steps = (page: Page, mod: 'Meta' | 'Control') => Promise<unknown>;

// Every step is given the key family's modifier ("Control" or "Meta"): a page told it runs on
// macOS answers Command, not Control (pressing Control there timed out every keyboard state).
const phase = (page: Page, name: string, timeout = 5000) => page.waitForSelector(`.app[data-phase="${name}"]`, { timeout });
const record = async (page: Page, mod: string) => {
  await page.keyboard.press(`${mod}+r`);
  await phase(page, 'recording');
};
const saved = async (page: Page, mod: string) => {
  await record(page, mod);
  await page.waitForTimeout(400);
  await page.keyboard.press(`${mod}+.`);
  await phase(page, 'saved');
};
const review = async (page: Page, mod: string) => {
  await saved(page, mod);
  await page.keyboard.press(`${mod}+p`);
  await phase(page, 'reviewing');
};
const settings = async (page: Page, mod: string) => {
  await page.keyboard.press(`${mod}+,`);
  await page.waitForSelector('.sheet [data-radio-value="wasapi:headset"]');
};
const problem = (page: Page) => page.waitForSelector('[data-problem]');

/** Name, the steps that reach the state, and the stand-in fixture. Every designed state of the one window. */
const STATES: [string, Steps, string?][] = [
  ['01-ready', async () => {}],
  ['02-ready-with-cue', async (page) => fill(page)],
  ['03-timer-on', async () => {}, 'timed'],
  ['04-count-in', async (page, mod) => {
    await page.keyboard.press(`${mod}+r`);
    await phase(page, 'count-in');
  }, 'count-in'],
  ['05-opening', async (page, mod) => {
    await page.keyboard.press(`${mod}+r`);
    await page.waitForSelector('.wait');
  }, 'opening-slow'],
  ['06-recording', async (page, mod) => {
    await fill(page);
    await record(page, mod);
    await page.waitForTimeout(600);
  }],
  ['07-recording-timed', async (page, mod) => {
    await record(page, mod);
    await page.waitForTimeout(600);
  }, 'timed'],
  ['08-recording-clipped', async (page, mod) => {
    await record(page, mod);
    await page.waitForTimeout(1000);
  }, 'clipped'],
  ['09-recording-stereo', async (page, mod) => {
    await record(page, mod);
    await page.waitForTimeout(600);
  }, 'stereo'],
  ['10-saved', async (page, mod) => {
    await fill(page);
    await saved(page, mod);
  }],
  ['11-saved-padded', async (page, mod) => saved(page, mod), 'timed'],
  ['12-reviewing', async (page, mod) => {
    await review(page, mod);
    await page.waitForSelector('[data-position]');
  }],
  ['13-trashed', async (page, mod) => {
    await review(page, mod);
    await page.click('#delete');
    await page.waitForSelector('[data-notice]');
  }],
  ['14-incomplete', async (page, mod) => {
    await page.keyboard.press(`${mod}+r`);
    await problem(page);
  }, 'record-failed-CAPTURE_INTERRUPTED'],
  ['15-pinned-missing', async (page) => problem(page), 'input-INPUT_PINNED_MISSING'],
  ['16-first-run', async (page) => page.waitForSelector('#use-folder'), 'first-run'],
  ['17-broken-settings', async (page) => problem(page), 'broken'],
  ['18-recovery', async (page) => page.waitForSelector('[data-notice]'), 'recovery'],
  ['19-settings', async (page, mod) => settings(page, mod)],
  ['20-settings-refused', async (page, mod) => {
    await settings(page, mod);
    await page.fill('#setting-count-in', '99');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.setting-error');
  }],
  ['21-command-palette', async (page, mod) => {
    await fill(page);
    await page.keyboard.press(`${mod}+k`);
    await page.waitForSelector('.palette');
  }],
  ['22-cue-cleared', async (page, mod) => {
    await fill(page);
    await page.keyboard.press(`${mod}+Shift+D`);
    await page.waitForSelector('[data-notice]');
  }],
  ['23-about', async (page, mod) => {
    await page.keyboard.press(`${mod}+k`);
    await page.keyboard.type('about');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dialog');
  }],
  ['24-window-inactive', async (page) => {
    await fill(page);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  }],
  // Worst case: a 200-character take name, a very long microphone name, a 20,000-character cue.
  ['25-dense', async () => {}, 'dense'],
  ['26-dense-recording', async (page, mod) => {
    await record(page, mod);
    await page.waitForTimeout(600);
  }, 'dense'],
  ['27-dense-saved', async (page, mod) => saved(page, mod), 'dense'],
  ['28-loading', async (page) => page.waitForSelector('.wait'), 'loading'],
];

const RECORD_CODES = ['DESTINATION_UNSET', 'DESTINATION_MISSING', 'DESTINATION_UNWRITABLE', 'SESSION_INVALID', 'TIMER_INVALID', 'INPUT_NONE', 'INPUT_PINNED_MISSING', 'INPUT_CHANNEL_INVALID', 'INPUT_OPEN_FAILED', 'INPUT_PERMISSION', 'CAPTURE_INTERRUPTED', 'CAPTURE_OVERFLOW', 'WRITE_FAILED', 'WRITE_FAILED-NONE', 'INTERNAL', 'USAGE', 'TOOL_CRASHED', 'TOOL_STALLED', 'TOOL_PROTOCOL', 'TOOL_NOT_FOUND', 'TOOL_INCOMPATIBLE', 'SOMETHING_NEW'];
const SETTINGS_FIXTURES = ['folder-DESTINATION_UNSET', 'folder-DESTINATION_MISSING', 'folder-DESTINATION_UNWRITABLE', 'input-INPUT_NONE', 'input-INPUT_CHANNEL_INVALID', 'input-INPUT_OPEN_FAILED', 'input-INPUT_PERMISSION', 'session-invalid', 'damaged', 'damaged-TOOL_INCOMPATIBLE', 'tool-check-failed'];

/** Every problem the contract names, photographed once at the default size in the dark theme. */
const PROBLEMS: [string, Steps, string][] = [
  ...RECORD_CODES.map((code): [string, Steps, string] => [
    `record-failed-${code}`,
    async (page, mod) => {
      await page.keyboard.press(`${mod}+r`);
      // A refused timer is shown at the timer, not as a problem screen.
      await (code === 'TIMER_INVALID' ? page.waitForSelector('#timer-error') : problem(page));
    },
    `record-failed-${code}`,
  ]),
  ...SETTINGS_FIXTURES.map((f): [string, Steps, string] => [f, async (page) => problem(page), f]),
  ['first-run-refused', async (page) => {
    await page.waitForSelector('#use-folder');
    await page.keyboard.press('Enter');
    await problem(page);
  }, 'first-run-refused'],
  ['review-play-failed', async (page, mod) => {
    await saved(page, mod);
    await page.keyboard.press(`${mod}+p`);
    await problem(page);
  }, 'play-failed'],
  ['review-take-missing', async (page, mod) => {
    await saved(page, mod);
    await page.keyboard.press(`${mod}+p`);
    await problem(page);
  }, 'play-missing'],
  ['review-trash-failed', async (page, mod) => {
    await review(page, mod);
    await page.click('#delete');
    await problem(page);
  }, 'trash-failed'],
  ['folder-gone', async (page) => {
    await page.click('#open-folder');
    await problem(page);
  }, 'folder-gone'],
  ['settings-unwritable', async (page, mod) => {
    await settings(page, mod);
    await page.fill('#setting-count-in', '2');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.sheet-alert');
  }, 'unwritable'],
  ['settings-inputs-failed', async (page, mod) => {
    await page.keyboard.press(`${mod}+,`);
    await page.waitForSelector('.sheet .setting-error');
  }, 'inputs-failed'],
];

const { url, close } = await serve();
const { browser, channel } = await launch();
console.log(`serving ${url}, browser channel ${channel}, writing ${outDir}`);
let count = 0;
const problems: string[] = [];

async function capture(dir: string, name: string, steps: Steps, options: PageOptions, fixture = 'default', platform = 'windows'): Promise<void> {
  const { context, page, errors } = await openPage(browser, options);
  try {
    await load(page, url, fixture, `platform=${platform}&still=1${stillSeconds ? `&stillSeconds=${stillSeconds}` : ''}`);
    await steps(page, modFor(platform));
    // A take or playback in progress stops on one fixed frame (src/bridge.fake.ts, still mode).
    await page.waitForFunction(() => !(window as { __fakeMoving?: () => boolean }).__fakeMoving?.(), null, { timeout: 5000 });
    await park(page);
    await settle(page);
    // animations: 'disabled' finishes every CSS animation and transition before the capture, so
    // two runs of the same state give the same picture (an entrance caught mid-way differed by
    // up to 95% between identical runs; qa/visual.ts compares these pictures).
    await page.screenshot({ path: join(dir, `${name}.png`), animations: 'disabled' });
    count += 1;
  } catch (error) {
    problems.push(`${name} ${JSON.stringify(options)}: ${String(error).split('\n')[0]}`);
  }
  if (errors.length) problems.push(`${name}: page errors: ${errors.join(' | ')}`);
  await context.close();
}

try {
  if (page) {
    for (const theme of ['dark', 'light'] as const) {
      const dir = join(outDir, `page-${W.width}x${W.height}@${pageScale}x-${theme}`);
      await mkdir(dir, { recursive: true });
      for (const [name, steps, fixture] of STATES) if (pageStates.some((p) => name.startsWith(p))) await capture(dir, name, steps, { width: W.width, height: W.height, scale: pageScale, theme }, fixture ?? pageFixture);
    }
  }
  for (const [width, height] of page ? [] : SIZES) {
    for (const scale of SCALES) {
      for (const theme of THEMES) {
        const dir = join(outDir, `${width}x${height}@${scale}x-${theme}`);
        await mkdir(dir, { recursive: true });
        for (const [name, steps, fixture] of STATES) await capture(dir, name, steps, { width, height, scale, theme }, fixture);
      }
    }
  }
  // Every system's labels and title bar inset, at the default size in the dark theme.
  for (const platform of page ? [] : PLATFORMS) {
    const dir = join(outDir, `${platform}-${W.width}x${W.height}-dark`);
    await mkdir(dir, { recursive: true });
    for (const [name, steps, fixture] of STATES) await capture(dir, name, steps, { width: W.width, height: W.height, scale: 1, theme: 'dark' }, fixture, platform);
  }
  // A system contrast theme (forced colours), on a dark and a light system, at the default size.
  for (const theme of page ? [] : (['dark', 'light'] as const)) {
    const dir = join(outDir, `forced-colors-${W.width}x${W.height}-${theme}`);
    await mkdir(dir, { recursive: true });
    for (const [name, steps, fixture] of STATES) await capture(dir, name, steps, { width: W.width, height: W.height, scale: 1, theme, forcedColors: 'active' }, fixture);
  }
  // Every problem once, at the default size in the dark theme.
  const problemDir = join(outDir, `problems-${W.width}x${W.height}-dark`);
  await mkdir(problemDir, { recursive: true });
  for (const [name, steps, fixture] of page ? [] : PROBLEMS) await capture(problemDir, name, steps, { width: W.width, height: W.height, scale: 1, theme: 'dark' }, fixture);
  // The 200% zoom case: the default window zoomed to 200% lays out at half its size in CSS px.
  const zoomDir = join(outDir, `zoom-200-of-${W.width}x${W.height}`);
  await mkdir(zoomDir, { recursive: true });
  for (const theme of page ? [] : THEMES) {
    for (const [name, steps, fixture] of STATES) await capture(zoomDir, `${name}-${theme}`, steps, { width: Math.round(W.width / 2), height: Math.round(W.height / 2), scale: 2, theme }, fixture);
  }
} finally {
  await browser.close();
  await close();
}

console.log(`${count} screenshots written`);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
