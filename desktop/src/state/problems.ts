// What each code from docs/TOOL-CONTRACT.md means to a person, in the page's own words, and the
// action that can succeed for that cause (the contract's last column). The shell sends codes;
// the tool's own text arrives only as `details`, which Copy details copies and nothing shows.
// Each sentence says what happened and, where a take was under way, what became of it. A code
// this page does not know gets the generic sentence and Copy details. A failure that happens
// again says so and offers a different step.

/** Everything a problem's buttons can do. The labels are in ACTION_LABEL. */
export type ActionId =
  | 'record'
  | 'refresh'
  | 'choose-folder'
  | 'open-settings'
  | 'use-default'
  | 'privacy'
  | 'show-take'
  | 'open-folder'
  | 'dismiss'
  | 'copy'
  | 'play'
  | 'trash'
  | 'retry-setting'
  | 'open-settings-file'
  | 'reload'
  | 'reset';

export const ACTION_LABEL: Record<ActionId, string> = {
  record: 'Try again',
  refresh: 'Try again',
  'choose-folder': 'Choose folder',
  'open-settings': 'Open settings',
  'use-default': 'Use the system default',
  privacy: 'Open privacy settings',
  'show-take': 'Show in folder',
  'open-folder': 'Open folder',
  dismiss: 'Dismiss',
  copy: 'Copy details',
  play: 'Try again',
  trash: 'Try again',
  'retry-setting': 'Try again',
  'open-settings-file': 'Open settings file',
  reload: 'Reload settings',
  reset: 'Start over with default settings',
};

/** Names a sentence may use. */
export type Context = {
  folder: string | null;
  mic: string | null;
  /** True when the audio recorded before the failure was kept. */
  kept: boolean;
};

export type Explained = {
  code: string;
  /** What happened, and what became of the take when one was under way. */
  text: string;
  primary: ActionId;
  secondary: ActionId[];
};

type Entry = {
  text: (c: Context) => string;
  primary: ActionId;
  secondary?: ActionId[];
  /** The different step offered when the same failure happens twice in a row. */
  again?: ActionId;
};

function folderName(c: Context): string {
  return (c.folder ? `“${c.folder}”` : 'the takes folder');
}
function kept(c: Context): string {
  return (c.kept ? ` The sound recorded before it stopped is kept in ${c.folder ?? 'the takes folder'}.` : ' Nothing was saved from this take.');
}

/** The recorder inside OneTake is missing, damaged or answered wrongly: one message for all of it. */
const TOOL_TEXT: string = 'OneTake couldn’t start recording. Reinstalling OneTake should fix it.';
/** The same, found when the app opened rather than when Record was pressed. */
const TOOL_TEXT_AT_LAUNCH: string = 'OneTake can’t record on this PC right now. Reinstalling OneTake should fix it.';
/** A crash or a stall can pass on a retry: no reinstall advice there. */
const TOOL_RETRY_TEXT: string = 'OneTake stopped responding while starting the take. Nothing was recorded.';
function tool(retry: boolean): Entry {
  return (retry ? { text: (): string => TOOL_RETRY_TEXT, primary: 'record', secondary: ['dismiss', 'copy'], again: 'dismiss' } : { text: (): string => TOOL_TEXT, primary: 'dismiss', secondary: ['copy'] });
}

const TABLE: Record<string, Entry> = {
  CONFIG_BROKEN: {
    text: (): string => 'The settings file can’t be read, so OneTake won’t record until it is fixed. Your takes and the file itself are untouched.',
    primary: 'open-settings-file',
    secondary: ['reload'],
  },
  CONFIG_UNWRITABLE: { text: (): string => 'That change couldn’t be saved, so the settings you had are still in use.', primary: 'retry-setting' },
  DESTINATION_UNSET: { text: (): string => 'No folder is chosen for takes yet, so nothing can be recorded.', primary: 'choose-folder' },
  DESTINATION_MISSING: { text: (c: Context): string => `The folder ${folderName(c)} can’t be found, so the next take has nowhere to go.`, primary: 'choose-folder' },
  DESTINATION_UNWRITABLE: { text: (c: Context): string => `OneTake isn’t allowed to save into ${folderName(c)}, so the next take can’t go there.`, primary: 'choose-folder' },
  SESSION_INVALID: { text: (): string => 'The take name in Settings can’t be used as a file name, so nothing can be recorded yet.', primary: 'open-settings' },
  TIMER_INVALID: { text: (): string => 'Use a number of seconds above 0 and up to 3600.', primary: 'record' },
  INPUT_NONE: { text: (): string => 'No microphone is connected.', primary: 'refresh', again: 'open-settings' },
  INPUT_PINNED_MISSING: { text: (c: Context): string => `${c.mic ? `“${c.mic}”` : 'The chosen microphone'} isn’t connected.`, primary: 'use-default', secondary: ['refresh'] },
  INPUT_CHANNEL_INVALID: { text: (): string => 'This microphone doesn’t have the channel chosen in Settings.', primary: 'open-settings' },
  INPUT_OPEN_FAILED: { text: (): string => 'Another app may have taken over the microphone. Close it and try again.', primary: 'record', again: 'open-settings' },
  INPUT_PERMISSION: { text: (): string => 'Windows isn’t letting desktop apps use the microphone.', primary: 'privacy', secondary: ['refresh'] },
  CAPTURE_INTERRUPTED: { text: (c: Context): string => `The microphone stopped during the take.${kept(c)}`, primary: 'show-take', secondary: ['dismiss'] },
  CAPTURE_OVERFLOW: {
    text: (c: Context): string => `The disk couldn’t keep up, so some of the take was lost.${c.kept ? ` What was recorded is kept in ${c.folder ?? 'the takes folder'}.` : ' Nothing was saved from this take.'}`,
    primary: 'show-take',
    secondary: ['dismiss'],
  },
  WRITE_FAILED: {
    text: (c: Context): string =>
      c.kept
        ? `The take stopped because it couldn’t be written. The disk may be full. What was recorded before that is kept as an incomplete take in ${c.folder ?? 'the takes folder'}.`
        : 'The take couldn’t be written. The disk may be full. Nothing was saved from this take.',
    primary: 'show-take',
    secondary: ['dismiss'],
  },
  PLAYBACK_FAILED: { text: (): string => 'The take couldn’t be played. It is still saved, untouched.', primary: 'play', again: 'show-take' },
  TAKE_MISSING: { text: (c: Context): string => `The take is no longer in ${folderName(c)}.`, primary: 'dismiss' },
  TRASH_FAILED: { text: (): string => 'The take couldn’t be moved to the Recycle Bin, so it is still in its folder.', primary: 'trash', again: 'show-take' },
  RECOVERY_FAILED: { text: (): string => 'A take a crash left unfinished couldn’t be recovered. It is left as it was.', primary: 'open-folder' },
  INTERNAL: { text: (): string => 'Something went wrong inside OneTake.', primary: 'dismiss', secondary: ['copy'] },
  TOOL_NOT_FOUND: tool(false),
  TOOL_INCOMPATIBLE: tool(false),
  TOOL_PROTOCOL: tool(false),
  USAGE: tool(false),
  TOOL_CRASHED: tool(true),
  TOOL_STALLED: tool(true),
};

const UNKNOWN: Entry = { text: (): string => 'Something went wrong inside OneTake.', primary: 'dismiss', secondary: ['copy'] };

/** The kept audio changes the step: with nothing kept, there is no take to show. */
function adjust(code: string, entry: Entry, c: Context): Entry {
  if (!c.kept && entry.primary === 'show-take' && code !== 'PLAYBACK_FAILED' && code !== 'TRASH_FAILED') return { ...entry, primary: 'open-folder' };
  return entry;
}

/** One order for every error's other buttons: the cause's own steps, then Dismiss, then Copy details (shown quietly). */
function ORDER(a: ActionId): 1 | 2 | 0 {
  return (a === 'dismiss' ? 1 : a === 'copy' ? 2 : 0);
}
function ordered(list: ActionId[]): ActionId[] {
  return [...list].sort((a: ActionId, b: ActionId): number => ORDER(a) - ORDER(b));
}

export function explain(code: string, context: Context, repeated: boolean = false): Explained {
  const entry: Entry = adjust(code, TABLE[code] ?? UNKNOWN, context);
  const text: string = entry.text(context);
  if (repeated && entry.again) {
    return { code, text: `It happened again. ${text}`, primary: entry.again, secondary: ordered([entry.primary, ...(entry.secondary ?? [])].filter((a: ActionId, i: number, all: ActionId[]): boolean => all.indexOf(a) === i && a !== entry.again)) };
  }
  return { code, text, primary: entry.primary, secondary: ordered(entry.secondary ?? []) };
}

/** When the app opens with the recorder broken, nothing can be dismissed: copying the details is the one thing left. */
export function launchExplain(code: string, context: Context): Explained {
  const e: Explained = explain(code, context);
  return isToolCode(code) ? { ...e, text: `${TOOL_TEXT_AT_LAUNCH} Copy details and send them to whoever looks after this PC.`, primary: 'copy', secondary: [] } : e;
}

export function isToolCode(code: string): boolean {
  return code.startsWith('TOOL_') || code === 'USAGE';
}
