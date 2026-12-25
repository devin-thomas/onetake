// Ending the app's main process at any moment during a job
// leaves no tool process alive 2 s later, and what the tool could not clean up
// is removed at the next launch. test/host.ts plays the main process; Electron
// is not needed for this, only a process that owns the tool and then dies.
//
// The systems differ, and the assertions say how (seen on all three):
//   Windows        the tool dies with the app at once (libuv keeps its direct children in a
//                  kill-on-close job object), so it never gets to remove its staging folder.
//                  The job record the app wrote finds the folder at the next launch.
//   macOS, Linux   nothing ends the tool except the tool: it sees its stdin close, stops,
//                  removes its staging folder and exits. The record is still there at the
//                  next launch and names nothing that needs removing.
// Kill the tool in a test; do not reason about it. A closed pipe looks as if it would end
// the tool's own child, and on every system it does not.
import assert from 'node:assert/strict';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { STAGING_NAME } from '../electron/tool/contract.ts';
import { createJobRecords } from '../electron/tool/jobs.ts';
import { isAlive, sandbox, stagingFolders, waitFor, type Sandbox } from './helpers.ts';
import type Stream from 'node:stream';

test('app killed while the tool is working: the tool is gone within 2 s and the next launch leaves nothing behind', async (t: test.TestContext): Promise<void> => {
  const box: Sandbox = sandbox(t, { run: 'run-slow' });
  const host: ChildProcessByStdio<null, Stream.Readable, Stream.Readable> = spawn(process.execPath, [path.join(import.meta.dirname, 'host.ts'), box.dir], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stderr: string = '';
  host.stderr.on('data', (c: Buffer): string => (stderr += String(c)));
  let pending: string = '';
  let lines: { type?: string; done?: number }[] = [];
  host.stdout.on('data', (chunk: Buffer): void => {
    pending += String(chunk);
    let at;
    while ((at = pending.indexOf('\n')) !== -1) {
      lines.push(JSON.parse(pending.slice(0, at)) as { type?: string; done?: number });
      pending = pending.slice(at + 1);
    }
  });
  const working: boolean = await waitFor((): boolean => lines.some((l: { type?: string; done?: number }): boolean => l.type === 'progress' && (l.done ?? 0) >= 10), 15_000);
  assert.equal(working, true, `the job never got going: ${stderr}`);
  host.kill('SIGKILL'); // Windows: TerminateProcess. Either way the host gets no chance to tidy up.
  const killedAt: number = Date.now();
  await new Promise((r: (value: unknown) => void): ChildProcessByStdio<null, Stream.Readable, Stream.Readable> => host.on('exit', r));
  assert.equal(isAlive(host.pid ?? -1), false);

  const gone: boolean = await waitFor((): boolean => box.alive().length === 0, 2000);
  assert.equal(gone, true, `tool processes alive 2 s after the app was killed: ${box.alive().join(', ')}`);
  const took: number = Date.now() - killedAt;

  const outDir: string = path.join(box.dir, 'out');
  const left: string[] = stagingFolders(outDir);
  if (process.platform === 'win32') assert.equal(left.length, 1, 'on Windows the tool dies at once and leaves its staging folder');
  else assert.deepEqual(left, [], `on ${process.platform} the tool removes its own staging folder (took ${took} ms)`);

  // The next launch.
  const records = createJobRecords(path.join(box.dataDir, 'jobs'), STAGING_NAME);
  const report: { records: number; removed: number } = records.reconcile();
  assert.deepEqual(report, { records: 1, removed: process.platform === 'win32' ? 1 : 0 });
  assert.deepEqual(stagingFolders(outDir), [], 'after the next launch: no staging folder');
  assert.equal(fs.existsSync(path.join(outDir, 'example.txt')), false, 'and no partial file');
  assert.deepEqual(fs.readdirSync(path.join(box.dataDir, 'jobs')), []);
});
