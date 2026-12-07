export function contains(error: unknown, expected: unknown): boolean {
  const pending: unknown[] = [error], seen = new Set<unknown>();
  while (pending.length) {
    const value = pending.pop(); if (seen.has(value)) continue; seen.add(value);
    if (value instanceof AggregateError) { const errors: readonly unknown[] = value.errors; pending.push(...errors); }
    if (value instanceof Error) pending.push(value.cause);
  }
  return seen.has(expected);
}
