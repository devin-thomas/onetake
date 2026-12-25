// The speech models in the page's own words: the offer in the take area, the Settings row and
// a download's failures. The shell sends a state and byte counts (src/bridge.ts SpeechModels);
// sizes are shown the way Windows counts them (1024-based, "MB" and "GB").
import type { SpeechModels } from '../bridge';

const MB: number = 1024 * 1024;
const GB: number = 1024 * MB;

/** 751094240 -> "716 MB"; 1490602816 -> "1.4 GB". */
export function size(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / MB))} MB`;
}

/** "412 MB of 1.4 GB": a download's progress. */
export function progress(done: number, total: number): string {
  return `${size(done)} of ${size(total)}`;
}

/** The widest progress text, so the numbers sit in a box that never changes width. */
export const PROGRESS_WIDTH: string = `${progress(1023 * MB, 1023 * MB).length}ch`;

/** What each download failure means, by its code. */
const FAILURE: Record<string, string> = {
  DOWNLOAD_FAILED: 'The speech models couldn’t be downloaded. Check your internet connection and try again.',
  DOWNLOAD_MISMATCH: 'The download wasn’t the file OneTake expects, so it was discarded. Try again.',
  MODELS_UNWRITABLE: 'OneTake couldn’t save the speech models in its folder.',
  MODELS_BUSY: 'Another download of the speech models is running. Try again once it ends.',
};

/** The sentence for a failed download, by its code. */
export function failure(code: string, bytes: number): string {
  if (code === 'MODELS_NO_SPACE') return `There isn’t enough free space for the speech models, which need about ${size(bytes)}. Free up some space and try again.`;
  return FAILURE[code] ?? 'The speech models couldn’t be downloaded.';
}

/** The offer in the take area: why the models are wanted, with what a download takes. */
export function offer(models: Extract<SpeechModels, { state: 'needed' }>): string {
  if (models.damaged) return `A speech model is damaged, so your words can’t show until it is downloaded again (${size(models.bytes)}).`;
  return `Your words can show as you speak once two speech models are downloaded (${size(models.bytes)}).`;
}

/** The Settings row's sentence, for every state but a download in progress (which shows its bar). */
export function status(models: Exclude<SpeechModels, { state: 'downloading' }>): string {
  switch (models.state) {
    case 'checking':
      return 'Checking the speech models';
    case 'ready':
      return 'Installed. Your words show as you speak and are saved beside each take.';
    case 'needed':
      return models.damaged ? `A model is damaged, so your words can’t show until it is downloaded again (${size(models.bytes)}).` : `Not installed. Your words show once two models are downloaded (${size(models.bytes)}).`;
    case 'failed':
      return failure(models.problem.code, models.bytes);
    case 'unavailable':
      return 'Words aren’t available in this copy of OneTake.';
  }
}
