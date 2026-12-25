// Reads the diagnostics file a running installed app wrote (--diagnostics=<file>)
// and says, in plain lines, what the installed check needs to know. Run by the
// installed check with the installed app's own executable acting as Node, or
// with plain Node:
//
//   node scripts/installed-diagnostics.cjs <diagnostics.json> <install root> [summary file]
//
// It reports where the app runs from, whether it is the packaged build, the
// window's state, and whatever the app says about its tool and helpers. The
// shape of that last part belongs to the app, so it is searched for rather
// than assumed: any object that has a key named tool, toolSource, helpers or
// one of the binaries in app.config.json is printed, and every path in it that
// names one of them must lie inside the install root. When the app reports
// nothing of the kind, the line says so; it is not a failure of the package.
//
// The installed checks call it as scripts/installed-diagnostics.cjs, by that name: that file is
// built from this one by scripts/emit-plain-node.ts and committed, so it runs with no build.
import fs from 'node:fs';
import path from 'node:path';

const [file, root, summary]: string[] = process.argv.slice(2);
let lines: string[] = [];
let failed: boolean = false;
function say(line: string): number {
  return lines.push(line);
}
function fail(line: string): void {
  failed = true;
  lines.push(`FAILED: ${line}`);
}
function norm(p: string): string {
  let real: string = path.resolve(p);
  try {
    real = fs.realpathSync(real);
  } catch {
    // Keep the unresolved path.
  }
  return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
}
function inside(p: string): boolean {
  return norm(p).startsWith(norm(root ?? '') + path.sep);
}

/** The parts of the app's --diagnostics this script reads; anything may be missing. */
type Diagnostics = {
  app?: string;
  electron?: string;
  chrome?: string;
  pid?: number;
  exe?: unknown;
  packaged?: unknown;
  userData?: string;
  window?: { visible?: boolean; focused?: boolean; bounds?: { x: number; y: number; width: number; height: number } } | null;
  shell?: { lifecycle?: { secondLaunches?: unknown; controlRequests?: number } };
  env?: Record<string, string | null>;
  environment?: Record<string, string | null>;
  [key: string]: unknown;
};

let d: Diagnostics;
try {
  if (!file || !root) throw new Error('usage: installed-diagnostics.cjs <diagnostics.json> <install root> [summary file]');
  d = JSON.parse(fs.readFileSync(file, 'utf8')) as Diagnostics;
} catch (error: unknown) {
  console.error(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}

say(`app ${d.app ?? '?'}, Electron ${d.electron ?? '?'}, Chromium ${d.chrome ?? '?'}, process ${d.pid ?? '?'}`);
if (typeof d.exe === 'string') {
  if (inside(d.exe)) say(`running from the installed location: ${d.exe}`);
  else fail(`the running app is ${d.exe}, which is not inside ${root}`);
} else say('running location: not reported by this build');
if (d.packaged === true) say('packaged build: yes');
else if (d.packaged === false) fail('the running app is not a packaged build');
if (d.userData) say(`data folder: ${d.userData}`);
if (d.window) say(`window: visible ${d.window.visible}, focused ${d.window.focused}, ${d.window.bounds ? `${d.window.bounds.width}x${d.window.bounds.height} at ${d.window.bounds.x},${d.window.bounds.y}` : 'bounds not reported'}`);
else say('window: not reported by this build');
// How the check reached the app: only through its control channel. A second launch would have
// gone through Chromium's process singleton, which on Windows can hand the app the foreground.
const life: { secondLaunches?: unknown; controlRequests?: number } | undefined = d.shell?.lifecycle;
if (life && typeof life.secondLaunches === 'number') {
  if (life.secondLaunches === 0) say(`reached through the control channel only: ${life.controlRequests ?? '?'} requests, 0 second launches`);
  else fail(`the app counted ${life.secondLaunches} second launch(es); a check must reach it only through its control channel`);
} else say('second launches: not reported by this build');
const env: Record<string, string | null> | null = d.env ?? d.environment ?? null;
if (env && ('PATH' in env || 'Path' in env)) say(`PATH seen by the app: '${env['PATH'] ?? env['Path']}'`);
else say('PATH seen by the app: not reported by this build');

// Whatever the app says about its tool. app.config.json is beside this script's folder: run
// as a program, this script is process.argv[1].
const config: { tool: { name: string; binaries?: string[] } } = JSON.parse(fs.readFileSync(path.join(path.dirname(process.argv[1] ?? '.'), '..', 'app.config.json'), 'utf8'));
const NAMES: string[] = config.tool.binaries ?? [config.tool.name];
const KEYS: ReadonlySet<string> = new Set(['tool', 'toolSource', 'helpers', ...NAMES]);
let found: [string, Record<string, unknown>][] = [];
(function walk(value: unknown, trail: string[]): void {
  if (!value || typeof value !== 'object' || trail.length > 6) return;
  const record: Record<string, unknown> = value as Record<string, unknown>;
  if (!Array.isArray(value) && Object.keys(record).some((k: string): boolean => KEYS.has(k) && record[k] !== null && record[k] !== undefined)) {
    found.push([trail.join('.') || '(top level)', Object.fromEntries(Object.entries(record).filter(([k]: [string, unknown]): boolean => KEYS.has(k)))]);
  }
  for (const [k, v] of Object.entries(record)) if (!KEYS.has(k)) walk(v, [...trail, k]);
})(d, []);
if (found.length === 0) {
  say('the tool and its helpers: not reported by this build');
} else {
  const escape = (n: string): string => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const HELPER: RegExp = new RegExp(`(^|[\\\\/])(${NAMES.map(escape).join('|')})(\\.exe)?$`, 'i');
  for (const [where, block] of found) {
    say(`tool report at ${where}: ${JSON.stringify(block)}`);
    (function paths(value: unknown): void {
      if (typeof value === 'string') {
        if (path.isAbsolute(value) && HELPER.test(value)) {
          if (inside(value)) say(`  inside the app: ${value}`);
          else fail(`${value} is outside the installed app`);
        }
      } else if (value && typeof value === 'object') for (const v of Object.values(value)) paths(v);
    })(block);
    const sources: [] | RegExpMatchArray = JSON.stringify(block).match(/"source":"(path|beside|flag|packaged|development|override)"/g) ?? [];
    if (sources.some((s: string): boolean => /"(path|development|override)"/.test(s))) fail(`a helper was not taken from the app bundle: ${sources.join(', ')}`);
  }
}
say(failed ? 'diagnostics: FAILED' : 'diagnostics: ok');
const text: string = `${lines.join('\n')}\n`;
if (summary) fs.writeFileSync(summary, text);
else process.stdout.write(text);
process.exit(failed ? 1 : 0);
