// Proves that each check fails when the behavior it guards is broken. For every
// planted break it copies the project to a throwaway folder (node_modules linked, not copied),
// makes one edit, runs the check that is meant to catch it and requires a non-zero exit with
// the expected message in the output. A planted break the check lets through fails this run.
//
//   node qa/planted-breaks.ts                     every break that applies to this system
//   node qa/planted-breaks.ts fuses tooltips      only the breaks with those ids
//   node qa/planted-breaks.ts --list              what is planted, by id
//
// A page break's id is the audit gate it runs (AUDIT_ONLY); any other id names the behavior
// its breaks take away. Several breaks can share an id.
//
// An edit whose text is not found in the source also fails the run, so a refactor cannot leave
// a break that no longer breaks anything. The real shell is started only by qa/crash-test.ts
// and scripts/fuses-check.ts, which launch it as every script does (no focus, a throwaway data
// folder, a time limit). Writes qa/evidence/planted-breaks.json.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { root } from './lib.ts';

interface Edit {
  file: string;
  /** Text that must be in the file once; the break replaces it. */
  from: string;
  to: string;
}
type Step =
  | { edit: Edit; only?: NodeJS.Platform | undefined }
  | { undo: string }
  | { run: string[]; env?: Record<string, string>; fails: RegExp }
  | { run: string[]; env?: Record<string, string>; passes: true };

interface Planted {
  /** What the break takes away; see the header. */
  id: string;
  name: string;
  check: string;
  /** Systems where the break applies (default: all). */
  on?: NodeJS.Platform[];
  steps: Step[];
}

const node = (script: string, ...rest: string[]): string[] => [process.execPath, join('.', script), ...rest];
const shellCheck = node('measure/shell-check.ts');
const crash = node('qa/crash-test.ts');
const viteBuild = [process.execPath, join('node_modules', 'vite', 'bin', 'vite.js'), 'build'];
const unit = (file: string): string[] => [process.execPath, '--test', join('test', file)];
const typing = node('qa/typing.ts');
const quit = node('qa/quit-test.ts');

const tokensBuild = node('tokens/build.ts');

/** One page break: its edits, a build of the page, and the one audit gate that must fail on it. */
function pageBreak(name: string, gate: string, fails: RegExp, edits: Edit | Edit[]): Planted[] {
  const steps: Step[] = [...[edits].flat().map((edit) => ({ edit })), { run: tokensBuild, passes: true }, { run: viteBuild, passes: true }, { run: node('qa/audit.ts'), env: { AUDIT_ONLY: gate }, fails }];
  return [{ id: gate, name, check: `pnpm qa:audit (${gate})`, steps }];
}

/** The maximized trial's guard: on Windows the guard is what keeps a no-focus launch from activating; elsewhere maximizing is what the saved state asks for. */
const MAXIMIZE_GUARD = "const maximizeAfterReveal: boolean = place.maximized && !(inactive && facts.system === 'windows');";

const PLANTED: Planted[] = [
  {
    id: 'crash-recovery',
    name: 'the shell does not reload a crashed renderer',
    check: 'pnpm qa:crash',
    steps: [{ edit: { file: 'electron/window.ts', from: "    win.webContents.once('did-fail-load', settle);\n    void win.loadURL(", to: "    win.webContents.once('did-fail-load', settle);\n    void (" } }, { run: crash, fails: /FAIL recover/ }],
  },
  {
    id: 'crash-recovery',
    name: 'the shell reloads a crash loop for ever',
    check: 'pnpm qa:crash',
    steps: [{ edit: { file: 'electron/window.ts', from: 'const CRASH_LIMIT: number = 3;', to: 'const CRASH_LIMIT: number = 1000;' } }, { run: crash, fails: /FAIL loop/ }],
  },
  {
    id: 'window-placement',
    name: 'a window saved on a display that is gone opens at the saved place',
    check: 'pnpm test, pnpm qa:crash',
    steps: [
      { edit: { file: 'electron/bounds.ts', from: "const home: Display | null = homeDisplay(at, displays);\n  if (!home) return centred(primary, kept, 'the saved position is on no connected display: saved size, centred on the primary display');", to: 'const home: Display = homeDisplay(at, displays) ?? primary;' } },
      { run: unit('bounds.test.ts'), fails: /unplugged|sliver/ },
      { run: crash, fails: /FAIL lost/ },
    ],
  },
  {
    id: 'window-placement',
    name: 'a window saved maximized does not open maximized (on Windows: opens maximized with no focus asked)',
    check: 'pnpm qa:crash',
    steps: [
      { edit: { file: 'electron/window.ts', from: MAXIMIZE_GUARD, to: 'const maximizeAfterReveal: boolean = place.maximized;' }, only: 'win32' },
      { edit: { file: 'electron/window.ts', from: MAXIMIZE_GUARD, to: 'const maximizeAfterReveal: boolean = false;' }, only: 'darwin' },
      { edit: { file: 'electron/window.ts', from: MAXIMIZE_GUARD, to: 'const maximizeAfterReveal: boolean = false;' }, only: 'linux' },
      { run: crash, fails: /FAIL maximized/ },
    ],
  },
  {
    id: 'security-boundary',
    name: 'a window turns the sandbox off',
    check: 'pnpm shell:check',
    steps: [{ edit: { file: 'electron/window.ts', from: '      sandbox: true,', to: '      sandbox: false,' } }, { run: shellCheck, fails: /must set sandbox: true/ }],
  },
  {
    id: 'no-network',
    name: 'a window turns the spellchecker on, which downloads dictionaries',
    check: 'pnpm shell:check',
    steps: [{ edit: { file: 'electron/window.ts', from: '      spellcheck: false,', to: '      spellcheck: true,' } }, { run: shellCheck, fails: /must set spellcheck: false/ }],
  },
  {
    id: 'no-network',
    name: 'the session keeps its spellchecker',
    check: 'pnpm shell:check',
    steps: [{ edit: { file: 'electron/boundary.ts', from: '  ses.setSpellCheckerEnabled(false);\n', to: '' } }, { run: shellCheck, fails: /no longer has setSpellCheckerEnabled\(false\)/ }],
  },
  {
    id: 'no-network',
    name: 'Chromium looks for a proxy server at every launch',
    check: 'pnpm shell:check',
    steps: [{ edit: { file: 'electron/main.ts', from: "app.commandLine.appendSwitch('no-proxy-server');\n", to: '' } }, { run: shellCheck, fails: /must turn the proxy lookup off/ }],
  },
  {
    id: 'security-boundary',
    name: 'the boundary is not installed before the first window',
    check: 'pnpm shell:check',
    steps: [{ edit: { file: 'electron/main.ts', from: '    guard = boundary.install({ app, session, origin: ORIGIN, openExternal: (url: string): undefined => void shell.openExternal(url) });\n', to: '' } }, { run: shellCheck, fails: /must call boundary\.install/ }],
  },
  {
    id: 'security-boundary',
    name: 'the page policy allows eval',
    check: 'pnpm shell:check',
    steps: [{ edit: { file: 'electron/main.ts', from: "script-src 'self' 'sha256-", to: "script-src 'self' 'unsafe-eval' 'sha256-" } }, { run: shellCheck, fails: /allows eval or a wildcard/ }],
  },
  {
    id: 'security-boundary',
    name: 'the boundary grants the camera to the page',
    check: 'pnpm test, pnpm qa:crash',
    steps: [
      { edit: { file: 'electron/boundary.ts', from: "export const ALLOWED: Record<string, string> = {\n", to: "export const ALLOWED: Record<string, string> = {\n  camera: 'planted: the page may use the camera',\n" } },
      { run: unit('boundary.test.ts'), fails: /exactly one permission|camera/ },
      { run: crash, fails: /camera|boundary allows/ },
    ],
  },
  {
    id: 'ipc-sender',
    name: 'an IPC listener acts without checking its sender',
    check: 'pnpm shell:check',
    steps: [{ edit: { file: 'electron/main.ts', from: '    if (trusted(event)) writeSavedState(key, json);', to: '    writeSavedState(key, json);' } }, { run: shellCheck, fails: /does not call trusted\(event\)/ }],
  },
  {
    id: 'fuses',
    name: 'packaging leaves --inspect switched on',
    check: 'pnpm shell:check',
    steps: [{ edit: { file: 'scripts/lib/fuses.ts', from: '[FuseV1Options.EnableNodeCliInspectArguments]: false', to: '[FuseV1Options.EnableNodeCliInspectArguments]: true' } }, { run: shellCheck, fails: /EnableNodeCliInspectArguments to false/ }],
  },
  {
    id: 'fuses',
    name: 'a package built with NODE_OPTIONS and --inspect left on',
    check: 'pnpm fuses:check',
    // Needs a staged tool for this system's target (node scripts/stage.ts tool <target> <file>).
    on: ['darwin', 'linux', 'win32'],
    steps: [
      { edit: { file: 'scripts/lib/fuses.ts', from: '[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false', to: '[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: true' } },
      { edit: { file: 'scripts/lib/fuses.ts', from: '[FuseV1Options.EnableNodeCliInspectArguments]: false', to: '[FuseV1Options.EnableNodeCliInspectArguments]: true' } },
      { run: node('scripts/package.ts'), passes: true },
      { undo: 'scripts/lib/fuses.ts' },
      { run: node('scripts/fuses-check.ts'), fails: /NODE_OPTIONS=--require ran a file|--inspect started a debugger|fuse EnableNode/ },
    ],
  },
  {
    id: 'forced-colours',
    name: 'the focus ring is a box shadow, which forced colours remove',
    check: 'pnpm qa:audit',
    // The audit serves the built page, so the break is built first.
    steps: [
      { edit: { file: 'src/styles/app.css', from: '    outline: var(--focus-width) solid var(--focus);\n    outline-offset: var(--focus-offset);', to: '    outline: none;\n    box-shadow: 0 0 0 var(--focus-width) var(--focus);' } },
      { run: viteBuild, passes: true },
      { run: node('qa/audit.ts'), env: { AUDIT_ONLY: 'forced' }, fails: /no visible focus change under forced colours/ },
    ],
  },
  {
    id: 'colour-tokens',
    name: 'a colour literal in the stylesheet',
    check: 'pnpm qa:audit',
    steps: [
      { edit: { file: 'src/styles/app.css', from: '    outline: var(--focus-width) solid var(--focus);\n    outline-offset: var(--focus-offset);', to: '    outline: var(--focus-width) solid #ff00aa;\n    outline-offset: var(--focus-offset);' } },
      { run: node('qa/audit.ts'), env: { AUDIT_ONLY: 'tokens' }, fails: /a colour literal outside the token layer/ },
    ],
  },
  {
    id: 'input-method',
    name: "the palette's Enter acts while an input method is composing",
    check: 'pnpm qa:audit',
    steps: [
      { edit: { file: 'src/components/CommandPalette.tsx', from: "                if (composing(event)) return;\n                if (event.key === 'ArrowDown')", to: "                if (event.key === 'ArrowDown')" } },
      { run: viteBuild, passes: true },
      { run: node('qa/audit.ts'), env: { AUDIT_ONLY: 'ime' }, fails: /Enter while an input method composed/ },
    ],
  },
  // Page breaks. Each builds the break and runs only the audit gate
  // that should catch it (AUDIT_ONLY), so a break costs about a minute instead of the whole audit.
  ...pageBreak('the button press springs back with an overshooting curve', 'css', /overshoots to/, {
    file: 'src/styles/app.css',
    from: '    transition-duration: var(--dur-base), var(--dur-base), var(--dur-base), var(--dur-base), var(--dur-base);\n    transition-timing-function: var(--ease-out);',
    to: '    transition-duration: var(--dur-base), var(--dur-base), var(--dur-base), var(--dur-base), var(--dur-base);\n    transition-timing-function: var(--ease-out), var(--ease-out), var(--ease-out), cubic-bezier(0.34, 1.56, 0.64, 1), var(--ease-out);',
  }),
  ...pageBreak('the title bar fades with ease-in', 'css', /eases in/, {
    file: 'src/styles/app.css',
    from: '  .titlebar > * {\n    transition: opacity var(--dur-base) var(--ease-out);',
    to: '  .titlebar > * {\n    transition: opacity var(--dur-base) ease-in;',
  }),
  ...pageBreak('the About dialog grows from scale(0)', 'css', /starts or ends at scale 0 /, {
    file: 'src/styles/app.css',
    from: '  .dialog[data-starting-style],\n  .dialog[data-ending-style] {\n    opacity: 0;\n    transform: scale(0.96);',
    to: '  .dialog[data-starting-style],\n  .dialog[data-ending-style] {\n    opacity: 0;\n    transform: scale(0);',
  }),
  ...pageBreak('an outlined button has no hover look', 'states', /looks the same on hover/, {
    file: 'src/styles/app.css',
    from: '    .btn-secondary:hover:not(:disabled) {\n      background: var(--fill-1);\n      color: var(--fg-strong);\n    }',
    to: '',
  }),
  ...pageBreak('the filled button fades toward the surface on hover, lowering its contrast', 'states', /lowers its contrast/, {
    file: 'src/styles/app.css',
    from: '    .btn-primary:hover:not(:disabled) {\n      background: var(--fg-strong);',
    to: '    .btn-primary:hover:not(:disabled) {\n      background: color-mix(in srgb, var(--fg) 86%, var(--surface));',
  }),
  ...pageBreak('the focus ring is 1 px', 'states', /the focus ring is 1 px, under 2 px/, {
    file: 'src/styles/app.css',
    from: '    outline: var(--focus-width) solid var(--focus);\n    outline-offset: var(--focus-offset);',
    to: '    outline: 1px solid var(--focus);\n    outline-offset: var(--focus-offset);',
  }),
  ...pageBreak('a button or a microphone row draws its ring when clicked with the mouse', 'states', /by mouse, .* shows a focus ring/, {
    file: 'src/styles/app.css',
    from: '  .btn:disabled {\n    color: var(--fg-4);\n  }',
    to: '  .btn:disabled {\n    color: var(--fg-4);\n  }\n\n  .btn:focus,\n  .choice:focus {\n    outline: var(--focus-width) solid var(--focus);\n  }',
  }),
  ...pageBreak('About does not trap focus', 'focusReturn', /took focus out of the overlay/, {
    file: 'src/components/AboutDialog.tsx',
    from: '    <Dialog.Root open={open} onOpenChange={onOpenChange}>',
    to: '    <Dialog.Root open={open} onOpenChange={onOpenChange} modal={false}>',
  }),
  ...pageBreak('the saved line no longer names the folder', 'filenames', /does not name the file and the folder/, {
    file: 'src/components/ActionArea.tsx',
    from: '<span className="flex-none">to {folder}</span>',
    to: '<span className="flex-none">to the folder</span>',
  }),
  ...pageBreak('a cut name has no tooltip with the whole name', 'filenames', /hovering the cut name does not show the whole name/, {
    file: 'src/components/controls.tsx',
    from: '  if (!cut) return content;',
    to: '  return content;',
  }),
  ...pageBreak('shortcut key caps drop to the quietest text tone', 'axe', /\[contrast\] .* is [\d.]+:1, under 4\.5:1/, {
    file: 'src/styles/app.css',
    from: '    border-radius: var(--radius-sm);\n    color: var(--fg-3);\n    font-family: var(--font-sans);',
    to: '    border-radius: var(--radius-sm);\n    color: var(--fg-4);\n    font-family: var(--font-sans);',
  }),
  ...pageBreak('the palette waits on a bridge call before it opens', 'held', /Ctrl\+K opens the palette: nothing showed in the first frame/, {
    file: 'src/App.tsx',
    from: '        setPaletteOpen(!palette);',
    to: '        void desktop.getSettings().then(() => setPaletteOpen(!palette));',
  }),
  ...pageBreak('the first tooltip opens at once', 'tooltips', /the first tooltip opened after/, {
    file: 'src/App.tsx',
    from: '<Tooltip.Provider delay={500} closeDelay={0} timeout={400}>',
    to: '<Tooltip.Provider delay={0} closeDelay={0} timeout={400}>',
  }),
  ...pageBreak('tooltips are not grouped, so the next waits as long as the first', 'tooltips', /hovered straight after another/, [
    { file: 'src/App.tsx', from: '<Tooltip.Provider delay={500} closeDelay={0} timeout={400}>', to: '<>' },
    { file: 'src/App.tsx', from: '</Tooltip.Provider>', to: '</>' },
  ]),
  ...pageBreak('Settings closes with no transition, jumping to its end', 'reversal', /closing Settings/, {
    file: 'src/styles/app.css',
    from: '  .sheet[data-ending-style] {\n    transition-duration: var(--dur-moderate);\n  }',
    to: '  .sheet[data-ending-style] {\n    transition: none;\n  }',
  }),
  ...pageBreak('the title fades in on first paint', 'firstPaint', /as the window first painted/, {
    file: 'src/styles/app.css',
    from: '  .titlebar > * {\n    transition: opacity var(--dur-base) var(--ease-out);\n  }',
    to: '  .titlebar > * {\n    transition: opacity var(--dur-base) var(--ease-out);\n  }\n\n  .titlebar h1 {\n    animation: planted-fade var(--dur-moderate) var(--ease-out);\n  }\n\n  @keyframes planted-fade {\n    from {\n      opacity: 0;\n    }\n  }',
  }),
  ...pageBreak('the page paints white before its stylesheet', 'flash', /full white frame/, {
    file: 'index.html',
    from: '    <meta name="color-scheme" content="dark" />',
    to: '    <meta name="color-scheme" content="dark" />\n    <style>html, body, .app { background: #fff !important; }</style>',
  }),
  ...pageBreak('more contrast is not followed', 'live', /more contrast turned on .* did not take effect/, {
    file: 'tokens/build.ts',
    from: "push('@media (prefers-contrast: more) {');",
    to: "push('@media (prefers-contrast: custom) {');",
  }),
  ...pageBreak('shortcut key caps set in semibold at 12 px', 'axe', /semibold or bold under 14 px/, {
    file: 'src/styles/app.css',
    from: '    line-height: var(--text-small--line-height);\n    font-weight: var(--font-weight-medium);\n    font-variant-numeric: tabular-nums;',
    to: '    line-height: var(--text-small--line-height);\n    font-weight: var(--font-weight-semibold);\n    font-variant-numeric: tabular-nums;',
  }),
  ...pageBreak('shortcut key caps in a second font stack', 'axe', /a second font stack/, {
    file: 'src/styles/app.css',
    from: '    font-family: var(--font-sans);\n    font-size: var(--text-small);\n    line-height: var(--text-small--line-height);\n    font-weight: var(--font-weight-medium);\n    font-variant-numeric: tabular-nums;',
    to: '    font-family: var(--font-mono);\n    font-size: var(--text-small);\n    line-height: var(--text-small--line-height);\n    font-weight: var(--font-weight-medium);\n    font-variant-numeric: tabular-nums;',
  }),
  ...pageBreak('Record sits elsewhere while the settings load', 'loading', /#record is at/, {
    file: 'src/components/ActionArea.tsx',
    from: '        <Row>\n          <RecordButton disabled />\n        </Row>',
    to: '        <Row>\n          <div className="mb-2">\n            <RecordButton disabled />\n          </div>\n        </Row>',
  }),
  {
    id: 'visual-baseline',
    name: "the dark surface moves by one of the design's smallest steps (0.024 lightness)",
    check: 'pnpm qa:visual',
    // Baselines are this system's own: run `node qa/visual.ts --update` first, as an app does.
    steps: [
      { edit: { file: 'tokens/design-tokens.json', from: '"surface": "oklch(0.16 0 0)"', to: '"surface": "oklch(0.184 0 0)"' } },
      { run: node('tokens/build.ts'), passes: true },
      { run: viteBuild, passes: true },
      { run: node('qa/visual.ts'), fails: /pixels changed/ },
      { run: node('qa/visual.ts'), env: { VISUAL_THRESHOLD: '0.1' }, passes: true },
    ],
  },
  {
    id: 'typing-frames',
    name: 'every key into the cue runs 70 ms of script',
    check: 'pnpm qa:typing',
    // Opens the shell without focus; set QA_WINDOW_OPTIONS to keep it on a second display.
    steps: [
      { edit: { file: 'src/App.tsx', from: '      onChange={(event: ChangeEvent<HTMLTextAreaElement, HTMLTextAreaElement>): void => onChange(event.target.value)}', to: '      onChange={(event: ChangeEvent<HTMLTextAreaElement, HTMLTextAreaElement>): void => { const t: number = performance.now(); while (performance.now() - t < 70) {} onChange(event.target.value); }}' } },
      { run: viteBuild, passes: true },
      { run: typing, fails: /FAIL\s+no frame over 50 ms/ },
    ],
  },
  {
    id: 'context-menu',
    name: 'the window shows no native context menu',
    check: 'pnpm shell:check',
    steps: [{ edit: { file: 'electron/window.ts', from: '    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });', to: '    if (items.length) Menu.buildFromTemplate(items);' } }, { run: shellCheck, fails: /must pop up a native Menu/ }],
  },
  {
    id: 'adapter-memory',
    name: 'the adapter holds 80 MB on every job',
    check: 'pnpm test',
    steps: [
      { edit: { file: 'electron/tool/adapter.ts', from: '  async function run(args: string[], hooks: JobHooks = {}): Promise<JobOutcome> {\n', to: '  async function run(args: string[], hooks: JobHooks = {}): Promise<JobOutcome> {\n    (globalThis as { held?: Buffer[] }).held = [...((globalThis as { held?: Buffer[] }).held ?? []), Buffer.alloc(80 * 1024 * 1024, 1)];\n' } },
      { run: unit('adapter.test.ts'), fails: /grew by \d+ MB|did not hold the noise|ceiling/ },
    ],
  },
  {
    id: 'quit-during-take',
    name: 'closing or quitting during a take does not ask',
    check: 'pnpm qa:quit',
    steps: [{ edit: { file: 'electron/main.ts', from: '  if (quitApproved || !native.jobRunning) return Promise.resolve(true);', to: '  return Promise.resolve(true);' } }, { run: quit, fails: /did not ask|FAIL quit while recording/ }],
  },
  {
    id: 'dialog-buttons',
    name: 'the quit question puts Cancel first and makes it the default on Windows',
    check: 'pnpm shell:check',
    steps: [{ edit: { file: 'electron/platform.ts', from: '  return { buttons: [action, cancel], defaultId: 1, cancelId: 1 };', to: '  return { buttons: [cancel, action], defaultId: 0, cancelId: 0 };' } }, { run: shellCheck, fails: /questionButtons\(windows\): Cancel is button 0/ }],
  },
  {
    id: 'dialog-buttons',
    name: 'a message box without a cancel answer',
    check: 'pnpm shell:check',
    steps: [{ edit: { file: 'electron/window.ts', from: "buttons: ['Quit'], defaultId: 0, cancelId: 0, noLink: true }", to: "buttons: ['Quit'], defaultId: 0, noLink: true }" } }, { run: shellCheck, fails: /must set defaultId and cancelId/ }],
  },
  {
    id: 'exe-icon',
    name: 'packaging gives the exe no icon',
    check: 'pnpm test',
    steps: [{ edit: { file: 'scripts/package.ts', from: '  icon: join(root, icon),\n', to: '' } }, { run: unit('icon.test.ts'), fails: /must pass the icon to the packager/ }],
  },
];

const args = process.argv.slice(2);
if (args.includes('--list')) {
  for (const p of PLANTED) console.log(`${p.id.padEnd(18)} ${p.check.padEnd(26)} ${p.name}${p.on ? ` (${p.on.join(', ')} only)` : ''}`);
  process.exit(0);
}
const wanted = new Set(args.filter((a) => !a.startsWith('--')));
for (const id of wanted) if (!PLANTED.some((p) => p.id === id)) throw new Error(`no planted break has the id ${id}; see --list`);
const SKIP = new Set(['node_modules', 'out', '.git']);
const SKIP_PATHS = ['qa/evidence', 'qa/data', 'qa/visual', 'qa/shots', 'qa/audit.json'];

function copyProject(to: string): void {
  cpSync(root, to, {
    recursive: true,
    filter: (src) => {
      const rel = relative(root, src).split('\\').join('/');
      return !SKIP.has(rel.split('/')[0] ?? '') && !SKIP_PATHS.includes(rel);
    },
  });
  symlinkSync(join(root, 'node_modules'), join(to, 'node_modules'), 'junction');
}

interface Outcome {
  id: string;
  name: string;
  check: string;
  result: 'caught' | 'MISSED' | 'skipped';
  detail: string;
}
const outcomes: Outcome[] = [];

for (const planted of PLANTED) {
  if (wanted.size && !wanted.has(planted.id)) continue;
  const base = { id: planted.id, name: planted.name, check: planted.check };
  if (planted.on && !planted.on.includes(process.platform)) {
    outcomes.push({ ...base, result: 'skipped', detail: `applies to ${planted.on.join(', ')}; this is ${process.platform}` });
    continue;
  }
  const dir = mkdtempSync(join(process.env['PLANT_DIR'] ?? tmpdir(), `planted-${planted.id}-`));
  const clean = (): void => {
    // Remove the node_modules link first: a recursive delete must never follow it into the real one.
    try {
      rmdirSync(join(dir, 'node_modules'));
    } catch {
      try {
        rmSync(join(dir, 'node_modules'), { force: true });
      } catch {
        // Left for the recursive delete below, which removes a link without following it.
      }
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (error) {
      console.error(`could not remove ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  try {
    copyProject(dir);
    let detail = '';
    let missed = '';
    for (const step of planted.steps) {
      if ('edit' in step) {
        if (step.only && step.only !== process.platform) continue;
        const file = join(dir, step.edit.file);
        const text = readFileSync(file, 'utf8');
        // A Windows checkout can have CRLF line ends: edit in the file's own.
        const eol = text.includes('\r\n') ? '\r\n' : '\n';
        const from = step.edit.from.replaceAll('\n', eol);
        if (text.split(from).length !== 2) throw new Error(`${step.edit.file} no longer contains the text this break replaces exactly once; update qa/planted-breaks.ts`);
        writeFileSync(file, text.replace(from, () => step.edit.to.replaceAll('\n', eol)));
      } else if ('undo' in step) {
        writeFileSync(join(dir, step.undo), readFileSync(join(root, step.undo)));
      } else {
        const [program, ...rest] = step.run;
        const ran = spawnSync(program ?? process.execPath, rest, { cwd: dir, encoding: 'utf8', env: { ...process.env, ...step.env }, timeout: 900_000, maxBuffer: 64 * 1024 * 1024 });
        const output = `${ran.stdout ?? ''}\n${ran.stderr ?? ''}`;
        const label = rest.map((a) => a.split(/[\\/]/).slice(-2).join('/')).join(' ');
        if ('passes' in step) {
          if (ran.status !== 0) throw new Error(`${label} was expected to pass and failed:\n${output.trim().split('\n').slice(-12).join('\n')}`);
          detail += `${label} passed; `;
        } else if (ran.status === 0) {
          missed += `${label} PASSED with the break in place; `;
        } else if (!step.fails.test(output)) {
          missed += `${label} failed, but not with ${String(step.fails)}: ${output.trim().split('\n').slice(-6).join(' | ')}; `;
        } else {
          const line = output.split('\n').find((l) => step.fails.test(l)) ?? '';
          detail += `${label} failed: ${line.trim().slice(0, 150)}; `;
        }
      }
    }
    outcomes.push({ ...base, result: missed ? 'MISSED' : 'caught', detail: (missed || detail).trim() });
  } catch (error) {
    outcomes.push({ ...base, result: 'MISSED', detail: error instanceof Error ? error.message : String(error) });
  } finally {
    clean();
  }
  const last = outcomes[outcomes.length - 1];
  console.log(`${last?.result === 'caught' ? 'caught ' : last?.result === 'skipped' ? 'skipped' : 'MISSED '} ${planted.id}: ${planted.name} (${planted.check})`);
}

mkdirSync(join(root, 'qa', 'evidence'), { recursive: true });
const missed = outcomes.filter((o) => o.result === 'MISSED');
writeFileSync(join(root, 'qa', 'evidence', 'planted-breaks.json'), JSON.stringify({ at: new Date().toISOString(), system: `${process.platform}-${process.arch}`, outcomes, passed: missed.length === 0 }, null, 2));
if (missed.length) {
  for (const o of missed) console.error(`${o.id}: ${o.name}\n  ${o.detail}`);
  process.exit(1);
}
console.log(`every planted break was caught (${outcomes.filter((o) => o.result === 'caught').length}, skipped ${outcomes.filter((o) => o.result === 'skipped').length})`);
