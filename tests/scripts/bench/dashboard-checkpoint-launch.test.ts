import { createServer, type Server } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";

const builds = vi.hoisted(() => [] as { pins?: readonly number[]; lockPort?: number }[]);

vi.mock("../../../scripts/build/backend.js", () => ({
  buildRelay: (options: { pins?: readonly number[]; lockPort?: number }) => { builds.push(options); return Promise.resolve("generation"); },
  buildBackend: () => Promise.resolve("serve-generation"),
}));

const held: Server[] = [];
afterEach(async () => {
  builds.length = 0;
  await Promise.all(held.splice(0).map(server => new Promise(resolve => { server.close(resolve); })));
});

async function occupy(port: number): Promise<void> {
  const server = createServer();
  await new Promise<void>(resolve => {
    server.once("error", () => { resolve(); });
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => { held.push(server); resolve(); });
  });
}

it.each([
  ["the pid it is given", 4242, [4242]],
  ["its own pid by default", undefined, [process.pid]],
])("pins the built serve bundle to %s", async (_title, pin, expected) => {
  const { checkpointServe } = await import("../../../scripts/bench/dashboard-checkpoint-launch.js");
  await (pin === undefined ? checkpointServe("bundle", "private") : checkpointServe("bundle", "private", pin));
  expect(builds.map(build => build.pins)).toEqual([expected]);
});

it("refuses a pin that names no process", async () => {
  const { checkpointServe } = await import("../../../scripts/bench/dashboard-checkpoint-launch.js");
  await expect(checkpointServe("bundle", "private", Number.NaN)).rejects.toThrow();
});

it("builds a seeded bundle under a private lock while an installed Relay holds its launcher port", async () => {
  const installed = Object.values(runtimeProfiles).map(profile => profile.launcherLockPort);
  for (const port of installed) await occupy(port);
  const { checkpointServe } = await import("../../../scripts/bench/dashboard-checkpoint-launch.js");
  await checkpointServe("bundle", "private");
  const [build] = builds;
  expect(build?.lockPort).toBeTypeOf("number");
  expect(installed).not.toContain(build?.lockPort);
});

it.each(["development", "staging"] as const)("builds a %s copy bundle under that profile's own launcher lock", async profile => {
  const { checkpointServe } = await import("../../../scripts/bench/dashboard-checkpoint-launch.js");
  await checkpointServe("bundle", profile);
  expect(builds.map(build => build.lockPort)).toEqual([runtimeProfiles[profile].launcherLockPort]);
});

it("needs no build for a source run", async () => {
  const { checkpointServe } = await import("../../../scripts/bench/dashboard-checkpoint-launch.js");
  expect(await checkpointServe("tsx", "private")).toEqual({ entry: "dashboard-checkpoint-serve.ts", execArgv: ["--import", "tsx"] });
  expect(builds).toEqual([]);
});
