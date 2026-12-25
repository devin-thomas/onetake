// What an unknown thrown value says, for messages and reports. Strict TypeScript types a caught
// value as `unknown`; these read it without assuming it is an Error.

/** The Node error code ("ENOENT", "ECONNREFUSED"), when the value carries one. */
export function codeOf(error: unknown): string | undefined {
  const code: unknown = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
}

/** The message of an Error, or the value as text. */
export function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error));
}

/** The stack of an Error, or the value as text. */
export function stackOf(error: unknown): string {
  return (error instanceof Error ? (error.stack ?? error.message) : String(error));
}
