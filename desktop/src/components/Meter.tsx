import { useRef, type ReactElement, type RefObject } from 'react';

// The input level as a live meter, not a progress bar: segmented, the full width of the take
// area, with a peak mark that holds the loudest moment for a second. The bar is drawn straight
// from the latest value with no transition or animation, so it never trails the sound.
// Clipping is said in words beside the clock, never by colour alone.

const HOLD_MS: number = 1000;

export function Meter({ peak, clipped }: { peak: number; clipped: boolean }): ReactElement {
  // The peak mark is kept in a ref between frames, so this component opts out of the compiler's memoisation.
  'use no memo';
  const value: number = Math.round(Math.min(1, Math.max(0, peak)) * 100);
  const hold: RefObject<{ value: number; at: number }> = useRef({ value: 0, at: 0 });
  const now: number = performance.now();
  if (value >= hold.current.value || now - hold.current.at > HOLD_MS) hold.current = { value, at: now };
  return (
    <div className="meter" role="meter" aria-label="Input level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={value} aria-valuetext={`${value}%${clipped ? ', clipped' : ''}`} data-meter="">
      <span className="meter-fill" data-hot={peak >= 0.999 ? '' : undefined} style={{ transform: `scaleX(${value / 100})` }} />
      {hold.current.value > 0 && <span className="meter-peak" data-hot={clipped ? '' : undefined} style={{ left: `calc(${hold.current.value}% - 2px)` }} aria-hidden="true" />}
    </div>
  );
}
