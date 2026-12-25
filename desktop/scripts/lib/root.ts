// The project root, for every script: two folders above this file.
import { resolve } from 'node:path';

export const root: string = resolve(import.meta.dirname, '..', '..');
