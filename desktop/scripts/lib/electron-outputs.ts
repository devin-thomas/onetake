// The main-process files scripts/build-electron.ts builds with rolldown, and the input options
// they share with scripts/bundled-packages.ts, which lists the npm packages they carry.
import { builtinModules } from 'node:module';
import { join } from 'node:path';
import type { InputOptions } from 'rolldown';
import { root } from './root.ts';

export const out: string = join(root, 'dist', 'electron');
const QA_PACKAGES: string[] = ['@uppercut-labs/electron-qa-measurements'];
export const NODE_MODULES: ReadonlySet<string> = new Set([...builtinModules, ...builtinModules.map((m: string): string => `node:${m}`)]);

export type Output = {
  entry: string;
  file: string;
  format: 'esm' | 'cjs';
  allowed: string[];
  /** Whether scripts/package.ts puts the file in the app. */
  shipped: boolean;
};
export const OUTPUTS: Output[] = [
  { entry: 'main.ts', file: 'main.mjs', format: 'esm', allowed: ['electron'], shipped: true },
  { entry: 'preload.ts', file: 'preload.cjs', format: 'cjs', allowed: ['electron'], shipped: true },
  { entry: 'qa.ts', file: 'qa.mjs', format: 'esm', allowed: ['electron', ...QA_PACKAGES], shipped: false },
];

export function inputOptions({ entry, allowed }: Output): InputOptions {
  return {
    input: join(root, 'electron', entry),
    cwd: root,
    platform: 'node',
    external: (id: string): boolean => allowed.includes(id) || NODE_MODULES.has(id),
  };
}
