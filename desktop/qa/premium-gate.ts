// The verdict on the typing and palette measurements (electron/qa.ts, qa/typing.ts).
//
// @uppercut-labs/electron-qa-measurements reports numbers and does not decide what is good
// enough. These limits decide: every key to paint at the 95th percentile in 50 ms or less over
// at least 200 keys and never over 100 ms, no frame over 50 ms while keys are typed,
// the palette within 50 ms, and the window never focused by a test.
// Passing them earns "passes the automated checks", not the word premium: that takes a
// person's verdict after real use.
import type { PaletteResult, Stats, TypingResult } from '@uppercut-labs/electron-qa-measurements';

/** What the page reported of frames over 50 ms during a typing run (electron/qa.ts, withLongFrames). */
export interface LongFrameRun {
  /** The entry types the page could observe; empty means it could not watch for long frames. */
  observed: string[];
  frames: { kind: string; durationMs: number; scriptMs: number; renderMs: number }[];
  worstMs: number;
}

export interface GateInput {
  typing: Record<string, TypingResult>;
  /** Per typing run, the frames over 50 ms. */
  longFrames?: Record<string, LongFrameRun>;
  palette: PaletteResult;
  windowFocusedAfterTyping?: boolean;
}

export interface GateCheck {
  name: string;
  passed: boolean;
  reason?: string;
}

export interface GateResult {
  passed: boolean;
  checks: GateCheck[];
  reasons: string[];
  /** Where the limits come from. */
  judgedBy: 'qa/premium-gate.ts';
  summary: string;
}

/** The limits, in ms, and the fewest typed keys a verdict needs. */
export const PUBLISHED = { typingMinSamples: 200, typingP95Ms: 50, typingMaxMs: 100, paletteMaxMs: 50, longFrameMs: 50 };

/** No frame or task over 50 ms while keys are typed. */
function longFrameCheck(name: string, run: LongFrameRun | undefined): GateCheck {
  const label = `no frame over ${PUBLISHED.longFrameMs} ms, ${name}`;
  if (!run) return { name: label, passed: false, reason: 'not observed' };
  if (!run.observed.includes('long-animation-frame') && !run.observed.includes('longtask')) return { name: label, passed: false, reason: 'the page cannot observe long frames' };
  const over = run.frames.filter((f) => f.durationMs > PUBLISHED.longFrameMs);
  if (!over.length) return { name: label, passed: true };
  const worst = over.reduce((a, b) => (b.durationMs > a.durationMs ? b : a));
  return { name: label, passed: false, reason: `${over.length} over ${PUBLISHED.longFrameMs} ms, worst ${Math.round(worst.durationMs)} ms (script ${worst.scriptMs} ms, rendering ${worst.renderMs} ms)` };
}

function typingCheck(name: string, latency: Stats): GateCheck {
  const { samples, p95, max } = latency;
  if (samples < PUBLISHED.typingMinSamples) return { name: `typing ${name}`, passed: false, reason: `${samples} samples, at least ${PUBLISHED.typingMinSamples} needed` };
  if ((p95 ?? Infinity) > PUBLISHED.typingP95Ms) return { name: `typing ${name}`, passed: false, reason: `p95 ${p95} ms over ${PUBLISHED.typingP95Ms} ms` };
  if ((max ?? Infinity) > PUBLISHED.typingMaxMs) return { name: `typing ${name}`, passed: false, reason: `max ${max} ms over ${PUBLISHED.typingMaxMs} ms` };
  return { name: `typing ${name}`, passed: true };
}

/** The verdict by the published limits. */
export function judgePublished(input: GateInput): Omit<GateResult, 'judgedBy' | 'summary'> {
  const checks = Object.entries(input.typing).map(([name, result]) => typingCheck(name, result.latency));
  if (input.longFrames) for (const name of Object.keys(input.typing)) checks.push(longFrameCheck(name, input.longFrames[name]));
  const { open } = input.palette;
  checks.push(
    open.samples > 0 && (open.max ?? Infinity) <= PUBLISHED.paletteMaxMs
      ? { name: 'palette', passed: true }
      : { name: 'palette', passed: false, reason: open.samples ? `slowest open ${open.max} ms over ${PUBLISHED.paletteMaxMs} ms` : 'the palette never opened' },
  );
  if (input.windowFocusedAfterTyping !== undefined) checks.push(input.windowFocusedAfterTyping ? { name: 'window never focused', passed: false, reason: 'the window had focus after typing' } : { name: 'window never focused', passed: true });
  if (!Object.keys(input.typing).length) checks.push({ name: 'typing', passed: false, reason: 'no typing run' });
  const reasons = checks.filter((c) => !c.passed).map((c) => `${c.name}: ${c.reason ?? 'failed'}`);
  return { passed: reasons.length === 0, checks, reasons };
}

/** The verdict, with a one-line-per-check summary. */
export async function judge(input: GateInput): Promise<GateResult> {
  const result = judgePublished(input);
  const summary = [...result.checks.map((c) => `${c.passed ? 'pass' : 'FAIL'}  ${c.name}${c.reason ? `: ${c.reason}` : ''}`), result.passed ? 'typing gate: passed' : 'typing gate: FAILED'].join('\n');
  return { ...result, judgedBy: 'qa/premium-gate.ts', summary };
}
