import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type Dispatch, type ReactElement, type RefObject, type SetStateAction, type UIEvent } from 'react';
import config from '../../app.config.json';
import type { Transcript } from '../bridge';
import { read, write } from '../state/storage';
import { ScrollThumb } from './controls';

// The transcript shares the cue's box during and after a take: the cue above, the words below.
// The line between them can be dragged (or moved with the arrow keys) and the place is kept; a
// double-click puts it back. Until it is moved, the cue takes the room its text needs, up to half
// the box, and the words have the rest.

export const SPLIT_KEY: string = `${config.storagePrefix}.transcript-split.v1`;

const MIN_SHARE: number = 0.1;
const MAX_SHARE: number = 0.8;
const STEP: number = 0.05;
function clampShare(share: number): number {
  return Math.min(MAX_SHARE, Math.max(MIN_SHARE, share));
}

type StoredSplit = {
  v: 1;
  /** The cue's part of the box, 0.1 to 0.8; null until the person moves the line. */
  cueShare: number | null;
};

function restore(): number | null {
  const stored: StoredSplit | null = read<StoredSplit>(SPLIT_KEY);
  return stored?.v === 1 && typeof stored.cueShare === 'number' && Number.isFinite(stored.cueShare) ? clampShare(stored.cueShare) : null;
}

/** The cue's part of the shared box, and a setter that saves it. */
export function useSplit(): [number | null, (share: number | null) => void] {
  const [share, setShare]: [number | null, Dispatch<SetStateAction<number | null>>] = useState(restore);
  return [
    share,
    (next: number | null): void => {
      const value: number | null = next === null ? null : clampShare(next);
      setShare(value);
      write(SPLIT_KEY, { v: 1, cueShare: value } satisfies StoredSplit);
    },
  ];
}

/** Style for the cue's part: its chosen share, or its own height up to half the box. */
export function cueStyle(share: number | null): CSSProperties {
  return (share === null ? {} : { flexBasis: `${share * 100}%`, maxHeight: 'none' });
}

/** The line between the cue and the words. */
export function SplitLine({ box, share, onShare }: { box: React.RefObject<HTMLElement | null>; share: number | null; onShare: (share: number | null) => void }): ReactElement {
  const drag: RefObject<{ top: number; height: number } | null> = useRef<{ top: number; height: number } | null>(null);
  const current = (): number => {
    if (share !== null) return share;
    const el: HTMLElement | null = box.current;
    const cue: HTMLElement | null | undefined = el?.querySelector<HTMLElement>('.cue-part');
    return el && cue ? cue.offsetHeight / Math.max(1, el.clientHeight) : 0.5;
  };
  const move = (event: PointerEvent<HTMLDivElement>): void => {
    if (!drag.current) return;
    onShare((event.clientY - drag.current.top) / drag.current.height);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const keys: Record<string, number> = { ArrowUp: -STEP, ArrowDown: STEP, PageUp: -0.2, PageDown: 0.2 };
    const delta: number | undefined = keys[event.key];
    if (delta !== undefined) onShare(current() + delta);
    else if (event.key === 'Home') onShare(MIN_SHARE);
    else if (event.key === 'End') onShare(MAX_SHARE);
    else return;
    event.preventDefault();
  };
  return (
    <div
      className="split-line"
      role="separator"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-label="Transcript size"
      aria-valuemin={Math.round(MIN_SHARE * 100)}
      aria-valuemax={Math.round(MAX_SHARE * 100)}
      aria-valuenow={Math.round(current() * 100)}
      onPointerDown={(event: PointerEvent<HTMLDivElement>): void => {
        const el: HTMLElement | null = box.current;
        if (!el || event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const rect: DOMRect = el.getBoundingClientRect();
        drag.current = { top: rect.top, height: rect.height };
      }}
      onPointerMove={move}
      onPointerUp={(): void => {
        drag.current = null;
      }}
      onPointerCancel={(): void => {
        drag.current = null;
      }}
      onDoubleClick={(): void => onShare(null)}
      onKeyDown={onKeyDown}
    />
  );
}

/**
 * The words of a take: settled ones in the text colour, the tail that may still change dimmed.
 * The newest line stays in view while the words arrive, unless the person has scrolled up to read;
 * scrolling back to the end follows again.
 */
export function TranscriptPane({ transcript, live }: { transcript: Transcript; live: boolean }): ReactElement {
  const ref: RefObject<HTMLDivElement | null> = useRef<HTMLDivElement>(null);
  const follow: RefObject<boolean> = useRef(true);
  const [above, setAbove]: [boolean, Dispatch<SetStateAction<boolean>>] = useState(false);
  const empty: boolean = !transcript.committed && !transcript.tentative.trim();
  const text: string = transcript.committed + transcript.tentative;
  useLayoutEffect((): void => {
    let el: HTMLDivElement | null = ref.current;
    if (!el) return;
    if (follow.current) el.scrollTop = el.scrollHeight;
    setAbove(el.scrollTop > 2);
  }, [text]);
  let words: ReactNode;
  if (empty) words = <span className="transcript-tentative">Listening</span>;
  else
    words = (
      <>
        {transcript.committed}
        {transcript.tentative && <span className="transcript-tentative">{transcript.tentative}</span>}
      </>
    );
  return (
    <>
      <div
        ref={ref}
        className={`transcript selectable${above ? ' scroll-above' : ''}`}
        data-transcript={transcript.final ? 'final' : 'live'}
        role="region"
        aria-label={live ? 'Live transcript' : 'Transcript'}
        tabIndex={0}
        onScroll={(event: UIEvent<HTMLDivElement>): void => {
          const el: EventTarget & HTMLDivElement = event.currentTarget;
          follow.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
          setAbove(el.scrollTop > 2);
        }}
      >
        <p>{words}</p>
      </div>
      <ScrollThumb target={ref} />
    </>
  );
}
