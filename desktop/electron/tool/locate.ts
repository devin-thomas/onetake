// Finds the bundled tool and the helpers it drives. Nothing is run here.
//
//   packaged     <resources>/bin/<platform>-<arch>/<tool>[.exe] and its helpers beside it.
//                Nothing is ever looked up on PATH.
//   development  <project>/tool/dist/<platform>-<arch>/<tool>[.exe]; helpers beside it, or
//                failing that on PATH (development only).
//   override     a test hook: run this script with this Node in place of the tool
//                (the stand-in in test/standin-tool.ts). Never honoured in a packaged app.
//
// The folder is named as Node names the system and processor, and only so:
// win32-x64, darwin-arm64, linux-x64, linux-arm64. A universal macOS tool is
// staged under darwin-arm64. One spelling everywhere means the packager, the
// adapter and the installed check can never look in different places.
import fs from 'node:fs';
import path from 'node:path';

function isRunnable(file: string, platform: NodeJS.Platform): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The one folder name for a system and processor. */
export function folderName(platform: string, arch: string): string {
  return `${platform}-${arch}`;
}

function onPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const raw: string = env['PATH'] ?? env['Path'] ?? '';
  for (const entry of raw.split(path.delimiter)) {
    const dir: string = entry.trim().replace(/^"|"$/g, '');
    if (!dir || !path.isAbsolute(dir)) continue; // never the current folder
    const file: string = path.join(dir, name);
    if (isRunnable(file, platform)) return file;
  }
  return null;
}

export type Helper = {
  file: string | null;
  source: 'beside' | 'path' | 'override' | null;
};

export type Located =
  | { ok: true; command: string; prefixArgs: string[]; binary: string; source: 'packaged' | 'development' | 'override'; helpers: Record<string, Helper> }
  | { ok: false; code: 'TOOL_NOT_FOUND'; details: string };

export type LocateOptions = {
  packaged: boolean;
  resourcesPath?: string;
  projectDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  toolName: string;
  helpers?: string[];
  override?: { script: string; node?: string; config?: string | undefined } | null;
};

export function locateTool(options: LocateOptions): Located {
  const platform: NodeJS.Platform = options.platform ?? process.platform;
  const arch: string = options.arch ?? process.arch;
  const env: NodeJS.ProcessEnv = options.env ?? process.env;
  const exe: '' | '.exe' = platform === 'win32' ? '.exe' : '';
  const toolFile: string = `${options.toolName}${exe}`;
  const helperNames: string[] = options.helpers ?? [];

  if (options.override && !options.packaged) {
    const script: string = path.resolve(options.override.script);
    const node: string | null = options.override.node ?? onPath(`node${exe}`, env, platform);
    if (!isRunnable(script, 'win32')) return { ok: false, code: 'TOOL_NOT_FOUND', details: `The stand-in tool ${script} does not exist.` };
    if (!node) return { ok: false, code: 'TOOL_NOT_FOUND', details: 'No node was found on PATH to run the stand-in tool.' };
    let prefixArgs: string[] = [script];
    if (options.override.config) prefixArgs.push(`--standin-config=${path.resolve(options.override.config)}`);
    const helpers: Record<string, Helper> = Object.fromEntries(helperNames.map((h: string): [string, Helper] => [h, { file: path.join(path.dirname(script), `${h}${exe}`), source: 'override' }]));
    return { ok: true, command: node, prefixArgs, binary: script, source: 'override', helpers };
  }

  const base: string = options.packaged ? path.join(options.resourcesPath ?? '', 'bin') : path.join(options.projectDir ?? '', 'tool', 'dist');
  const dir: string = path.join(base, folderName(platform, arch));
  const tool: string = path.join(dir, toolFile);
  if (!isRunnable(tool, platform)) return { ok: false, code: 'TOOL_NOT_FOUND', details: `No runnable ${toolFile} was found. Looked for: ${tool}` };
  let helpers: Record<string, Helper> = {};
  for (const name of helperNames) {
    const file: string = path.join(dir, `${name}${exe}`);
    if (isRunnable(file, platform)) helpers[name] = { file, source: 'beside' };
    else {
      const found: string | null = options.packaged ? null : onPath(`${name}${exe}`, env, platform);
      helpers[name] = found ? { file: found, source: 'path' } : { file: null, source: null };
    }
  }
  return { ok: true, command: tool, prefixArgs: [], binary: tool, source: options.packaged ? 'packaged' : 'development', helpers };
}
