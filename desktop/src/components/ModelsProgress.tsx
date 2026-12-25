import type { ReactElement } from 'react';
import { PROGRESS_WIDTH, progress } from '../state/models';

// A speech-model download's progress, the same in the take area and in Settings.

/** The download's bar: the share of bytes on disk, drawn without animation (it moves with the bytes). */
export function ModelsBar({ done, total }: { done: number; total: number }): ReactElement {
  const share: number = total > 0 ? Math.min(1, done / total) : 0;
  return (
    <div className="models-bar" role="progressbar" aria-label="Speech models downloaded" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
      <span style={{ transform: `scaleX(${share})` }} />
    </div>
  );
}

/** The download's count in tabular numerals, in a box as wide as the widest count. */
export function ModelsCount({ done, total }: { done: number; total: number }): ReactElement {
  return (
    <span className="models-count" style={{ minWidth: PROGRESS_WIDTH }}>
      {progress(done, total)}
    </span>
  );
}
