// The control channel: how a script talks to the running app without starting a second
// instance of it. The channel itself (the named pipe or Unix socket, control.json in the data
// folder, one line of JSON each way, and why a second instance must never be used) is
// @uppercut-labs/electron-control-channel; its README explains it. This file holds what is the
// app's: its command flags, the flags that only mean "do this in the running app". Add the
// app's own here (a launcher adds 'play=' and 'rescan'); measure/shell-check.ts fails when the
// shell acts on a flag that is not in this list.
import * as channel from '@uppercut-labs/electron-control-channel';
import type { SystemName } from './platform.ts';

export type { Channel, Info, LaunchKind, Reply } from '@uppercut-labs/electron-control-channel';
export const { VERSION, serves, endpoint, readInfo, infoPath, serve, send } = channel;

export const COMMAND_FLAGS: readonly string[] = [...channel.DEFAULT_COMMAND_FLAGS, 'qa-crash-renderer', 'qa-page=', 'qa-close-window', 'qa-quit'];
export function isCommandFlag(arg: string): boolean {
  return channel.isCommandFlag(arg, { commandFlags: COMMAND_FLAGS });
}
export function classify(argv: readonly string[]): channel.LaunchKind {
  return channel.classify(argv, { commandFlags: COMMAND_FLAGS });
}

// Flags a person puts on a launch (a shortcut's target, the Run box): `--cue=<text>`, `--seconds=<n>`,
// `--record`, `--background` (start with no window, ready to show at once) and `--exit` (end an app
// started with --background). They ride the person's own launch, which on a second launch reaches the
// running app through the single-instance lock and brings its window forward, as any second launch by
// a person does. They are not command flags: a script never sends them to a running app, because that
// would be a second launch and bring the window forward; it uses --menu-command through the control channel instead.
export const PERSON_FLAGS: readonly string[] = ['cue', 'seconds', 'record', 'background', 'exit'];
/** The person's flags that may take their value as the next argument (`--cue text`). */
const VALUE_FLAGS: readonly string[] = ['cue', 'seconds'];

/**
 * What a second launch (Chromium's process singleton) may hand the running app: the executable,
 * the person's flags, --no-activate and the files it names. Command flags and --qa-* flags act on
 * the running app only through the control channel, so anything else is dropped here. A value
 * written as the next argument is joined to its flag (`--cue text` becomes `--cue=text`), so a
 * value that looks like a flag is never read as one.
 */
export function personLaunch(argv: readonly string[]): string[] {
  let kept: string[] = argv.slice(0, 1);
  for (let i: number = 1; i < argv.length; i++) {
    const arg: string = argv[i] ?? '';
    if (!arg.startsWith('-')) {
      kept.push(arg);
      continue;
    }
    const name: string = arg.startsWith('--') ? (arg.slice(2).split('=')[0] ?? '') : '';
    if (name !== 'no-activate' && !PERSON_FLAGS.includes(name)) continue;
    if (VALUE_FLAGS.includes(name) && !arg.includes('=') && i + 1 < argv.length) kept.push(`${arg}=${argv[++i] ?? ''}`);
    else kept.push(arg);
  }
  return kept;
}

// Switches that open a debugger into the app: Chromium's DevTools server and Node's inspector. The
// fuses close Node's (scripts/lib/fuses.ts, EnableNodeCliInspectArguments) but not Chromium's, so
// a packaged app refuses to start with any of them (main.ts). Development builds keep them.
export const DEBUGGING_SWITCHES: readonly string[] = [
  'remote-debugging-port',
  'remote-debugging-pipe',
  'remote-debugging-address',
  'remote-debugging-io-pipes',
  'remote-allow-origins',
  'inspect',
  'inspect-brk',
  'inspect-port',
  'inspect-publish-uid',
  'debug',
  'debug-brk',
  'debug-port',
];

/**
 * The debugging switches on a command line, read the way Chromium reads switches: `--name`,
 * `-name`, and on Windows also `/name`, with or without `=value`, the name in any case on Windows.
 */
export function debuggingSwitches(argv: readonly string[], system: SystemName): string[] {
  let found: string[] = [];
  for (const arg of argv.slice(1)) {
    const prefix: RegExpExecArray | null = (system === 'windows' ? /^(--|-|\/)/ : /^(--|-)/).exec(arg);
    if (!prefix) continue;
    const raw: string = arg.slice(prefix[0].length).split('=')[0] ?? '';
    const name: string = system === 'windows' ? raw.toLowerCase() : raw;
    if (DEBUGGING_SWITCHES.includes(name)) found.push(name);
  }
  return found;
}
