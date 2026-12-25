// On Windows, the app's icon is a flat export with every size the system
// draws it at (16, 24, 32, 48 and 256 px: title bar, taskbar, Start, Explorer views), and the
// packaged exe carries it as its icon resource.
//
// The icon is made from build/icon.svg by scripts/make-icon.ts (pnpm icon) and is not tracked,
// so the test makes one into a throwaway folder the same way and reads the ICO's directory; an
// icon already made in build/ is read too. The exe's icon is set by scripts/package.ts through
// the packager's `icon` option; the PE reader below is proved on Electron's own exe, and reads the
// packaged OneTake.exe whenever a package has been built.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { generate, type GenerateResult } from '@uppercut-labs/app-icon-generator';

const root: string = path.join(import.meta.dirname, '..');
const WINDOWS_SIZES: number[] = [16, 24, 32, 48, 256];

/** The square sizes in an ICO file's directory (a width byte of 0 means 256). */
export function icoSizes(bytes: Buffer): number[] {
  assert.equal(bytes.readUInt16LE(0), 0, 'ICO reserved word');
  assert.equal(bytes.readUInt16LE(2), 1, 'ICO type (1 = icon)');
  const count: number = bytes.readUInt16LE(4);
  let sizes: number[] = [];
  for (let i: number = 0; i < count; i += 1) {
    const at: number = 6 + i * 16;
    const width: number = bytes[at] || 256;
    const height: number = bytes[at + 1] || 256;
    assert.equal(width, height, `entry ${i} is not square`);
    sizes.push(width);
  }
  return sizes.sort((a: number, b: number): number => a - b);
}

/** Reads `length` bytes at `offset` of an open file. */
function readAt(fd: number, offset: number, length: number): Buffer {
  const buffer: Buffer<ArrayBuffer> = Buffer.alloc(length);
  fs.readSync(fd, buffer, 0, length, offset);
  return buffer;
}

/**
 * The icon groups (RT_GROUP_ICON) in a PE file's resources, each as the sizes it lists. Reads only
 * the headers and the resource section.
 */
export function exeIconGroups(file: string): number[][] {
  const fd: number = fs.openSync(file, 'r');
  try {
    const head: Buffer<ArrayBufferLike> = readAt(fd, 0, 4096);
    assert.equal(head.toString('latin1', 0, 2), 'MZ', `${file} is not a PE file`);
    const pe: number = head.readUInt32LE(0x3c);
    assert.equal(head.toString('latin1', pe, pe + 4), 'PE\0\0');
    const sections: number = head.readUInt16LE(pe + 6);
    const optionalSize: number = head.readUInt16LE(pe + 20);
    const optional: number = pe + 24;
    const magic: number = head.readUInt16LE(optional);
    const directories: number = optional + (magic === 0x20b ? 112 : 96);
    const resourceRva: number = head.readUInt32LE(directories + 2 * 8);
    const resourceSize: number = head.readUInt32LE(directories + 2 * 8 + 4);
    if (!resourceRva) return [];
    const table: number = optional + optionalSize;
    let section: { rva: number; size: number; raw: number } | null = null;
    for (let i: number = 0; i < sections; i += 1) {
      const at: number = table + i * 40;
      const rva: number = head.readUInt32LE(at + 12);
      const size: number = Math.max(head.readUInt32LE(at + 8), head.readUInt32LE(at + 16));
      if (resourceRva >= rva && resourceRva < rva + size) section = { rva, size, raw: head.readUInt32LE(at + 20) };
    }
    assert.ok(section, 'no section holds the resource directory');
    const base: number = section.raw + (resourceRva - section.rva);
    const rsrc: Buffer<ArrayBufferLike> = readAt(fd, base, Math.max(resourceSize, section.size - (resourceRva - section.rva)));
    const entries = (at: number): { id: number; offset: number }[] => {
      const named: number = rsrc.readUInt16LE(at + 12);
      const ids: number = rsrc.readUInt16LE(at + 14);
      return Array.from({ length: named + ids }, (_: unknown, i: number): { id: number; offset: number } => ({ id: rsrc.readUInt32LE(at + 16 + i * 8), offset: rsrc.readUInt32LE(at + 16 + i * 8 + 4) }));
    };
    const RT_GROUP_ICON: number = 14;
    let groups: number[][] = [];
    for (const type of entries(0)) {
      if (type.id !== RT_GROUP_ICON || !(type.offset & 0x80000000)) continue;
      for (const name of entries(type.offset & 0x7fffffff)) {
        const languages: { id: number; offset: number }[] = name.offset & 0x80000000 ? entries(name.offset & 0x7fffffff) : [name];
        for (const language of languages) {
          if (language.offset & 0x80000000) continue;
          const dataRva: number = rsrc.readUInt32LE(language.offset);
          const dataSize: number = rsrc.readUInt32LE(language.offset + 4);
          const dir: Buffer<ArrayBufferLike> = readAt(fd, section.raw + (dataRva - section.rva), dataSize);
          const count: number = dir.readUInt16LE(4);
          groups.push(Array.from({ length: count }, (_: unknown, i: number): number => dir[6 + i * 14] || 256).sort((a: number, b: number): number => a - b));
        }
      }
    }
    return groups;
  } finally {
    fs.closeSync(fd);
  }
}

function missing(sizes: number[]): number[] {
  return WINDOWS_SIZES.filter((s: number): boolean => !sizes.includes(s));
}

test('the Windows icon made from build/icon.svg holds 16, 24, 32, 48 and 256 px images', async (t: test.TestContext): Promise<void> => {
  const dir: string = fs.mkdtempSync(path.join(os.tmpdir(), 'onetake-icon-'));
  t.after((): void => fs.rmSync(dir, { recursive: true, force: true }));
  const { files }: GenerateResult = await generate(path.join(root, 'build', 'icon.svg'), { outDir: dir, targets: ['ico'] });
  const found: string = files.find((f: string): boolean => f.endsWith('.ico')) ?? 'icon.ico';
  const ico: string = path.isAbsolute(found) ? found : path.join(dir, found);
  const sizes: number[] = icoSizes(fs.readFileSync(ico));
  assert.deepEqual(missing(sizes), [], `icon.ico has ${sizes.join(', ')} px; Windows needs ${WINDOWS_SIZES.join(', ')}`);
  const made: string = path.join(root, 'build', 'icon.ico');
  if (fs.existsSync(made)) {
    const madeSizes: number[] = icoSizes(fs.readFileSync(made));
    assert.deepEqual(missing(madeSizes), [], `build/icon.ico has ${madeSizes.join(', ')} px; run pnpm icon`);
  }
});

test('packaging gives the Windows exe build/icon.ico as its icon resource', (): void => {
  const source: string = fs.readFileSync(path.join(root, 'scripts', 'package.ts'), 'utf8');
  assert.match(source, /win32:\s*'build\/icon\.ico'/, 'scripts/package.ts must pick build/icon.ico for win32');
  assert.match(source, /^\s*icon:\s*join\(root,\s*icon\),/m, "scripts/package.ts must pass the icon to the packager (icon: join(root, icon)), which writes the exe's icon resource");
});

test('the PE reader finds the icon group in an exe, and the packaged exe carries every size', { skip: process.platform !== 'win32' && 'Windows only' }, (): void => {
  const electron: string = createRequire(import.meta.url)('electron');
  const groups: number[][] = exeIconGroups(electron);
  assert.ok(groups.length >= 1 && groups[0]?.length, `no icon group found in ${electron}`);
  const out: string = path.join(root, 'out');
  let packaged: string[] = [];
  if (fs.existsSync(out)) {
    for (const entry of fs.readdirSync(out, { withFileTypes: true })) {
      const exe: string = path.join(out, entry.name, 'OneTake.exe');
      if (entry.isDirectory() && fs.existsSync(exe)) packaged.push(exe);
    }
  }
  for (const exe of packaged) {
    const sizes: number[] = exeIconGroups(exe)[0] ?? [];
    assert.deepEqual(missing(sizes), [], `${exe}'s icon has ${sizes.join(', ')} px; Windows needs ${WINDOWS_SIZES.join(', ')}`);
  }
});
