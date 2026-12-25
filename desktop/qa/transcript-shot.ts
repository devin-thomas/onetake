// Pictures of the transcript in the cue's box (the `transcript` fixture): a few seconds in, a long
// take, and the saved take, at the default and minimum window, dark and light; one with no cue.
// Usage: node qa/transcript-shot.ts [outDir]
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fill, launch, load, openPage, readConfig, root, serve } from './lib.ts';

const W = readConfig().window;
const outDir = resolve(root, process.argv[2] ?? 'qa/shots-transcript');
await mkdir(outDir, { recursive: true });
const server = await serve();
const { browser } = await launch();
try {
  const runs: [number, number, 'dark' | 'light', boolean][] = [
    [W.width, W.height, 'dark', true],
    [W.minWidth, W.minHeight, 'dark', true],
    [W.width, W.height, 'light', true],
    [W.width, W.height, 'dark', false],
  ];
  for (const [width, height, theme, withCue] of runs) {
    const { page, context } = await openPage(browser, { width, height, scale: 1.25, theme });
    await load(page, server.url, 'transcript');
    if (withCue) await fill(page);
    const name = `${width}x${height}-${theme}${withCue ? '' : '-nocue'}`;
    await page.keyboard.press('Control+r');
    await page.waitForSelector('.app[data-phase="recording"]', { timeout: 5000 });
    await page.waitForTimeout(4000);
    await page.screenshot({ path: join(outDir, `${name}-1-start.png`) });
    await page.waitForTimeout(26000);
    await page.screenshot({ path: join(outDir, `${name}-2-long.png`) });
    await page.keyboard.press('Control+.');
    await page.waitForSelector('.app[data-phase="saved"]', { timeout: 10000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(outDir, `${name}-3-saved.png`) });
    await context.close();
  }
} finally {
  await browser.close();
  await server.close();
}
console.log(`transcript shots in ${outDir}`);
