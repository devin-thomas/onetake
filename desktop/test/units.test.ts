// The adapter's plain pieces: the line reader, the locator, the status cache,
// the job records and the progress model. No process is started here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { STAGING_NAME } from '../electron/tool/contract.ts';
import { folderToOpen } from '../electron/tool/folder.ts';
import { createJobRecords } from '../electron/tool/jobs.ts';
import { createLineReader, type LineReader } from '@uppercut-labs/electron-child-process-runner';
import { folderName, locateTool } from '../electron/tool/locate.ts';
import type { Located } from '../electron/tool/locate.ts';
import { createProgressModel, HOLD } from '../electron/tool/progress.ts';
import { createCapabilitiesCache, toolStatus } from '../electron/tool/status.ts';
import type { CapabilitiesAnswer } from '../electron/tool/status.ts';
import type { ToolStatus } from '../src/bridge.ts';

function tmp(t: TestContext): string {
  const dir: string = fs.mkdtempSync(path.join(os.tmpdir(), 'starter-unit-'));
  t.after((): void => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('line reader: splits, tolerates CRLF, caps a long line and the total, and keeps draining', (): void => {
  let lines: string[] = [];
  let over: string[] = [];
  const reader: LineReader = createLineReader({ maxLineBytes: 16, maxTotalBytes: 64, onLine: (l: string): number => lines.push(l), onOverflow: (k: 'line' | 'total'): number => over.push(k) });
  reader.push(Buffer.from('one\r\ntw'));
  reader.push(Buffer.from('o\n' + 'x'.repeat(40) + '\nthree\n'));
  assert.deepEqual(lines, ['one', 'two', 'three']);
  assert.deepEqual(over, ['line']);
  reader.push(Buffer.alloc(100, 0x41));
  assert.deepEqual(over, ['line', 'total']);
  reader.push(Buffer.from('four\n'));
  assert.deepEqual(lines, ['one', 'two', 'three'], 'nothing after the total cap');
});

test('locator: one folder name, packaged never searches PATH, a missing tool is TOOL_NOT_FOUND', (t: test.TestContext): void => {
  const dir: string = tmp(t);
  const platform: NodeJS.Platform = 'linux';
  const bin: string = path.join(dir, 'resources', 'bin', folderName(platform, 'x64'));
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'onetake-cli'), '#!/bin/sh\n', { mode: 0o755 });
  const found: Located = locateTool({ packaged: true, resourcesPath: path.join(dir, 'resources'), platform, arch: 'x64', toolName: 'onetake-cli', helpers: ['helper'], env: { PATH: process.env['PATH'] } });
  if (process.platform !== 'win32') {
    assert.ok(found.ok);
    assert.equal(found.source, 'packaged');
    assert.deepEqual(found.helpers['helper'], { file: null, source: null }, 'a packaged app never looks on PATH');
  }
  const missing: Located = locateTool({ packaged: true, resourcesPath: path.join(dir, 'nowhere'), platform, arch: 'x64', toolName: 'onetake-cli' });
  assert.ok(!missing.ok);
  assert.equal(missing.code, 'TOOL_NOT_FOUND');
  const override: Located = locateTool({ packaged: true, resourcesPath: path.join(dir, 'nowhere'), toolName: 'onetake-cli', override: { script: import.meta.filename, node: process.execPath } });
  assert.equal(override.ok, false, 'the stand-in override is never honoured in a packaged app');
});

test('status: answers map to ready or damaged, and the cache is keyed by the binaries', (t: test.TestContext): void => {
  const dir: string = tmp(t);
  assert.equal(toolStatus({ ok: true, capabilities: { tool: 'x', tool_version: '1', events: [1] } }).state, 'ready');
  const damaged: ToolStatus = toolStatus({ ok: false, error: { code: 'TOOL_INCOMPATIBLE', message: 'm' } });
  assert.equal(damaged.state, 'damaged');
  assert.equal(damaged.code, 'TOOL_INCOMPATIBLE');
  const binary: string = path.join(dir, 'example-tool.bin');
  fs.writeFileSync(binary, 'a');
  const located: Located = { ok: true, command: binary, prefixArgs: [], source: 'development', binary, helpers: {} };
  const cache = createCapabilitiesCache(dir);
  const answer: CapabilitiesAnswer = { ok: true, capabilities: { tool: 'x' } };
  cache.write(located, answer);
  assert.deepEqual(cache.read(located), answer);
  fs.writeFileSync(binary, 'a changed tool');
  assert.equal(cache.read(located), null, 'a changed binary invalidates the answer');
});

test('job records: reconcile removes only a staging folder that matches, directly in its folder', (t: test.TestContext): void => {
  const dir: string = tmp(t);
  const out: string = path.join(dir, 'out');
  fs.mkdirSync(out);
  const good: string = '.onetake-0123456789abcdef0123456789abcdef.tmp';
  fs.mkdirSync(path.join(out, good));
  fs.mkdirSync(path.join(out, 'keep-me'));
  const records = createJobRecords(path.join(dir, 'jobs'), STAGING_NAME);
  const startedAt: string = new Date().toISOString();
  records.write({ jobId: 'j_a', folder: out, staging: good, startedAt });
  records.write({ jobId: 'j_b', folder: out, staging: 'keep-me', startedAt });
  records.write({ jobId: 'j_c', folder: out, staging: `../${good}`, startedAt });
  assert.deepEqual(records.reconcile(), { records: 3, removed: 1 });
  assert.deepEqual(fs.readdirSync(out), ['keep-me']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'jobs')), []);
});

test('progress: unknown total is indeterminate; the fraction never goes back and never reaches 1', (): void => {
  const model = createProgressModel();
  model.onEvent({ type: 'progress', done: 5, total: null, fraction: null, t_ms: 0 });
  assert.equal(model.snapshot().fraction, null);
  model.onEvent({ type: 'progress', done: 50, total: 100, t_ms: 100 });
  model.onEvent({ type: 'progress', done: 30, total: 100, t_ms: 200 });
  assert.equal(model.snapshot().fraction, 0.5);
  model.onEvent({ type: 'progress', fraction: 1, t_ms: 300 });
  assert.equal(model.snapshot().fraction, HOLD);
});

test('progress: time remaining waits for 3 s and 5%, then changes at most once a second', (): void => {
  const model = createProgressModel();
  let seen: [number, number | null][] = [];
  for (let t: number = 0; t <= 8000; t += 250) {
    model.onEvent({ type: 'progress', done: t / 200, total: 100, t_ms: t });
    seen.push([t, model.snapshot().remainingSeconds]);
  }
  assert.ok(seen.filter(([t, r]: [number, number | null]): boolean => t < 3000 && r !== null).length === 0, 'nothing before 3 s');
  assert.ok(seen.some(([, r]: [number, number | null]): boolean => r !== null), 'shown once trustworthy');
  const changes: number[] = seen.filter(([, r]: [number, number | null], i: number): boolean => i > 0 && r !== seen[i - 1]?.[1] && r !== null).map(([t]: [number, number | null]): number => t);
  for (let i: number = 1; i < changes.length; i++) assert.ok((changes[i] ?? 0) - (changes[i - 1] ?? 0) >= 1000, `changed twice within a second: ${changes.join(', ')}`);
});

test('open folder: only an output folder that exists and is a folder is handed to the system', (t: TestContext): void => {
  const dir: string = fs.mkdtempSync(path.join(os.tmpdir(), 'onetake-folder-'));
  t.after((): void => fs.rmSync(dir, { recursive: true, force: true }));
  const program: string = path.join(dir, 'Takes.exe');
  fs.writeFileSync(program, 'MZ');
  assert.deepEqual(folderToOpen(dir), { ok: true, folder: dir });
  // A settings file whose output_directory names a program must not start it.
  assert.deepEqual(folderToOpen(program), { ok: false, problem: { code: 'DESTINATION_MISSING', details: 'Takes.exe is not a folder.' } });
  assert.deepEqual(folderToOpen(path.join(dir, 'gone')), { ok: false, problem: { code: 'DESTINATION_MISSING', details: 'gone does not exist.' } });
  assert.deepEqual(folderToOpen(null), { ok: false, problem: { code: 'DESTINATION_UNSET', details: 'No output folder is set.' } });
});
