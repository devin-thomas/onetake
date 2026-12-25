/**
 * Ends a switch that handles every variant of an owned union. A variant added to the union and
 * not handled makes the call fail to type-check; the parameter exists only for that check.
 */
export function assertNever(_value: never): never {
  throw new Error('Unexpected union variant');
}
