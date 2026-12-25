// A destructive action offers Undo or asks first. Clear cue is the one destructive action
// OneTake gives Undo (Delete moves the take to the Recycle Bin, where it can be restored). This runs it:
// type a cue, clear it with the shortcut, find the notice with its Undo button, press Undo, and
// check the whole cue is back and the notice is gone. Also checks the palette entry does the same.
//
// The page is built into a throwaway folder and opened on the stand-in bridge in a real browser.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startPage, type PageSite } from './page.ts';
import type { Browser, Locator, BrowserContext, Page } from 'playwright-core';

const CUE: string = 'Read the opening of chapter two slowly.\n\nBreathe after "the rain came in sideways".';
const FIELD: string = '#field-body';
const NOTICE: string = '[data-notice]';

let browser: Browser;
let site: PageSite;

before(async (): Promise<void> => {
  site = await startPage('onetake-clear-');
  browser = site.browser;
});

after(async (): Promise<void> => {
  await site?.close();
}, { timeout: 60_000 });

async function open(): Promise<{ context: BrowserContext; page: Page }> {
  const context: BrowserContext = await browser.newContext({ viewport: { width: 520, height: 680 }, locale: 'en-US' });
  const page: Page = await context.newPage();
  await page.goto(`${site.url}/#fixture=default`);
  await page.waitForSelector('.app');
  await page.fill(FIELD, CUE);
  return { context, page };
}

function value(page: Page): Promise<string> {
  return page.inputValue(FIELD);
}

test('Clear cue with the shortcut empties the cue and offers Undo; Undo brings back the whole cue', async (): Promise<void> => {
  const { context, page }: { context: BrowserContext; page: Page } = await open();
  try {
    assert.equal(await value(page), CUE);
    await page.focus(FIELD);
    await page.keyboard.press('Control+Shift+D');
    await page.waitForSelector(NOTICE);
    assert.equal(await value(page), '', 'the cue must be empty after Clear cue');
    const notice: Locator = page.locator(NOTICE);
    assert.match(await notice.innerText(), /Cue cleared/);
    await notice.getByRole('button', { name: 'Undo' }).click();
    assert.equal(await value(page), CUE, 'Undo must restore the whole cue, line breaks included');
    assert.equal(await page.locator(NOTICE).count(), 0, 'the notice must go once Undo has run');
  } finally {
    await context.close();
  }
});

test('Clear cue from the palette does the same, and dismissing the notice keeps the cue empty', async (): Promise<void> => {
  const { context, page }: { context: BrowserContext; page: Page } = await open();
  try {
    await page.keyboard.press('Control+K');
    await page.keyboard.type('Clear the cue');
    await page.keyboard.press('Enter');
    await page.waitForSelector(NOTICE);
    assert.equal(await value(page), '');
    await page.locator(NOTICE).getByRole('button', { name: 'Dismiss' }).click();
    assert.equal(await page.locator(NOTICE).count(), 0);
    assert.equal(await value(page), '', 'dismissing the notice is not Undo');
  } finally {
    await context.close();
  }
});
