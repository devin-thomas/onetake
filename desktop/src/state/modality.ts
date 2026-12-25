import { useSyncExternalStore } from 'react';

// Tracks whether the last action came from the keyboard or a pointer, and
// whether the window is active. Both are mirrored onto <html> so CSS can skip
// entrance motion for keyboard actions and dim the title bar when inactive.

export type Modality = 'keyboard' | 'pointer';

let modality: Modality = 'pointer';
let listeners: Set<() => void> = new Set<() => void>();

function set(next: Modality): void {
  if (next === modality) return;
  modality = next;
  document.documentElement.dataset['modality'] = next;
  listeners.forEach((l: () => void): void => l());
}

export function installWindowTracking(): void {
  let root: HTMLElement = document.documentElement;
  root.dataset['modality'] = modality;
  root.dataset['window'] = 'active';
  window.addEventListener(
    'keydown',
    (event: KeyboardEvent): void => {
      if (event.key !== 'Shift' && event.key !== 'Control' && event.key !== 'Alt' && event.key !== 'Meta') {
        set('keyboard');
      }
    },
    true,
  );
  window.addEventListener('pointerdown', (): void => set('pointer'), true);
  window.addEventListener('pointermove', (): void => set('pointer'), { capture: true, passive: true });
  window.addEventListener('blur', (): void => {
    root.dataset['window'] = 'inactive';
  });
  window.addEventListener('focus', (): void => {
    root.dataset['window'] = 'active';
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function useModality(): Modality {
  return useSyncExternalStore(subscribe, (): Modality => modality, (): Modality => modality);
}
