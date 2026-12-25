// The application menu, the Dock menu and the path a command takes from
// outside the page into it.
//
// The behaviour lives in @uppercut-labs/electron-command-menu: building the menus from
// the one shortcut table, sending a chosen item's id to the page on `app:menu-command`
// (the page runs it through its command registry), dimming items the page reports it
// cannot run on `app:menu-state`, ignoring an item fired by its key while the page had
// keyboard focus (the page's own shortcut table has already handled that key), and
// running a text field's own undo and redo for commands named 'undo' and 'redo'. This
// file holds only what is the app's: the menus themselves. The kit is bundled into
// dist/electron/main.mjs (scripts/build-electron.ts).
//
// macOS has a menu bar that must hold every command; Windows and Linux get no
// menu at all (a menu there would draw a bar inside the window). Which of the
// two applies comes from platform.ts.
import { createCommandMenu, toAccelerator } from '@uppercut-labs/electron-command-menu';
import type { AppLike, CommandMenu, InstallOptions, MenuDescription, TemplateContext, TemplateEntry } from '@uppercut-labs/electron-command-menu';
import type { App } from 'electron';
import shortcuts from '../shortcuts.json' with { type: 'json' };
import type { Facts } from './platform.ts';

/** The one shortcut table (shortcuts.json). */
const TABLE: Record<string, { key: string; mod?: boolean; shift?: boolean; alt?: boolean } | null> = shortcuts.commands;
/** Each command's key in Electron's accelerator form for macOS, the only system with a menu bar. */
export const KEYS: Record<string, string> = Object.fromEntries(
  Object.entries(TABLE).flatMap(([id, chord]: [string, { key: string; mod?: boolean; shift?: boolean; alt?: boolean } | null]): [string, string] | readonly [string, string][] => {
    const accelerator: string | null = toAccelerator(chord, 'macos');
    return accelerator ? [[id, accelerator]] : [];
  }),
);
/** Commands that make sense with no window open: the window is reopened first. */
const WITHOUT_WINDOW: string[] = ['about'];
export const CHANNELS: { command: string; state: string } = { command: 'app:menu-command', state: 'app:menu-state' };
const SEPARATOR: TemplateEntry = { type: 'separator' };

/**
 * The macOS menu bar. Order and contents follow Apple's guidelines: app menu, File, Edit, View, the app's own menus, Window, Help. Items made with
 * `item` are the app's commands; items with `role` are the system's and never pass through
 * the page. measure/shell-check.ts fails if a
 * command in shortcuts.json is missing here or the other way round.
 */
function appTemplate({ productName, item }: TemplateContext): TemplateEntry[] {
  return [
    {
      label: productName,
      submenu: [item('about', `About ${productName}`), SEPARATOR, item('settings', 'Settings…'), SEPARATOR, { role: 'services' }, SEPARATOR, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, SEPARATOR, { role: 'quit' }],
    },
    {
      label: 'File',
      submenu: [item('record', 'Record'), item('stop', 'Stop'), item('next', 'Next Take'), item('review', 'Review Take'), item('delete-take', 'Move Take to Trash'), SEPARATOR, item('open-folder', 'Open Takes Folder'), item('choose-folder', 'Change Folder…'), SEPARATOR, item('open-settings-file', 'Open Settings File'), item('reload-settings', 'Reload Settings'), SEPARATOR, item('download-models', 'Download Speech Models'), SEPARATOR, { role: 'close' }],
    },
    {
      label: 'Edit',
      submenu: [{ role: 'undo' }, { role: 'redo' }, SEPARATOR, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'delete' }, { role: 'selectAll' }, SEPARATOR, item('clear-cue', 'Clear Cue')],
    },
    {
      label: 'View',
      submenu: [item('focus-cue', 'Go to Cue'), item('toggle-timer', 'Timer'), SEPARATOR, item('toggle-theme', 'Switch Between Light and Dark'), SEPARATOR, { role: 'togglefullscreen' }],
    },
    { role: 'windowMenu' },
    { role: 'help', submenu: [item('command-palette', 'All Actions…')] },
  ];
}

/** The Dock menu on macOS: what a person starts from the Dock. The Dock adds windows, Hide and Quit itself. */
function dockAppTemplate({ item }: Pick<TemplateContext, 'item'>): TemplateEntry[] {
  return [item('record', 'Record')];
}

const menu: CommandMenu = createCommandMenu({
  commands: TABLE,
  template: appTemplate,
  dockTemplate: dockAppTemplate,
  workWithoutWindow: WITHOUT_WINDOW,
  channels: CHANNELS,
});

/** The menus as plain data with macOS accelerators, for measure/shell-check.ts. */
function plainItem(command: string, label: string, extra: Partial<TemplateEntry> = {}): TemplateEntry {
  return { command, label, ...(KEYS[command] ? { accelerator: KEYS[command] } : {}), ...extra };
}
export function template(productName: string): TemplateEntry[] {
  return appTemplate({ productName, item: plainItem });
}
export function dockTemplate(): TemplateEntry[] {
  return dockAppTemplate({ item: plainItem });
}

/**
 * Set up the menu for this system. Call once, after the app is ready.
 * `facts` comes from platform.ts; `trusted(event)` is main.ts's check that an IPC
 * message came from the app's own page.
 */
export function install({ app, facts, ...options }: Omit<InstallOptions, 'app' | 'menuBar' | 'dockMenu' | 'platform'> & { app: App; facts: Pick<Facts, 'menuBar' | 'dockMenu'> }): void {
  // The kit's AppLike declares `dock?: … | null` without `| undefined`, so under
  // exactOptionalPropertyTypes Electron's App (`dock: Dock | undefined`) does not match it,
  // though the kit handles a missing Dock the same either way.
  const kitApp: AppLike = app as AppLike;
  menu.install({ ...options, app: kitApp, menuBar: facts.menuBar, dockMenu: facts.dockMenu, platform: 'macos' });
}

export const WORK_WITHOUT_WINDOW: ReadonlySet<string> = new Set(WITHOUT_WINDOW);
export function send(command: string): Promise<boolean> {
  return menu.send(command);
}
export function setState(state: unknown): void {
  menu.setState(state);
}
export function windowChanged(): void {
  menu.windowChanged();
}
export function describe(): MenuDescription | null {
  return menu.describe();
}
