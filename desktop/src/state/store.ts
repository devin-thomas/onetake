import { useSyncExternalStore } from 'react';

// A small store outside React. Components read it through useSyncExternalStore,
// whose updates React applies in the same task as the event that caused them,
// so a control's drawing never trails its value by a frame.

export interface Store<T> {
  get(): T;
  set(next: T | ((current: T) => T)): void;
  subscribe(listener: () => void): () => void;
}

export function createStore<T>(initial: T): Store<T> {
  let state: T = initial;
  let listeners: Set<() => void> = new Set<() => void>();
  return {
    get: (): T => state,
    set(next: T | ((current: T) => T)): void {
      const value: T = typeof next === 'function' ? (next as (current: T) => T)(state) : next;
      if (Object.is(value, state)) return;
      state = value;
      listeners.forEach((l: () => void): void => l());
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}

/** Reads one value from a store. The selector must return a primitive or a reference that is stable between changes. */
export function useStore<T, S>(store: Store<T>, selector: (state: T) => S): S {
  return useSyncExternalStore(store.subscribe, (): S => selector(store.get()), (): S => selector(store.get()));
}
