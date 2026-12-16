import { expect, it } from "vitest";
import { runCloseInterleavings } from "./interleaving-harness.js";

it("reports the first dependency where close misses a resource held by an in-flight open", async () => {
  await expect(runCloseInterleavings(hold => {
    let held = false, opened = false;
    const acquire = hold("acquire handle", () => { held = true; return Promise.resolve(); });
    return {
      async open() { await acquire(); opened = true; },
      close() { if (opened) held = false; },
      stillHeld: () => held ? ["fixture handle"] : [],
      dispose() { held = false; },
    };
  })).rejects.toThrow("step 1 (acquire handle): still held: fixture handle");
});

it("closes at every call, including repeated calls to a dependency, when close waits for open", async () => {
  const interrupted: number[] = [];
  await runCloseInterleavings(hold => {
    const handles = new Set<number>();
    let opening: Promise<void> | undefined;
    const acquire = hold("acquire handle", (id: number) => { handles.add(id); return Promise.resolve(); });
    return {
      open() {
        opening = (async () => {
          await acquire(1);
          await acquire(2);
          await acquire(3);
        })();
        return opening;
      },
      async close() {
        interrupted.push(handles.size);
        await opening;
        handles.clear();
      },
      stillHeld: () => [...handles].map(String),
      dispose() { handles.clear(); },
    };
  });
  expect(interrupted).toEqual([1, 2, 3]);
});

it("fails if an open exercises none of the wrapped dependencies", async () => {
  await expect(runCloseInterleavings(() => ({
    open: () => Promise.resolve(),
    close() {},
    stillHeld: () => [],
    dispose() {},
  }))).rejects.toThrow("open reached no async dependencies");
});
