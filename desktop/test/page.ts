// The built page in a real browser, for the tests that open it: the page is built into a
// throwaway folder, served on loopback and opened in a headless browser.
//
// Ending it is bounded. browser.close() waits for the browser to exit, and a browser that does
// not exit keeps its pipes to this process open, so the test file passes and never ends (seen
// once on a busy Windows machine). close() waits CLOSE_MS for the browser, then ends its process tree
// by the pid the browser reported about itself when it started.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchBrowser, serveFolder, type ServedFolder } from '@uppercut-labs/browser-qa-harness';
import type { Browser, CDPSession } from 'playwright-core';

const root: string = path.join(import.meta.dirname, '..');
const CLOSE_MS: number = 15_000;

/** The served page and the browser it is opened in. */
export type PageSite = {
  browser: Browser;
  /** The page's address, without a trailing slash. */
  url: string;
  /** The built page's folder. */
  out: string;
  close: () => Promise<void>;
};

/** Builds the page into a new folder named from `prefix`, serves it and starts a browser. */
export async function startPage(prefix: string): Promise<PageSite> {
  const out: string = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync(process.execPath, [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'], { cwd: root, stdio: 'pipe' });
  const { browser }: { browser: Browser } = await launchBrowser({ envVar: 'QA_BROWSER', channels: ['msedge', 'chrome', 'bundled'], args: process.platform === 'linux' ? ['--disable-dev-shm-usage'] : [] });
  const pid: number | null = await browserPid(browser);
  const served: ServedFolder = await serveFolder(out, { requireIndex: true, cacheControl: 'no-store' });
  async function close(): Promise<void> {
    await served.close();
    await closeBrowser(browser, pid);
    fs.rmSync(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  return { browser, url: served.url.replace(/\/$/, ''), out, close };
}

/** The browser's own process id, as the browser reports it; null when it does not say. */
async function browserPid(browser: Browser): Promise<number | null> {
  try {
    const session: CDPSession = await browser.newBrowserCDPSession();
    const info: { processInfo: { type: string; id: number }[] } = (await session.send('SystemInfo.getProcessInfo')) as { processInfo: { type: string; id: number }[] };
    await session.detach();
    return info.processInfo.find((p: { type: string; id: number }): boolean => p.type === 'browser')?.id ?? null;
  } catch {
    return null;
  }
}

/** Closes the browser, and ends its process tree when it has not exited within CLOSE_MS. */
async function closeBrowser(browser: Browser, pid: number | null): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const closed: boolean = await Promise.race([
    browser.close().then((): boolean => true),
    new Promise<boolean>((resolve: (value: boolean) => void): void => {
      timer = setTimeout((): void => resolve(false), CLOSE_MS);
    }),
  ]);
  clearTimeout(timer);
  if (closed || pid === null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}
