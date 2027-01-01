import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

export type HoldDependency = <Args extends unknown[], Result>(
  name: string, dependency: (...args: Args) => Promise<Result>,
) => (...args: Args) => Promise<Result>;

type Scenario<Result> = {
  open(): Promise<Result>;
  close(): void | Promise<void>;
  stillHeld(opening: Promise<Result>): readonly string[] | Promise<readonly string[]>;
  dispose(): void | Promise<void>;
};

type CreateScenario<Result> = (hold: HoldDependency) => Scenario<Result> | Promise<Scenario<Result>>;

function recordSteps(target?: number) {
  const calls: string[] = [];
  const reached = Promise.withResolvers<true>();
  const release = Promise.withResolvers<void>();
  const hold: HoldDependency = (name, dependency) => async (...args) => {
    const step = calls.push(name);
    try { return await dependency(...args); }
    finally {
      if (step === target) {
        reached.resolve(true);
        await release.promise;
      }
    }
  };
  return { calls, reached: reached.promise, release: release.resolve, hold };
}

async function discoverSteps<Result>(create: CreateScenario<Result>): Promise<string[]> {
  const steps = recordSteps();
  const scenario = await create(steps.hold);
  try {
    await scenario.open();
    if (steps.calls.length === 0) throw new Error("open reached no async dependencies");
    return steps.calls;
  } finally { await scenario.dispose(); }
}

async function closeAtStep<Result>(create: CreateScenario<Result>, index: number, name: string): Promise<void> {
  const steps = recordSteps(index);
  const scenario = await create(steps.hold);
  const label = `step ${index} (${name})`;
  try {
    const opening = Promise.resolve().then(() => scenario.open());
    const settledOpen = Promise.allSettled([opening]);
    const reached = await Promise.race([steps.reached, settledOpen.then(() => false)]);
    if (!reached) throw new Error(`${label}: open settled before dependency call`);
    const closing = Promise.resolve().then(() => scenario.close());
    const settledClose = Promise.allSettled([closing]);
    await setImmediate();
    steps.release();
    const [[closed]] = await Promise.all([settledClose, settledOpen]);
    if (steps.calls[index - 1] !== name) throw new Error(`${label}: reached ${steps.calls[index - 1]} instead`);
    if (closed.status === "rejected") throw new Error(`${label}: close rejected`, { cause: closed.reason });
    const held = await scenario.stillHeld(opening);
    if (held.length > 0) throw new Error(`${label}: still held: ${held.join(", ")}`);
  } finally {
    steps.release();
    await scenario.dispose();
  }
}

export async function runCloseInterleavings<Result>(create: CreateScenario<Result>): Promise<void> {
  const names = await discoverSteps(create);
  for (const [index, name] of names.entries()) await closeAtStep(create, index + 1, name);
}

export async function walkFinishSteps(steps: readonly string[], start: (hold: HoldDependency) => () => Promise<void>) {
  const pauses = steps.map(name => ({ name, reached: Promise.withResolvers<string>(), release: Promise.withResolvers<void>() }));
  const observed: string[] = [];
  const hold: HoldDependency = (name, dependency) => {
    if (!steps.includes(name)) return dependency;
    return async (...args) => {
      const pause = pauses[observed.push(name) - 1];
      try { return await dependency(...args); }
      finally {
        pause?.reached.resolve(name);
        await pause?.release.promise;
      }
    };
  };
  const finish = start(hold);
  assert.ok(finish);
  const finished = finish();
  const finishes = [finished];
  let settled = false;
  const markSettled = () => { settled = true; };
  const done = finished.then(markSettled, markSettled);
  try {
    for (const [index, pause] of pauses.entries()) {
      const actual = await Promise.race([pause.reached.promise, done]);
      assert.ok(actual, `finish settled before ${pause.name}`);
      assert.equal(actual, pause.name, `expected ${pause.name}, reached ${actual}`);
      const closing = finish();
      finishes.push(closing);
      void closing.then(markSettled, markSettled);
      await setImmediate();
      assert.equal(settled, false, `finish settled during ${pause.name}`);
      assert.equal(observed.length, index + 1, `overlapping calls during ${pause.name}`);
      pause.release.resolve();
    }
    await Promise.all(finishes);
    assert.deepEqual(observed, steps);
  } finally {
    for (const pause of pauses) pause.release.resolve();
    await finished;
  }
}
