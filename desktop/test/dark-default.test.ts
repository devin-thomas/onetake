// The app is dark by default. This test fails when a fresh profile renders anything but dark, whatever the operating system's
// theme is. Light is only a choice the person made, and only a saved theme marked as the person's
// choice is kept: a saved light with no mark opens dark.
//
// The page is built into a throwaway folder and opened in a real browser whose system theme is
// light, in a fresh browser profile (empty storage), the way a first run looks.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { startPage, type PageSite } from './page.ts';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { CHOSEN_BY_USER, DEFAULT_THEME, chosenPatch, resetPatch, resolveTheme } from '../electron/theme.ts';

const root: string = path.join(import.meta.dirname, '..');

let browser: Browser;
let site: PageSite;
const SIZE: { width: number; height: number } = { width: 1180, height: 760 };

before(async (): Promise<void> => {
  site = await startPage('starter-dark-');
  browser = site.browser;
});

after(async (): Promise<void> => {
  await site?.close();
}, { timeout: 60_000 });

/** A new browser profile (empty storage) whose system theme is `system`, with the page open on the stand-in bridge. */
async function open(system: 'light' | 'dark', hash: string = '', javaScriptEnabled: boolean = true): Promise<{ context: BrowserContext; page: Page }> {
  const context: BrowserContext = await browser.newContext({ viewport: SIZE, colorScheme: system, locale: 'en-US', javaScriptEnabled });
  const page: Page = await context.newPage();
  await page.goto(`${site.url}/#fixture=default${hash}`);
  if (javaScriptEnabled) await page.waitForSelector('.app');
  return { context, page };
}

// Written as text so this file needs no browser types: it runs inside the page.
const APPEARANCE: string = `(() => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return {
    theme: document.documentElement.dataset.theme,
    scheme: getComputedStyle(document.documentElement).colorScheme,
    lightness: (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255,
    systemIsDark: matchMedia('(prefers-color-scheme: dark)').matches,
  };
})()`;

type Appearance = {
  theme: string;
  scheme: string;
  lightness: number;
  systemIsDark: boolean;
};

/** What the page shows: its theme name, its colour scheme and how light its background is (0 black, 1 white). */
function appearance(page: Page): Promise<Appearance> {
  return page.evaluate(APPEARANCE);
}

test('the shell starts dark with no saved choice, and keeps only a light the person picked', (): void => {
  assert.equal(DEFAULT_THEME, 'dark');
  for (const none of [undefined, null, '', 'dark', 'system', 'auto', 1, {}, 'LIGHT']) assert.deepEqual(resolveTheme({ theme: none }), { theme: 'dark', reset: false }, String(none));
  // A saved light with no mark, or a wrong one, was never a choice: dark, and the file is rewritten.
  for (const mark of [undefined, null, '', 'page', 'system', true, 'USER']) assert.deepEqual(resolveTheme({ theme: 'light', themeChosenBy: mark }), { theme: 'dark', reset: true }, String(mark));
  assert.deepEqual(resolveTheme({ theme: 'light', themeChosenBy: CHOSEN_BY_USER }), { theme: 'light', reset: false });
  assert.deepEqual(resolveTheme({ theme: 'dark', themeChosenBy: CHOSEN_BY_USER }), { theme: 'dark', reset: false });
  assert.deepEqual(chosenPatch('light'), { theme: 'light', themeChosenBy: 'user' });
  // The reset drops the mark: JSON.stringify leaves an undefined field out of window.json.
  const before: Record<string, unknown> = { theme: 'light', themeChosenBy: 'page', bounds: 1 };
  assert.equal(JSON.stringify({ ...before, ...resetPatch() }), '{"theme":"dark","bounds":1}');
});

test('the main window takes its theme from resolveTheme, never from the system, and saves only a pick', (): void => {
  const window: string = fs.readFileSync(path.join(root, 'electron', 'window.ts'), 'utf8');
  assert.match(window, /resolveTheme\(saved\)/, 'electron/window.ts must choose the theme with resolveTheme (electron/theme.ts)');
  assert.match(window, /if \(resolved\.reset\) save\(resetPatch\(\)\)/, 'a saved light that was never a pick must be rewritten dark');
  assert.doesNotMatch(window, /shouldUseDarkColors/, 'a first run must not follow the system theme');
  assert.doesNotMatch(window, /nativeTheme\.on\(/, 'the window must not follow the system theme while it runs');
  const main: string = fs.readFileSync(path.join(root, 'electron', 'main.ts'), 'utf8');
  assert.match(main, /if \(chosen === true\) writeState\(chosenPatch\(theme\)\)/, 'app:theme must save the theme only when the person picked it, with the mark');
  assert.doesNotMatch(main, /writeState\(\{ theme \}\)/, 'the page telling the window its theme must not be saved as a choice');
});

test('the first paint is dark with scripts off; light needs data-theme="light"', async (): Promise<void> => {
  for (const system of ['light', 'dark'] as const) {
    const { context, page }: { context: BrowserContext; page: Page } = await open(system, '', false);
    try {
      const shown: { attribute: string | null; scheme: string } = (await page.evaluate("({ attribute: document.documentElement.getAttribute('data-theme'), scheme: getComputedStyle(document.documentElement).colorScheme })")) as { attribute: string | null; scheme: string };
      assert.equal(shown.attribute, null, 'with scripts off nothing sets a theme');
      assert.equal(shown.scheme, 'dark', `the stylesheet's default must be the dark theme on a ${system} system`);
      await page.evaluate("document.documentElement.setAttribute('data-theme', 'light')");
      assert.equal(await page.evaluate('getComputedStyle(document.documentElement).colorScheme'), 'light', 'data-theme="light" must apply the light theme');
    } finally {
      await context.close();
    }
  }
});

test('a fresh profile renders dark while the system theme is light', async (): Promise<void> => {
  const { context, page }: { context: BrowserContext; page: Page } = await open('light');
  try {
    const shown: Appearance = await appearance(page);
    assert.equal(shown.systemIsDark, false, 'the test must run with a light system theme');
    assert.equal(shown.theme, 'dark', 'a fresh profile must start in the dark theme');
    assert.equal(shown.scheme, 'dark');
    assert.ok(shown.lightness < 0.25, `a fresh profile must paint a dark background, got lightness ${shown.lightness.toFixed(2)}`);
  } finally {
    await context.close();
  }
});

test('a fresh profile renders dark while the system theme is dark too', async (): Promise<void> => {
  const { context, page }: { context: BrowserContext; page: Page } = await open('dark');
  try {
    const shown: Appearance = await appearance(page);
    assert.equal(shown.theme, 'dark');
    assert.ok(shown.lightness < 0.25);
  } finally {
    await context.close();
  }
});

test('light is a remembered choice: saved in the page with its mark, or named by the shell from its saved state', async (): Promise<void> => {
  const { context, page }: { context: BrowserContext; page: Page } = await open('dark');
  try {
    await page.evaluate("localStorage.setItem('app.theme', 'light')");
    await page.reload();
    await page.waitForSelector('.app');
    assert.equal((await appearance(page)).theme, 'dark', 'a saved light without the mark of a choice must open dark');
    await page.evaluate("localStorage.setItem('app.themeChosenBy', 'user')");
    await page.reload();
    await page.waitForSelector('.app');
    const saved: Appearance = await appearance(page);
    assert.equal(saved.theme, 'light', 'a saved light choice must be kept');
    assert.ok(saved.lightness > 0.5, `light must paint a light background, got lightness ${saved.lightness.toFixed(2)}`);
  } finally {
    await context.close();
  }
  for (const [named, expected] of [['light', 'light'], ['dark', 'dark']] as const) {
    const fresh: { context: BrowserContext; page: Page } = await open('dark', `&theme=${named}`);
    try {
      assert.equal((await appearance(fresh.page)).theme, expected, `the shell naming ${named} must win`);
    } finally {
      await fresh.context.close();
    }
  }
});

test("the page's one inline script runs under the app's Content-Security-Policy, which runs no other inline script", async (): Promise<void> => {
  const csp: string = fs.readFileSync(path.join(root, 'electron', 'main.ts'), 'utf8').match(/'Content-Security-Policy',\s*"([^"]+)"/)?.[1] ?? '';
  const scriptSrc: string = csp.split(';').map((d: string): string => d.trim()).find((d: string): boolean => d.startsWith('script-src ')) ?? '';
  assert.ok(scriptSrc, 'could not read script-src from electron/main.ts');
  assert.doesNotMatch(scriptSrc, /'unsafe-inline'/, 'script-src must name the theme script by its hash, not allow every inline script');
  // The built page, as the app serves it: its inline scripts, each named in script-src by its hash.
  const built: string = fs.readFileSync(path.join(site.out, 'index.html'), 'utf8');
  const inline: string[] = [...built.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m: RegExpExecArray): string => m[1] ?? '');
  assert.equal(inline.length, 1, 'the page has one inline script, the theme script');
  for (const body of inline) {
    const hash: string = `'sha256-${crypto.createHash('sha256').update(body).digest('base64')}'`;
    assert.ok(scriptSrc.split(/\s+/).includes(hash), `script-src in electron/main.ts must list ${hash}, the hash of index.html's theme script`);
  }
  // In a browser with that policy on every page: the theme script still runs, an inline script added later does not.
  const context: BrowserContext = await browser.newContext({ viewport: SIZE, colorScheme: 'dark', locale: 'en-US' });
  try {
    await context.route('**/*', async (route): Promise<void> => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
    });
    const page: Page = await context.newPage();
    let violations: string[] = [];
    page.on('console', (message): void => {
      if (/Content Security Policy/i.test(message.text())) violations.push(message.text());
    });
    await page.goto(`${site.url}/#fixture=default&theme=light`);
    await page.waitForSelector('.app');
    assert.equal(await page.evaluate('document.documentElement.dataset.theme'), 'light', 'the theme script ran under the policy');
    assert.deepEqual(violations, [], 'loading the page broke no rule of the policy');
    const ran: unknown = await page.evaluate("(() => { const s = document.createElement('script'); s.textContent = 'window.__injected = true'; document.head.append(s); return window.__injected === true; })()");
    assert.equal(ran, false, 'an inline script added to the page must not run');
  } finally {
    await context.close();
  }
});
