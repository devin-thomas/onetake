// Which folder Open folder and Show in folder may hand the system. shell.openPath opens whatever
// it is given the way a double-click would, so an output_directory that names a program or a
// document would run or open it: only a folder that exists is opened.
import fs from 'node:fs';
import type { Problem } from '../../src/bridge.ts';
import { lastName } from './recording.ts';

export type FolderToOpen = { ok: true; folder: string } | { ok: false; problem: Problem };

/** The output folder when it is a folder that exists; otherwise the problem the page shows. */
export function folderToOpen(folder: string | null): FolderToOpen {
  if (!folder) return { ok: false, problem: { code: 'DESTINATION_UNSET', details: 'No output folder is set.' } };
  let stats: fs.Stats;
  try {
    stats = fs.statSync(folder);
  } catch {
    return { ok: false, problem: { code: 'DESTINATION_MISSING', details: `${lastName(folder)} does not exist.` } };
  }
  if (!stats.isDirectory()) return { ok: false, problem: { code: 'DESTINATION_MISSING', details: `${lastName(folder)} is not a folder.` } };
  return { ok: true, folder };
}
