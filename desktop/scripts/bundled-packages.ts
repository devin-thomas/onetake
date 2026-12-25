// Lists the npm packages whose code or files the packaged app carries, as JSON on stdout, for
// tools/third_party_notices.py. It builds in memory and writes nothing:
//
//   the page      vite build (vite.config.ts): every module of its chunks, and the source file of
//                 every asset, such as the Inter font
//   main process  the shipped outputs of scripts/build-electron.ts (main.mjs, preload.cjs)
//
// Each module or asset under node_modules belongs to the nearest package.json above it that has a
// name and a version.
//
//   node tokens/build.ts && node scripts/bundled-packages.ts
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { rolldown } from 'rolldown';
import { build, type Rollup } from 'vite';
import { inputOptions, OUTPUTS } from './lib/electron-outputs.ts';
import { root } from './lib/root.ts';

type Package = { name: string; version: string; dir: string; bundles: string[] };

/** The package that owns a file under node_modules, or null for the app's own files. */
function owner(file: string): { name: string; version: string; dir: string } | null {
  const path: string = resolve(root, file.replace(/^\0/, '').replace(/[?#].*$/, ''));
  if (!path.includes(`${sep}node_modules${sep}`)) return null;
  for (let dir: string = dirname(path); dir.includes(`${sep}node_modules${sep}`); dir = dirname(dir)) {
    const manifest: string = join(dir, 'package.json');
    if (!existsSync(manifest)) continue;
    const { name, version } = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string; version?: string };
    if (name && version) return { name, version, dir };
  }
  throw new Error(`${path} is under node_modules but no package.json above it names a package`);
}

/** The files one build's output was made from: chunk modules and asset sources. */
function sources(output: (Rollup.OutputChunk | Rollup.OutputAsset)[]): string[] {
  return output.flatMap((item): string[] => (item.type === 'chunk' ? item.moduleIds : item.originalFileNames));
}

const found: Map<string, Package> = new Map();
function add(bundle: string, files: string[]): void {
  for (const file of files) {
    const pkg = owner(file);
    if (!pkg) continue;
    const key: string = `${pkg.name}@${pkg.version}`;
    const entry: Package = found.get(key) ?? { ...pkg, bundles: [] };
    if (!entry.bundles.includes(bundle)) entry.bundles.push(bundle);
    found.set(key, entry);
  }
}

const page = await build({ root, configFile: join(root, 'vite.config.ts'), logLevel: 'silent', build: { write: false } });
for (const result of Array.isArray(page) ? page : [page]) {
  if (!('output' in result)) throw new Error('vite build returned a watcher; expected its output');
  add('page', sources(result.output));
}

for (const output of OUTPUTS.filter((o): boolean => o.shipped)) {
  const bundle = await rolldown({ ...inputOptions(output), logLevel: 'silent' });
  const { output: items } = await bundle.generate({ format: output.format });
  await bundle.close();
  add(output.file, sources(items));
}

const packages: Package[] = [...found.values()].sort((a, b): number => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
process.stdout.write(`${JSON.stringify(packages, null, 2)}\n`);
