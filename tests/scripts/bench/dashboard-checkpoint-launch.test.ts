import { expect, it, vi } from "vitest";

const pins = vi.hoisted(() => [] as (readonly number[] | undefined)[]);

vi.mock("../../../scripts/build/backend.js", () => ({
  buildRelay: (options: { pins?: readonly number[] }) => { pins.push(options.pins); return Promise.resolve("generation"); },
  buildBackend: () => Promise.resolve("serve-generation"),
}));

it.each([
  ["the pid it is given", 4242, [4242]],
  ["its own pid by default", undefined, [process.pid]],
])("pins the built serve bundle to %s", async (_title, pin, expected) => {
  const { checkpointServe } = await import("../../../scripts/bench/dashboard-checkpoint-launch.js");
  pins.length = 0;
  await (pin === undefined ? checkpointServe("bundle") : checkpointServe("bundle", pin));
  expect(pins).toEqual([expected]);
});

it("refuses a pin that names no process", async () => {
  const { checkpointServe } = await import("../../../scripts/bench/dashboard-checkpoint-launch.js");
  await expect(checkpointServe("bundle", Number.NaN)).rejects.toThrow();
});
