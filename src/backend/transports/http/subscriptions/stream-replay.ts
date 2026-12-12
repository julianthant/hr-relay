import type { UnstampedChange, UnstampedPublication } from "./stream-outbox.js";

const CURSOR_PATTERN = /^pc:([1-9]\d*)$/;

export type RetainedEntry =
  | { readonly cursorNumber: number; readonly kind: "change"; readonly day: string; readonly change: UnstampedChange }
  | { readonly cursorNumber: number; readonly kind: "publication"; readonly publication: UnstampedPublication }
  | { readonly cursorNumber: number; readonly kind: "snapshot" };

export function cursorNumber(cursor: string): number | undefined {
  const match = CURSOR_PATTERN.exec(cursor);
  return match === null ? undefined : Number(match[1]);
}

export class StreamReplay {
  readonly #retention: number;
  #retained: RetainedEntry[] = [];
  #evictedThrough = 0;

  constructor(retention: number) {
    this.#retention = retention;
  }

  retain(entry: RetainedEntry): void {
    this.#retained.push(entry);
    while (this.#retained.length > this.#retention) {
      const evicted = this.#retained.shift();
      if (evicted !== undefined) this.#evictedThrough = evicted.cursorNumber;
    }
  }

  reset(): void {
    this.#retained = [];
    this.#evictedThrough = 0;
  }

  after(presented: number): readonly RetainedEntry[] | undefined {
    return presented < this.#evictedThrough ? undefined : this.#retained.filter(entry => entry.cursorNumber > presented);
  }
}
