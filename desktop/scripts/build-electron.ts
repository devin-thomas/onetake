// Builds the main process from electron/*.ts into dist/electron/ with rolldown:
//
//   dist/electron/main.mjs     the main process, an ES module, with every runtime package it uses
//                              (@uppercut-labs/electron-command-menu and
//                              electron-child-process-runner) bundled in, so the packaged app
//                              carries no node_modules. package.json's main.
//   dist/electron/preload.cjs  the preload: one CommonJS file that requires only electron, because
//                              the window is sandboxed
//   dist/electron/qa.mjs       development only (electron/qa.ts); its measurement packages stay
//                              outside, imported from node_modules at run time. Never packaged.
//
// After writing them it reads each one back and fails if it imports anything but electron and
// Node's own modules (qa.mjs: and its two measurement packages), or if the preload requires
// anything but electron.
//
//   node scripts/build-electron.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'rolldown';
import { inputOptions, NODE_MODULES, OUTPUTS, out, type Output } from './lib/electron-outputs.ts';

/** Every module specifier a built file loads: static and dynamic imports, and require calls. */
export function specifiers(source: string): string[] {
  let found: Set<string> = new Set<string>();
  for (const pattern of [/\bfrom\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, /\bimport\s*["']([^"']+)["']/g, /\brequire\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const match of source.matchAll(pattern)) if (match[1]) found.add(match[1]);
  }
  return [...found];
}

let problems: string[] = [];
for (const output of OUTPUTS) {
  const { entry, file, format, allowed } = output;
  await build({
    ...inputOptions(output),
    logLevel: 'warn',
    output: {
      file: join(out, file),
      format,
      banner: `// Built by scripts/build-electron.ts from electron/${entry}. Do not edit.`,
    },
  });
  const source: string = readFileSync(join(out, file), 'utf8');
  const strangers: string[] = specifiers(source).filter((s: string): boolean => !allowed.includes(s) && !NODE_MODULES.has(s));
  if (strangers.length) problems.push(`dist/electron/${file} loads ${strangers.join(', ')}; it may load only ${allowed.join(', ')} and Node's own modules`);
  if (file === 'preload.cjs' && specifiers(source).some((s: string): boolean => s !== 'electron')) problems.push(`dist/electron/preload.cjs requires ${specifiers(source).join(', ')}; a sandboxed preload may require only electron`);
}
if (problems.length) {
  for (const problem of problems) console.error(`FAIL ${problem}`);
  process.exit(1);
}
console.log(`built ${OUTPUTS.map((o: Output): string => `dist/electron/${o.file}`).join(', ')}`);
