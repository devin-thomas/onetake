import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import config from '../../app.config.json';
import { read, write } from './storage';

// The cue: the one text a person types, kept as the page's draft so a crash or a restart keeps it, never in the settings
// file and never sent to the shell's tool. Every change is saved within 250 ms, and at once when
// the window loses focus or is hidden, so a kill loses at most the last moment of typing
// (qa/kill-test.ts checks this in the real shell). electron/main.ts keeps the same key.

export const CUE_KEY: string = `${config.storagePrefix}.draft.v1`;

type StoredCue = {
  v: 1;
  cue: string;
  savedAt: number | null;
};

function restore(): string {
  const stored: StoredCue | null = read<StoredCue>(CUE_KEY);
  return stored?.v === 1 && typeof stored.cue === 'string' ? stored.cue : '';
}

export function useCue(): { cue: string; blank: boolean; set: Dispatch<SetStateAction<string>> } {
  const [cue, setCue]: [string, Dispatch<SetStateAction<string>>] = useState(restore);
  const restored: RefObject<boolean> = useRef(true);
  const lastSave: RefObject<number> = useRef(0);

  useEffect((): (() => void) | undefined => {
    // The first run is the restored state itself: nothing new to save.
    if (restored.current) {
      restored.current = false;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const save = (): void => {
      timer = null;
      lastSave.current = performance.now();
      write(CUE_KEY, { v: 1, cue, savedAt: cue ? Date.now() : null } satisfies StoredCue);
    };
    const flush = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        save();
      }
    };
    const sinceLast: number = performance.now() - lastSave.current;
    timer = setTimeout(save, Math.min(200, Math.max(30, 250 - sinceLast)));
    window.addEventListener('blur', flush);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', flush);
    return (): void => {
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener('blur', flush);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', flush);
    };
  }, [cue]);

  return { cue, blank: cue === '', set: setCue };
}
