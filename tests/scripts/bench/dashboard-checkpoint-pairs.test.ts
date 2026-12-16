import { rmdirSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLedger } from "../../../scripts/bench/dashboard-checkpoint-captures.js";
import { buildServe, runCheckpointPairs } from "../../../scripts/bench/dashboard-checkpoint-pairs.js";

const calls = vi.hoisted(() => ({
  exec: [] as { command: string; args: readonly string[] }[],
  starts: [] as string[],
  retained: [] as string[],
  refused: new Set<string>(),
  walk: vi.fn(),
}));

const base = "a".repeat(40), head = "b".repeat(40), legacy = "b4751af42556ff067c688a08b41443a0ba9d2256";
const comparison = { captures: createLedger(), base, head, size: { runs: 12, pausedRuns: 2, timelineEntries: 8, notifications: 5, mix: "development" as const },
  pairs: 1, warmReads: 1, output: "/tmp", signal: new AbortController().signal };
const buildEntry = "scripts/bench/dashboard-checkpoint-build.ts", mixEntry = "scripts/bench/seeded-store-native.ts";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: (command: string, args: readonly string[]) => {
    calls.exec.push({ command, args });
    if (command === "git" && args.includes("cat-file") && calls.refused.has(args.at(-1) ?? "")) throw new Error("object unavailable");
    if (command === "git" && args.includes("add")) calls.starts.push(args.at(-2) ?? "");
    return `\n${JSON.stringify({ entry: "/checkout/dist/dashboard-checkpoint/serve.js", execArgv: [] })}\n`;
  },
}));

vi.mock("../../../scripts/bench/dashboard-checkpoint-launch.js", () => ({
  checkpointServe: vi.fn(),
  freeLockPort: () => Promise.resolve(41234),
  trackLoad: () => () => ({}),
  walkLaunch: calls.walk,
}));
vi.mock("../../../scripts/bench/seeded-store.js", () => ({
  withSeededStore: (_size: unknown, use: (workspace: string, retain: () => void) => Promise<unknown>, { checkout }: { checkout: string }) =>
    use(checkout, () => { calls.retained.push(checkout); }),
}));
vi.mock("../../../scripts/bench/dashboard-checkpoint-store.js", () => ({
  openSeededStore: (workspace: string, _size: unknown, retainClone: () => void) => Promise.resolve({ workspace, retainClone }),
}));

beforeEach(() => {
  calls.exec.length = 0;
  calls.starts.length = 0;
  calls.retained.length = 0;
  calls.refused.clear();
  calls.walk.mockResolvedValue({ finish: () => Promise.resolve({}) });
});
afterEach(() => {
  const removed = calls.exec.filter(call => call.command === "git" && call.args.includes("remove")).map(call => call.args.at(-1));
  for (const checkout of calls.starts.filter(path => !removed.includes(path))) rmdirSync(dirname(checkout));
});

it("hands the comparison's own pid to the serve build child, which outlives the build", () => {
  expect(buildServe("/checkout", "bundle")).toEqual({ entry: "/checkout/dist/dashboard-checkpoint/serve.js", execArgv: [] });
  const [call] = calls.exec;
  expect(call?.args).toEqual(["--import", "tsx", buildEntry, "bundle", String(process.pid)]);
});

it.each(["bundle", "tsx"] as const)("checks both commits' build entry and seed mix before any install in %s mode", async shape => {
  await expect(runCheckpointPairs({ ...comparison, shape })).resolves.toMatchObject({ base: [{}], head: [{}] });
  expect(calls.exec.slice(0, 4).map(call => call.args.at(-1)))
    .toEqual([`${base}:${buildEntry}`, `${base}:${mixEntry}`, `${head}:${buildEntry}`, `${head}:${mixEntry}`]);
  expect(calls.exec.filter(call => call.command === "npm").map(call => call.args)).toEqual([["ci"], ["run", "web:build"], ["ci"], ["run", "web:build"]]);
});

it.each([
  ["base", "bundle"], ["head", "bundle"], ["base", "tsx"], ["head", "tsx"],
] as const)("refuses the old %s build contract in %s mode before creating either checkout", async (side, shape) => {
  calls.refused.add(`${legacy}:${buildEntry}`);
  await expect(runCheckpointPairs({ ...comparison, shape, [side]: legacy })).rejects.toThrow("checkpoint-compare-sha-unsupported");
  expect(calls.starts).toEqual([]);
  expect(calls.exec.every(call => call.command === "git" && call.args.includes("cat-file"))).toBe(true);
});

it.each(["base", "head"] as const)("refuses a %s from before the seed mix and says why", async side => {
  calls.refused.add(`${legacy}:${mixEntry}`);
  await expect(runCheckpointPairs({ ...comparison, shape: "bundle", [side]: legacy }))
    .rejects.toThrow(`checkpoint-compare-seed-mix-unsupported: ${legacy} predates --seed-mix, so it cannot build the same seeded store`);
  expect(calls.starts).toEqual([]);
});

it("preserves the checkout of a side whose seeded launch cannot prove closure", async () => {
  calls.walk.mockImplementationOnce(() => Promise.resolve({ finish: () => Promise.resolve({}) }));
  calls.walk.mockImplementationOnce(({ retainClone }: { retainClone: () => void }) => {
    retainClone();
    return Promise.reject(new Error("closure-unproved"));
  });
  await expect(runCheckpointPairs({ ...comparison, shape: "bundle" })).rejects.toThrow("closure-unproved");
  const [baseCheckout, headCheckout] = calls.starts;
  expect(calls.retained).toEqual([headCheckout]);
  expect(calls.exec.filter(call => call.command === "git" && call.args.includes("remove")).map(call => call.args.at(-1))).toEqual([baseCheckout]);
});
