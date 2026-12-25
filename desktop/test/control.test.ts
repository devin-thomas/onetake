// The control channel (electron/control.ts): what kind of launch goes where, and one
// request each way through a real pipe or socket. Plain Node: the channel is served here by
// this test process, not by Electron, so it runs anywhere the other tests run.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import * as control from '../electron/control.ts';
import * as scriptClient from '../scripts/control.ts';

const SYSTEM: 'windows' | 'macos' | 'linux' = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
const exe: string = 'C:\\app\\Starter.exe';

test('every flag a script uses to act on the running app makes a command launch', (): void => {
  for (const flag of ['--diagnostics=x.json', '--capture=x.png', '--show-about', '--quit', '--close-window', '--menu-command=about', '--full-screen=on', '--qa-press=F11', '--qa-menu-state={}']) {
    assert.equal(control.classify([exe, '--data-dir=d', '--no-activate', flag]), 'command', flag);
    assert.equal(control.classify([exe, flag]), 'command', `${flag} without --no-activate`);
  }
});

test('a script launch without a command is an agent launch; a person launch is not', (): void => {
  assert.equal(control.classify([exe, '--no-activate']), 'agent');
  assert.equal(control.classify([exe, '--no-activate', 'C:\\docs\\a.txt']), 'agent');
  assert.equal(control.classify([exe, '--qa-typing=out.json']), 'agent');
  assert.equal(control.classify([exe, '--control']), 'agent');
  assert.equal(control.classify([exe]), 'person');
  assert.equal(control.classify([exe, 'C:\\docs\\a.txt']), 'person');
  assert.equal(control.classify([exe, '--data-dir=d']), 'person');
  // A file whose name looks like a flag's value is not a flag.
  assert.equal(control.classify([exe, 'quit']), 'person');
});

test('only launches made by scripts serve the channel', (): void => {
  assert.equal(control.serves([exe, '--no-activate']), true);
  assert.equal(control.serves([exe, '--control']), true);
  assert.equal(control.serves([exe]), false);
  assert.equal(control.serves([exe, 'C:\\docs\\a.txt']), false);
});

test("a second launch hands the running app only a person's flags and the files it names", (): void => {
  assert.deepEqual(
    control.personLaunch([exe, '--capture=C:\\x.png', '--diagnostics=d.json', '--menu-command=about', '--show-about', '--quit', '--qa-press=F11', '--qa-crash-renderer', '--cue=Hello', '--record', 'C:\\docs\\a.wav']),
    [exe, '--cue=Hello', '--record', 'C:\\docs\\a.wav'],
  );
  // A value written as the next argument is joined to its flag, so a value that looks like a command flag stays text.
  assert.deepEqual(control.personLaunch([exe, '--seconds', '30', '--cue', '--capture=x.png', '--background', '--exit', '--no-activate']), [exe, '--seconds=30', '--cue=--capture=x.png', '--background', '--exit', '--no-activate']);
  for (const flag of control.COMMAND_FLAGS) {
    const arg: string = `--${flag}${flag.endsWith('=') ? 'x' : ''}`;
    assert.deepEqual(control.personLaunch([exe, arg]), [exe], arg);
  }
  for (const flag of control.PERSON_FLAGS) assert.deepEqual(control.personLaunch([exe, `--${flag}=1`]), [exe, `--${flag}=1`], flag);
});

test('debugging switches are found in every spelling Chromium accepts', (): void => {
  assert.deepEqual(control.debuggingSwitches([exe, '--remote-debugging-port=9222'], 'windows'), ['remote-debugging-port']);
  assert.deepEqual(control.debuggingSwitches([exe, '-remote-debugging-port=9222', '/REMOTE-DEBUGGING-PIPE', '--Inspect-Brk=0'], 'windows'), ['remote-debugging-port', 'remote-debugging-pipe', 'inspect-brk']);
  assert.deepEqual(control.debuggingSwitches([exe, '--inspect', '--debug-port=1', '--remote-allow-origins=*'], 'linux'), ['inspect', 'debug-port', 'remote-allow-origins']);
  // A path is not a switch outside Windows, and the executable itself is never read.
  assert.deepEqual(control.debuggingSwitches(['--inspect', '/inspect', 'C:\\docs\\inspect.txt', '--cue=--inspect'], 'macos'), []);
  assert.deepEqual(control.debuggingSwitches([exe, '--no-activate', '--cue=x', '--record'], 'windows'), []);
});

test('the endpoint is a named pipe on Windows and a short socket path elsewhere', (): void => {
  assert.match(control.endpoint('C:\\Users\\x\\AppData\\Roaming\\My App', 'windows', 'MyApp'), /^\\\\\.\\pipe\\myapp-control-[0-9a-f]{16}$/);
  // The name is the app's own, made safe for a pipe or socket name; without one it is "app".
  assert.match(control.endpoint('C:\\x', 'windows', 'Two Words'), /\\two-words-control-[0-9a-f]{16}$/);
  assert.match(control.endpoint('C:\\x', 'windows'), /\\app-control-[0-9a-f]{16}$/);
  assert.equal(control.endpoint('C:\\A\\B', 'windows'), control.endpoint('c:\\a\\b', 'windows'));
  assert.equal(control.endpoint('/tmp/run/app-data', 'macos'), '/tmp/run/app-data/control.sock');
  const long: string = `/Volumes/External/${'x'.repeat(120)}`;
  assert.match(control.endpoint(long, 'linux', 'Starter'), /^\/tmp\/starter-control-[0-9a-f]{16}\.sock$/);
});

test('one request through the channel: the reply, the order, and nothing when no app runs', async (): Promise<void> => {
  const userData: string = fs.mkdtempSync(path.join(SYSTEM === 'macos' ? '/tmp' : os.tmpdir(), 'app-control-'));
  try {
    const none: control.Reply = await control.send(userData, ['--quit'], { waitMs: 0 });
    assert.equal(none.ok, false);
    assert.equal(none.answered, false);

    let got: { argv: string[]; cwd: string }[] = [];
    const channel: control.Channel | null = control.serve({
      userData,
      system: SYSTEM,
      pid: process.pid,
      name: 'Starter',
      run: async (argv: string[], cwd: string): Promise<{ handled: boolean; files: number }> => {
        got.push({ argv, cwd });
        await new Promise((r: (value: unknown) => void): NodeJS.Timeout => setTimeout(r, 30));
        return { handled: argv.some((a: string): boolean => a.startsWith('--')), files: 0 };
      },
    });
    assert.ok(channel);
    const [a, b]: [control.Reply, control.Reply] = await Promise.all([control.send(userData, ['--diagnostics=a.json'], { cwd: '/x', waitMs: 3000 }), control.send(userData, ['--capture=b.png'], { waitMs: 3000 })]);
    assert.equal(a.ok, true);
    assert.equal(a.handled, true);
    assert.equal(b.ok, true);
    assert.equal(got.length, 2);
    assert.deepEqual(got.find((g: { argv: string[]; cwd: string }): boolean => g.argv[0] === '--diagnostics=a.json')?.cwd, '/x');
    assert.equal(control.readInfo(userData)?.pid, process.pid);

    // Garbage gets an answer, not a hang.
    const where: string | undefined = control.readInfo(userData)?.endpoint;
    assert.ok(where);
    const garbage: string = await new Promise<string>((resolve: (value: string | PromiseLike<string>) => void): void => {
      let s: net.Socket = net.connect(where);
      let text: string = '';
      s.on('data', (c: Buffer): string => (text += String(c)));
      s.on('close', (): void => resolve(text));
      s.write('not json\n');
    });
    assert.equal((JSON.parse(garbage) as { ok: boolean }).ok, false);

    // The scripts' own client (scripts/control.ts, built to scripts/control.cjs) speaks the same protocol.
    const fromScript: control.Reply = await scriptClient.send(userData, ['--quit'], { waitMs: 3000 });
    assert.equal(fromScript.ok, true);
    assert.deepEqual(got.at(-1)?.argv, ['--quit']);

    channel?.close();
    assert.equal(control.readInfo(userData), null);
    assert.equal((await scriptClient.send(userData, ['--quit'], { waitMs: 0 })).answered, false);
    const after: control.Reply = await control.send(userData, ['--quit'], { waitMs: 0 });
    assert.equal(after.answered, false);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});
