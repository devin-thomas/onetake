// Numbers as a person reads them. Every live number is drawn in tabular numerals inside a box
// of fixed width, so these return strings of a known shape.

/** 65.43 -> "1:05.4". Tenths are cut, never rounded up, so a clock never runs ahead. */
export function clock(seconds: number): string {
  const tenths: number = Math.max(0, Math.floor(seconds * 10 + 1e-6));
  const minutes: number = Math.floor(tenths / 600);
  const rest: number = tenths - minutes * 600;
  const whole: number = Math.floor(rest / 10);
  return `${minutes}:${String(whole).padStart(2, '0')}.${rest % 10}`;
}

/** Time left in a timed take, rounded up to the tenth, so it reads 0:00.0 only at the end. */
export function remaining(target: number, seconds: number): string {
  const left: number = Math.max(0, target - seconds);
  return clock(Math.ceil(left * 10 - 1e-6) / 10);
}

/** 5.25 -> "5.25 seconds"; 1 -> "1 second". */
export function seconds(value: number): string {
  const rounded: number = Math.round(value * 100) / 100;
  return `${rounded} ${rounded === 1 ? 'second' : 'seconds'}`;
}

/** A take's length, rounded to the tenth the same way wherever it is shown (Saved and Review). */
export function length(value: number): number {
  return Math.round(value * 10) / 10;
}

/** 3 -> "3.0 s"; 2.34 -> "2.3 s": one decimal, for the take's facts. */
export function shortSeconds(value: number): string {
  return `${length(value).toFixed(1)} s`;
}

/** 48000 -> "48 kHz"; 44100 -> "44.1 kHz". */
export function rate(hz: number): string {
  return `${Math.round(hz / 100) / 10} kHz`;
}

export function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}
