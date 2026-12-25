// Checks the shell's rules without starting the app. Run with: pnpm shell:check
// scripts/lib/launch.ts runs it (after building the main process) before every launch, so a
// failure here means no window opens. The rules read the main process's TypeScript sources in
// electron/ by file name and pattern, and the bundle built from them in dist/electron/.
//
//   1. Only electron/platform.ts asks which system this is.
//   2. The macOS menu carries every command in shortcuts.json with the same keys,
//      and nothing that is not there.
//   3. No key the shell takes for itself is a key the page's table uses, on any system.
//   4. Traffic lights are centred for the bar heights the system itself uses and for this app's.
//   5. Focus: every call in the main process that can show, raise, activate or focus a window,
//      or open a dialog (which takes focus), is one of the reviewed places below, each of which
//      honours --no-activate. A new one fails this check until it is reviewed and listed.
//   6. Every main-process source parses (scripts/lib/syntax.ts), and so does each built file in
//      dist/electron/, whose first statement is the no-dialog handler (electron/no-dialog.ts):
//      Electron answers a file that does not load with a modal error box, which takes focus.
//   7. Scripts start the app only through scripts/lib/launch.ts (absolute paths, the build and
//      this check first, --no-activate, a throwaway data folder, a time limit).
//      measure/shell-evidence.ts keeps its own launch under the same rules; measure/run.py is
//      Windows-only (PresentMon).
//   8. No script reaches the running app through a second instance (see the rule below).
//   9. The network service runs in the main process only while the page makes no network request.
//  10. The secure desktop boundary (see the rule below).
//  11. The packaged app leaves out the development-only test instrumentation.
//  12. Message boxes follow the system: every showMessageBox call sets
//      defaultId, cancelId and noLink, and a question with more than one button takes its order
//      from platform.questionButtons, which puts Cancel where the system does and makes it the
//      default.
//  13. No browser context menu: every window replaces it with the native
//      editing menu, built from roles only, and the page handles no context menu of its own.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { root } from '../scripts/lib/root.ts';

const read = (file: string) => readFileSync(join(root, file), 'utf8');
const problems: string[] = [];
const ok = (condition: unknown, message: string): void => {
  if (!condition) problems.push(message);
};

const mainFiles = [
  ...readdirSync(join(root, 'electron')).filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts')),
  ...readdirSync(join(root, 'electron', 'tool'))
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
    .map((f) => `tool/${f}`),
];
ok(mainFiles.includes('main.ts') && mainFiles.includes('platform.ts') && mainFiles.length >= 15, `could not list the main-process sources (found ${mainFiles.length})`);

// 6 first: a file that does not parse makes the rest meaningless. `node --check` alone passes a
// broken ES-module .ts file, so scripts/lib/syntax.ts strips the types first.
{
  const result = spawnSync(process.execPath, ['--no-warnings', join(root, 'scripts', 'lib', 'syntax.ts'), ...mainFiles.map((f) => join(root, 'electron', f))], { encoding: 'utf8' });
  for (const line of result.stdout.split('\n').filter(Boolean)) ok(false, `${line} (does not parse)`);
  ok(result.status === 0 || result.stdout.trim(), `could not check that the main-process sources parse: ${result.stderr.split('\n')[0]}`);
}
// The built files, when there are any (scripts/lib/launch.ts builds them before it runs this).
const BUILT = ['main.mjs', 'preload.cjs', 'qa.mjs'];
const built = BUILT.filter((f) => existsSync(join(root, 'dist', 'electron', f)));
for (const file of built) {
  const result = spawnSync(process.execPath, ['--check', join(root, 'dist', 'electron', file)], { encoding: 'utf8' });
  ok(result.status === 0, `dist/electron/${file} does not parse: ${result.stderr.split('\n').slice(0, 5).join(' ')}`);
}
if (built.includes('main.mjs')) {
  // In an ES module every import is evaluated before the importing file's own code, so the
  // handler is only first if electron/no-dialog.ts is main.ts's first import: in the bundle,
  // its statement comes before any other module's code.
  const lines = read('dist/electron/main.mjs').split('\n');
  const handler = lines.findIndex((line) => /process\.on\(\s*["']uncaughtException["']/.test(line));
  const firstCode = lines.findIndex((line) => /^(const|let|var|function|async function|class|if|for|while|try|\w+(\.\w+)*\()/.test(line) && !/^var __/.test(line) && !/uncaughtException/.test(line));
  ok(handler !== -1 && (firstCode === -1 || handler < firstCode), `dist/electron/main.mjs does not install the no-dialog handler before other code (handler at line ${handler + 1}, other code at line ${firstCode + 1}); electron/no-dialog.ts must be main.ts's first import`);
}

// 1. One place asks about the system. The adapter's plain-Node modules (electron/tool/*.ts
// other than index.ts) take the system as an argument so the tests can play any system;
// their default is the one exception. index.ts, which touches Electron, is held to the rule.
for (const file of [...mainFiles.filter((f) => !f.startsWith('tool/')), 'tool/index.ts']) {
  if (file === 'platform.ts') continue;
  const hits = read(join('electron', file))
    .split('\n')
    .filter((line) => /process\.platform|os\.platform\(\)|os\.type\(\)/.test(line) && !/^\s*\/\//.test(line));
  ok(hits.length === 0, `electron/${file} asks which system this is (${hits.length} place${hits.length === 1 ? '' : 's'}); only platform.ts may`);
}

// 5. Focus. Each entry: a file, a piece of the line, and why it never takes focus under --no-activate.
const FOCUS_ALLOWED = [
  { file: 'window.ts', line: 'platform.show(win, app, inactive)', why: 'the first show: showInactive when the launch asked for no focus' },
  { file: 'shell.ts', line: 'platform.show(win, app, true)', why: 'a control request, or a second launch with --no-activate: showInactive, which also brings back a minimized window without activating it' },
  { file: 'shell.ts', line: 'if (win.isMinimized()) win.restore();', why: 'showWindow, only on the branch for a launch that did not ask for no focus' },
  { file: 'shell.ts', line: 'win.show();', why: 'showWindow, only on the branch for a launch that did not ask for no focus' },
  { file: 'shell.ts', line: 'win.focus();', why: 'showWindow, only on the branch for a launch that did not ask for no focus' },
  { file: 'shell.ts', line: '&& !quiet()) win.restore()', why: 'macOS open-file: restores a window put in the Dock only when the last launch did not ask for no focus' },
  { file: 'shell.ts', line: 'platform.show(win, app, quiet())', why: "macOS activate: follows the last launch's request" },
  { file: 'tool/index.ts', line: 'dialog.showOpenDialog(', why: "the folder dialog, opened only by the person's Change folder in the page (chooseFolder); no script or quiet launch reaches it" },
  { file: 'tool/index.ts', line: 'dialog.showMessageBox(', why: 'the quit question while a job runs; confirmQuitDuringJob answers a quiet request without it' },
  { file: 'window.ts', line: 'if (maximizeAfterReveal) win.maximize();', why: 'restores a window saved maximized; maximizeAfterReveal is false for a launch that asked for no focus on Windows, the one system where maximizing activates' },
  { file: 'window.ts', line: '.showMessageBox(win,', why: 'the crash-loop notice, inside `if (!inactive)`: a launch that asked for no focus is never shown it' },
];
const FOCUS_CALL = /\.(show|focus|restore|maximize|moveTop|showInactive|blurWebView|setAlwaysOnTop)\(|show(Open|Save)Dialog|showMessageBox|showErrorBox|app\.focus\(|activateIgnoringOtherApps/;
for (const file of mainFiles) {
  read(join('electron', file))
    .split('\n')
    .forEach((text, i) => {
      if (/^\s*(\/\/|\*)/.test(text) || !FOCUS_CALL.test(text)) return;
      const allowed = FOCUS_ALLOWED.find((a) => a.file === file && text.includes(a.line));
      ok(allowed, `electron/${file}:${i + 1} can take focus and is not a reviewed place: ${text.trim()} (see FOCUS_ALLOWED in measure/shell-check.ts)`);
    });
}

// 2. The menu against the shortcut table.
interface Chord {
  key: string;
  mod?: boolean;
  shift?: boolean;
  alt?: boolean;
}
interface MenuEntry {
  command?: string;
  accelerator?: string;
  submenu?: MenuEntry[];
}
const table = (JSON.parse(read('shortcuts.json')) as { commands: Record<string, Chord | null> }).commands;
const ids = Object.keys(table);
const menu = (await import(pathToFileURL(join(root, 'electron', 'menu.ts')).href)) as typeof import('../electron/menu.ts');
const inMenu = new Map<string, (string | null)[]>();
const walk = (entries: MenuEntry[]) => {
  for (const entry of entries) {
    if (entry.submenu) walk(entry.submenu);
    if (entry.command) {
      const seen = inMenu.get(entry.command) ?? [];
      seen.push(entry.accelerator ?? null);
      inMenu.set(entry.command, seen);
    }
  }
};
walk(menu.template('App'));
for (const id of ids) ok(inMenu.has(id), `command "${id}" is in shortcuts.json but not in the macOS menu`);
for (const id of inMenu.keys()) ok(ids.includes(id), `the macOS menu has "${id}", which is not a command in shortcuts.json`);
for (const entry of menu.dockTemplate()) ok(entry.command !== undefined && ids.includes(entry.command), `the Dock menu has "${entry.command}", which is not a command in shortcuts.json`);
for (const [id, accelerators] of inMenu) {
  for (const a of accelerators) ok(a === (menu.KEYS[id] ?? null), `the macOS menu shows ${a} for "${id}" but the table gives ${menu.KEYS[id] ?? 'none'}`);
}

// 3. Keys the shell takes for itself against every key the page's table uses.
const normal = (keys: string) =>
  keys
    .split('+')
    .map((p) => (p.length === 1 ? p.toUpperCase() : p))
    .sort()
    .join('+');
const pageKeys = new Set<string>();
for (const chord of Object.values(table)) {
  if (!chord) continue;
  const key = chord.key.length === 1 ? chord.key.toUpperCase() : chord.key;
  pageKeys.add(normal([...(chord.mod ? ['Control'] : []), ...(chord.shift ? ['Shift'] : []), ...(chord.alt ? ['Alt'] : []), key].join('+')));
  pageKeys.add(normal([...(chord.mod ? ['Command'] : []), ...(chord.shift ? ['Shift'] : []), ...(chord.alt ? ['Alt'] : []), key].join('+')));
}
// The facts for all three systems, read from the source: this script runs on one of them.
const shellKeys = [...read('electron/platform.ts').matchAll(/keys: '([^']+)', does: '([^']+)'/g)].map((m) => ({ keys: m[1] ?? '', does: m[2] ?? '' }));
ok(shellKeys.length >= 6, 'could not read the shell keys from electron/platform.ts');
for (const { keys, does } of shellKeys) ok(!pageKeys.has(normal(keys.replace('Option', 'Alt'))), `the shell takes ${keys} (${does}), which the page's shortcut table also uses`);
for (const keys of ['Command+Q', 'Command+W', 'Command+M', 'Command+H', 'Command+X', 'Command+C', 'Command+V', 'Command+A', 'Command+Z', 'Command+Shift+Z']) {
  ok(!pageKeys.has(normal(keys)), `the macOS menu's system roles take ${keys}, which the page's shortcut table also uses`);
}

// 4. Traffic lights.
const platform = (await import(pathToFileURL(join(root, 'electron', 'platform.ts')).href)) as typeof import('../electron/platform.ts');
const config = JSON.parse(read('app.config.json')) as { titleBarHeight: number; macTitleBarHeight?: number };
for (const [bar, want] of [
  [32, { x: 9, y: 9 }],
  [40, { x: 12, y: 13 }],
  [52, { x: 19, y: 19 }],
] as const) {
  const got = platform.trafficLights(bar);
  ok(got.x === want.x && got.y === want.y, `traffic lights for a ${bar} pt bar are at (${got.x}, ${got.y}), the system's are at (${want.x}, ${want.y})`);
}
for (const bar of new Set([config.titleBarHeight, config.macTitleBarHeight ?? config.titleBarHeight])) {
  const got = platform.trafficLights(bar);
  ok(Math.abs(got.y + 7 - bar / 2) <= 0.5, `traffic lights are not centred in this app's ${bar} pt bar: top at ${got.y}`);
}

// 7. Launches go through scripts/lib/launch.ts.
const LAUNCH_OWNERS = new Set(['scripts/lib/launch.ts', 'measure/shell-evidence.ts', 'measure/shell-check.ts']);
for (const dir of ['qa', 'measure', 'scripts']) {
  for (const file of readdirSync(join(root, dir)).filter((f) => /\.(mjs|cjs|js|ts)$/.test(f))) {
    const rel = `${dir}/${file}`;
    if (LAUNCH_OWNERS.has(rel)) continue;
    const text = read(rel);
    ok(!/require\(['"]electron['"]\)|from\s*['"]electron['"]|['"]electron['"],\s*['"]dist['"]|electron\.exe/.test(text), `${rel} starts Electron itself; use launchDev from scripts/lib/launch.ts`);
  }
}

// 8. No script reaches the running app through a second instance. A second instance is let in
// by Chromium's process singleton, which on Windows hands the running app the right to take the
// foreground before any of the app's code runs (electron/control.ts). So: (a) in main.ts the
// single-instance lock is asked for only inside start(), and a command launch never calls
// start(); (b) every flag that acts on the running app is a command flag in control.ts;
// (c) no script starts the app's executable with a command flag on the same line: commands go
// through the control channel (ask() in scripts/lib/launch.ts, control.send, scripts/control.ts
// and the scripts/control.cjs built from it, scripts/control.ps1).
let scriptCount = 0;
{
  const control = (await import(pathToFileURL(join(root, 'electron', 'control.ts')).href)) as typeof import('../electron/control.ts');
  const code = read('electron/main.ts')
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
  const locks = [...code.matchAll(/requestSingleInstanceLock\(/g)].length;
  const startAt = code.indexOf('function start(');
  const startBody = startAt === -1 ? '' : code.slice(startAt, code.indexOf('\n}\n', startAt));
  ok(locks === 1 && startBody.includes('requestSingleInstanceLock('), `electron/main.ts must ask for the single-instance lock exactly once, inside start() (found ${locks})`);
  const commandBranch = code.match(/if \(launchKind === 'command'\) \{([^}]*)\}/);
  ok(commandBranch && !/start\(\)/.test(commandBranch[1] ?? '') && /forward\(/.test(commandBranch[1] ?? ''), 'electron/main.ts: a command launch must be forwarded through the channel and must never call start()');
  const firstUse = code.indexOf("launchKind === 'command'");
  ok(firstUse !== -1 && code.indexOf('start();', firstUse) > firstUse, 'electron/main.ts: start() is called only after the command branch');
  // (b) The flags the shell acts on, read from the source, are all command flags.
  const acted = new Set<string>();
  for (const file of ['electron/main.ts', 'electron/shell.ts']) {
    for (const m of read(file).matchAll(/\b(?:arg|has)\('([a-z-]+)', argv\)/g)) if (m[1]) acted.add(m[1]);
  }
  ok(acted.size >= 8, `could not read the flags the shell acts on (found ${acted.size})`);
  for (const name of acted) {
    if (name === 'no-activate' || control.PERSON_FLAGS.includes(name)) continue;
    ok(control.isCommandFlag(`--${name}`) || control.isCommandFlag(`--${name}=x`), `--${name} acts on the running app but is not a command flag in electron/control.ts`);
  }
  // A second launch acts only on the person's flags and files: the handler filters its argv first.
  ok(/app\.on\('second-instance',[^\n]*\n(?:[^\n]*\n){0,3}?\s*const person: string\[\] = personLaunch\(argv\);/.test(read('electron/shell.ts')), "electron/shell.ts: the second-instance handler must pass its argv through personLaunch (electron/control.ts) before acting on it");
  // (c) Scripts, in every folder that holds them.
  const scriptFiles: string[] = [];
  const walkDir = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!['out', 'evidence', 'data', 'node_modules'].includes(entry.name)) walkDir(rel);
      } else if (/\.(mjs|cjs|js|ts|ps1|sh)$/.test(entry.name)) scriptFiles.push(rel);
    }
  };
  for (const dir of ['measure', 'qa', 'scripts', 'test']) walkDir(dir);
  scriptCount = scriptFiles.length;
  const startsApp = /spawn(Sync)?\((electron|electronBinary\(\))|execFile(Sync)?\(electron|Start-Process -FilePath \$exe|"\$electron"|"\$BIN" "\$@"/;
  const commandLiteral = new RegExp(`--(${control.COMMAND_FLAGS.map((f) => f.replace('=', '')).join('|')})\\b`);
  for (const file of scriptFiles) {
    if (file === 'measure/focus-experiment.ts') continue; // --via exe starts the executable with commands on purpose, to prove it forwards them
    read(file)
      .split('\n')
      .forEach((text, i) => {
        if (startsApp.test(text) && commandLiteral.test(text)) ok(false, `${file}:${i + 1} starts the app's executable with a command: send it through the control channel instead: ${text.trim()}`);
      });
  }
  ok(scriptFiles.length > 20 && scriptFiles.includes('scripts/lib/launch.ts'), 'could not list the scripts');
}

// 9. The network service in the main process (NETWORK_SERVICE_IN_PROCESS in main.ts) is only for
// a page that makes no network request: the page's Content-Security-Policy must say connect-src 'none'.
{
  const mainSource = read('electron/main.ts');
  const inProcess = /const NETWORK_SERVICE_IN_PROCESS(?:: boolean)? = true;/.test(mainSource);
  const csp = mainSource.match(/'Content-Security-Policy',\s*"([^"]+)"/)?.[1] ?? '';
  ok(csp, 'could not read the Content-Security-Policy from electron/main.ts');
  if (inProcess) ok(/connect-src 'none'/.test(csp), "electron/main.ts runs the network service in the main process, but the page's Content-Security-Policy allows network requests: set NETWORK_SERVICE_IN_PROCESS to false or keep connect-src 'none'");
}

// 10. The secure desktop boundary, read from the source.
//   (a) Every BrowserWindow keeps isolation, the sandbox and web security, turns the spellchecker
//       off, and turns on nothing that loosens them.
//   (b) electron/boundary.ts is installed inside whenReady before the first window: permissions
//       denied but its allow-list, no navigation away, no new windows, no <webview>, no
//       spellchecker.
//   (c) The page's Content-Security-Policy allows no eval, no plugins, no base or form targets.
//   (d) Every IPC listener checks its sender: ipcMain.handle only through handle() in main.ts
//       (which checks), every ipcMain.on body calls trusted(event).
//   (e) Packaging flips the fuses in scripts/lib/fuses.ts, and they close the Node.js doors.
let ipcListeners = 0;
{
  const strip = (s: string) =>
    s
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*)/.test(line))
      .join('\n');
  const sources: Record<string, string> = Object.fromEntries(mainFiles.map((f) => [f, strip(read(join('electron', f)))]));
  // (a)
  const windows = Object.entries(sources).flatMap(([f, s]) => [...s.matchAll(/new BrowserWindow\(/g)].map((m) => [f, s.slice(m.index, m.index + 2500)] as const));
  ok(windows.length >= 1, 'could not find the BrowserWindow in the main process');
  for (const [f, body] of windows) {
    const prefs = body.match(/webPreferences:\s*\{([^}]*)\}/)?.[1] ?? '';
    for (const [key, value] of [
      ['contextIsolation', 'true'],
      ['sandbox', 'true'],
      ['nodeIntegration', 'false'],
      ['webSecurity', 'true'],
      // On Windows and Linux the spellchecker downloads its dictionaries from a Google server.
      ['spellcheck', 'false'],
    ]) {
      ok(new RegExp(`\\b${key}:\\s*${value}\\b`).test(prefs), `electron/${f}: a BrowserWindow's webPreferences must set ${key}: ${value}`);
    }
    for (const loose of ['allowRunningInsecureContent', 'experimentalFeatures', 'webviewTag', 'nodeIntegrationInWorker', 'nodeIntegrationInSubFrames', 'enableBlinkFeatures']) {
      ok(!new RegExp(`\\b${loose}\\b`).test(prefs), `electron/${f}: a BrowserWindow sets ${loose}, which loosens the boundary`);
    }
  }
  for (const [f, s] of Object.entries(sources)) {
    ok(!/\bnew BrowserView\(|\bnew WebContentsView\(|<webview|\bwebviewTag\b/.test(s) || f === 'boundary.ts', `electron/${f} creates another web view; give it the same preferences and review this rule`);
  }
  // (b)
  const main = sources['main.ts'] ?? '';
  const ready = main.indexOf('app.whenReady().then(');
  const installAt = main.indexOf('boundary.install(', ready);
  const firstWindow = main.indexOf('createWindow()', ready);
  ok(ready !== -1 && installAt > ready && installAt < firstWindow, 'electron/main.ts must call boundary.install(...) inside whenReady, before the first createWindow()');
  const boundarySource = sources['boundary.ts'] ?? '';
  for (const piece of ['setPermissionRequestHandler(', 'setPermissionCheckHandler(', 'setDevicePermissionHandler(', "'web-contents-created'", "'will-navigate'", "'will-attach-webview'", "action: 'deny'", 'setSpellCheckerEnabled(false)']) {
    ok(boundarySource.includes(piece), `electron/boundary.ts no longer has ${piece}`);
  }
  ok(/^app\.commandLine\.appendSwitch\('no-proxy-server'\);$/m.test(main), "electron/main.ts must turn the proxy lookup off with appendSwitch('no-proxy-server'): without it Chromium asks the network for a proxy at every launch");
  // (c)
  const csp = read('electron/main.ts').match(/'Content-Security-Policy',\s*"([^"]+)"/)?.[1] ?? '';
  for (const need of ["object-src 'none'", "base-uri 'none'", "form-action 'none'", "default-src 'self'"]) ok(csp.includes(need), `the page's Content-Security-Policy lacks ${need}`);
  ok(!/unsafe-eval|wasm-unsafe-eval|\*/.test(csp), "the page's Content-Security-Policy allows eval or a wildcard source");
  ok(!/script-src[^;]*'unsafe-inline'/.test(csp), "the page's Content-Security-Policy allows any inline script: list the theme script's hash instead");
  // (d) ipcMain.handle only inside main.ts's own handle(), the function that checks the sender:
  // the nearest declaration before the call must be `handle`.
  for (const [f, s] of Object.entries(sources)) {
    for (const m of s.matchAll(/ipcMain\.(handle|handleOnce)\(/g)) {
      ipcListeners += 1;
      const enclosing = s.slice(Math.max(s.lastIndexOf('\nconst ', m.index), s.lastIndexOf('\nfunction ', m.index)) + 1, m.index);
      ok(f === 'main.ts' && /^(const handle\b|function handle\()/.test(enclosing) && /if \(!trusted\(event\)\) throw/.test(s.slice(m.index, m.index + 300)), `electron/${f}: ipcMain.${m[1]} outside main.ts's handle(), which checks the sender; use the handle passed to registerIpc`);
    }
    for (const m of s.matchAll(/ipcMain\.(on|once)\(\s*'[^']+',\s*\(([^)]*)\)(?::\s*[\w.]+)?\s*=>\s*\{/g)) {
      ipcListeners += 1;
      // The listener's own body: up to its closing "});" (never into the next listener).
      const end = s.indexOf('\n  });', m.index);
      const body = s.slice(m.index, end === -1 ? m.index + 600 : end);
      ok(/trusted\(\s*(event|e|_event)\s*\)/.test(body), `electron/${f}: an ipcMain.${m[1]} listener does not call trusted(event) first: ${body.split('\n')[0]?.trim()}`);
    }
  }
  ok(ipcListeners >= 3, `could not find the IPC listeners (found ${ipcListeners})`);
  // (e)
  const packaging = read('scripts/package.ts');
  ok(/from '\.\/lib\/fuses\.ts'/.test(packaging) && /flipFuses\(/.test(packaging), 'scripts/package.ts must flip the fuses from scripts/lib/fuses.ts');
  const fuseConfig = read('scripts/lib/fuses.ts');
  for (const closed of ['EnableNodeOptionsEnvironmentVariable', 'EnableNodeCliInspectArguments']) {
    ok(new RegExp(`\\[FuseV1Options\\.${closed}\\]:\\s*false`).test(fuseConfig), `scripts/lib/fuses.ts must set ${closed} to false`);
  }
  // RunAsNode off, or on with a recorded reason of real length.
  const runAsNodeOn = /\[FuseV1Options\.RunAsNode\]:\s*true/.test(fuseConfig);
  ok(runAsNodeOn || /\[FuseV1Options\.RunAsNode\]:\s*false/.test(fuseConfig), 'scripts/lib/fuses.ts must set RunAsNode explicitly');
  if (runAsNodeOn) ok((fuseConfig.match(/RUN_AS_NODE_REASON(?:: string)? =\s*'(\\'|[^'])+'/)?.[0]?.length ?? 0) > 120, 'scripts/lib/fuses.ts leaves RunAsNode on without a RUN_AS_NODE_REASON');
  ok(/\[FuseV1Options\.OnlyLoadAppFromAsar\]:\s*true/.test(fuseConfig), 'scripts/lib/fuses.ts must set OnlyLoadAppFromAsar to true');
}

// 11. The test instrumentation (electron/qa.ts, built to dist/electron/qa.mjs) is development-only:
// the main bundle never imports it by name, and packaging leaves it out.
{
  const packaging = read('scripts/package.ts');
  ok(/DEVELOPMENT_ONLY(?:: string\[\])? = \[[^\]]*'\/dist\/electron\/qa\.mjs'/.test(packaging) && /if \(DEVELOPMENT_ONLY\.includes\(file\)\) return true;/.test(packaging), 'scripts/package.ts must leave dist/electron/qa.mjs out of the package');
  const mainSource = read('electron/main.ts');
  // And the bundle holds none of it: a string only electron/qa.ts has.
  if (built.includes('main.mjs')) ok(!read('dist/electron/main.mjs').includes('must survive the process being terminated'), 'dist/electron/main.mjs contains the test instrumentation (electron/qa.ts); load it by a computed path');
  ok(!/import\s*\(\s*['"][^'"]*qa(\.ts|\.mjs)?['"]\s*\)|(from|import)\s*['"][^'"]*\/qa(\.ts|\.mjs)?['"]/.test(mainSource.replace(/typeof import\('\.\/qa\.ts'\)/g, '')), "electron/main.ts imports qa by name, which bundles it into the app; load dist/electron/qa.mjs by a computed path");
  ok(/if \(!app\.isPackaged && process\.argv\.some\(\(a(?:: string)?\)(?:: boolean)? => a\.startsWith\('--qa-'\)\)\)/.test(mainSource), 'electron/main.ts must load the test instrumentation only in an unpackaged app with a --qa-* flag');
}

// 12. Message boxes: defaults, cancel and button order.
/** The text from an opening bracket at `at` to its match, skipping quoted strings. */
function balanced(text: string, at: number): string {
  const open = text[at];
  const close = open === '(' ? ')' : open === '{' ? '}' : ']';
  let depth = 0;
  let quote: string | null = null;
  for (let i = at; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return text.slice(at, i + 1);
    }
  }
  return text.slice(at);
}
let messageBoxes = 0;
{
  for (const file of mainFiles) {
    const code = read(join('electron', file))
      .split('\n')
      .map((line) => (/^\s*(\/\/|\*)/.test(line) ? '' : line))
      .join('\n');
    for (const m of code.matchAll(/\bshowMessageBox(Sync)?\(/g)) {
      messageBoxes += 1;
      const where = `electron/${file}:${code.slice(0, m.index).split('\n').length}`;
      const args = balanced(code, (m.index ?? 0) + m[0].length - 1).slice(1, -1);
      // The options are the last argument: an object literal, or a name bound to one in this file.
      const named = args.match(/(?:^|,)\s*(\w+)\s*$/)?.[1];
      let options = '';
      if (named) {
        const bound = code.search(new RegExp(`const ${named}(?::[^=]+)?\\s*=\\s*\\{`));
        options = bound === -1 ? '' : balanced(code, code.indexOf('{', bound));
      } else {
        const literal = args.search(/\{\s*(type|message|buttons|title)\b/);
        options = literal === -1 ? '' : balanced(args, literal);
      }
      ok(options, `${where}: could not read the options of a message box; pass an object literal or a const bound to one`);
      if (!options) continue;
      const spreads = [...options.matchAll(/\.\.\.(\w+)/g)].map((x) => x[1] ?? '');
      const ordered = spreads.some((name) => new RegExp(`const ${name}(?::[^=]+)?\\s*=\\s*questionButtons\\(`).test(code));
      ok(ordered || (/\bdefaultId\s*:/.test(options) && /\bcancelId\s*:/.test(options)), `${where}: a message box must set defaultId and cancelId (Enter and Escape), or take them from platform.questionButtons`);
      ok(/\bnoLink\s*:\s*true\b/.test(options), `${where}: a message box must set noLink: true (on Windows its buttons are otherwise drawn as command links)`);
      const literalButtons = options.match(/\bbuttons\s*:\s*\[([^\]]*)\]/)?.[1];
      const count = literalButtons === undefined ? 0 : literalButtons.split(',').filter((b) => b.trim()).length;
      ok(count <= 1, `${where}: a message box with ${count} literal buttons; take their order, default and cancel from platform.questionButtons`);
    }
  }
  ok(messageBoxes >= 2, `could not find the message boxes (found ${messageBoxes})`);
  // The order itself, on every system: the safe answer is the default and the cancel, and sits where
  // the system puts Cancel (Windows and macOS: buttons[1], right of OK on Windows and left of the
  // action on macOS, where Electron lays buttons out from the right; Linux: first, left of the action).
  for (const system of ['windows', 'macos', 'linux'] as const) {
    const q = platform.questionButtons(system, { action: 'Do it', cancel: 'Cancel' });
    ok(q.buttons.length === 2 && q.buttons[q.cancelId] === 'Cancel' && q.defaultId === q.cancelId, `platform.questionButtons(${system}): the default and cancel must both be the cancel button (${JSON.stringify(q)})`);
    const cancelAt = system === 'linux' ? 0 : 1;
    ok(q.buttons.indexOf('Cancel') === cancelAt, `platform.questionButtons(${system}): Cancel is button ${q.buttons.indexOf('Cancel')}, where the system puts it is ${cancelAt} (${JSON.stringify(q.buttons)})`);
  }
}

// 13. No browser context menu.
let contextMenus = 0;
{
  for (const file of mainFiles) {
    const code = read(join('electron', file));
    if (!/\bnew BrowserWindow\(/.test(code)) continue;
    const at = code.indexOf("webContents.on('context-menu'");
    ok(at !== -1, `electron/${file} creates a window with no context-menu handler; give it the native editing menu`);
    if (at === -1) continue;
    contextMenus += 1;
    const body = balanced(code, code.indexOf('(', at));
    ok(/Menu\.buildFromTemplate\(/.test(body) && /\.popup\(\s*\{\s*window:/.test(body), `electron/${file}: the context-menu handler must pop up a native Menu over the window`);
    const items = [...body.matchAll(/\{\s*(role|type|label|click)\s*:/g)].map((x) => x[1]);
    ok(items.length > 0 && items.every((k) => k === 'role' || k === 'type'), `electron/${file}: the context menu must be built from roles (cut, copy, paste, selectAll) and separators only, found ${JSON.stringify(items)}`);
    ok(body.includes("role: 'copy'") && body.includes("role: 'paste'"), `electron/${file}: the context menu must offer Copy and Paste`);
  }
  ok(contextMenus >= 1, 'no window registers a context-menu handler');
  const pageSources: string[] = [];
  const walkPage = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walkPage(rel);
      else if (/\.(ts|tsx)$/.test(entry.name) && !/\.fake\.ts$|\.test\.tsx?$/.test(entry.name)) pageSources.push(rel);
    }
  };
  walkPage('src');
  for (const file of pageSources) ok(!/onContextMenu|['"]contextmenu['"]/.test(read(file)), `${file} handles the context menu itself; the shell's native menu is the only one`);
}

if (problems.length) {
  for (const problem of problems) console.error(`FAIL ${problem}`);
  process.exit(1);
}
console.log(
  `shell check passed: ${ids.length} commands in the macOS menu with the table's keys, ${shellKeys.length} shell keys clear of the page's keys, ${mainFiles.length} main-process sources and ${built.length} built files parse, the no-dialog handler comes first in the bundle, and the main process takes focus only in the ${FOCUS_ALLOWED.length} reviewed places, launches go through scripts/lib/launch.ts, none of ${scriptCount} scripts reaches the app through a second instance, the network service runs in the main process only with connect-src 'none', every window keeps the sandbox and isolation with the spellchecker off, the boundary is installed before the first window, ${ipcListeners} IPC listeners check their sender, packaging closes the Node.js fuses and leaves out the test instrumentation, ${messageBoxes} message boxes set their default, cancel and system order, and ${contextMenus} window${contextMenus === 1 ? ' replaces' : 's replace'} the browser's context menu with the native one`,
);
