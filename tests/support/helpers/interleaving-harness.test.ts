import { expect, it } from "vitest";
import { runCloseInterleavings, walkFinishSteps } from "./interleaving-harness.js";

it("rejects a finish that does not await work", async () => {
  await expect(walkFinishSteps(["work"], hold => {
    void hold("work", async () => {})();
    return async () => {};
  })).rejects.toThrow("finish settled during work");
});

it.each([
  { fault: "skips the last release", calls: ["runtime"], message: "finish settled before profile" },
  { fault: "reverses release order", calls: ["profile", "runtime"], message: "expected runtime, reached profile" },
])("rejects a body that $fault", async ({ calls, message }) => {
  await expect(walkFinishSteps(["runtime", "profile"], hold => {
    const work = async () => {
      for (const name of calls) await hold(name, async () => {})();
    };
    const finished = work();
    return () => finished;
  })).rejects.toThrow(message);
});

it("rejects a repeated finish that settles while the last release is held", async () => {
  await expect(walkFinishSteps(["runtime", "profile"], hold => {
    let releasingProfile = false;
    const work = async () => {
      await hold("runtime", async () => {})();
      releasingProfile = true;
      await hold("profile", async () => {})();
    };
    const finished = work();
    return () => releasingProfile ? Promise.resolve() : finished;
  })).rejects.toThrow("finish settled during profile");
});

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
