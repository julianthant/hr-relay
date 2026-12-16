import { describe, expect, it } from "vitest";
import { createModelBodyCache } from "../../../../../src/backend/storage/sqlite/read-model/body-cache.js";

const first = "run-detail:first", second = "run-detail:second";
const item = (key: typeof first | typeof second, size: number) => ({ key, value: { body: "x".repeat(size) }, pinned: true });
const replacements = [[60, 40], [40, 60]].flatMap(sizes => ([[first, second], [second, first]] as const).map(order => ({ sizes, order })));

function pinnedPair() {
  const cache = createModelBodyCache<{ readonly body: string }>(100);
  cache.apply([], [item(first, 50), item(second, 50)]);
  return cache;
}

describe("model body cache", () => {
  it.each(replacements)("replaces two pins with $sizes in the order $order when the final set fits", ({ sizes: [a = 0, b = 0], order }) => {
    const cache = pinnedPair();
    const next = { [first]: a, [second]: b };
    expect(cache.apply([], order.map(key => item(key, next[key])))).toEqual([]);
    expect(cache.get(first)?.body).toHaveLength(a);
    expect(cache.get(second)?.body).toHaveLength(b);
  });

  it("releases a removed pin before charging the frame's pins", () => {
    const cache = pinnedPair();
    cache.apply([first], [item(second, 100)]);
    expect(cache.get(first)).toBeUndefined();
    expect(cache.get(second)?.body).toHaveLength(100);
  });

  it("refuses a final pinned set over the limit and keeps every previous body", () => {
    const cache = pinnedPair();
    expect(() => cache.apply([], [item(second, 40), item(first, 61)])).toThrow("dashboard-read-model-pinned-body-limit");
    expect(cache.get(first)?.body).toHaveLength(50);
    expect(cache.get(second)?.body).toHaveLength(50);
  });
});
