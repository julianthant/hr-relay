import { existsSync, rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { planCopySeed } from "../../../scripts/profiles/seed-copy.js";
import { assertSeededNativeCounts, CHECKPOINT_OCR_FLAG, seededRunRows, seededStoreBuilderArgs, timelineCanPad, withSeededStore } from "../../../scripts/bench/seeded-store.js";
import { nativeTemplates } from "../../../scripts/bench/seeded-store-native.js";
import { SeededStoreSizeSchema } from "../../../scripts/bench/seeded-store-options.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../../src/backend/app/registries/workflow-registry.js";
import { COPY_HISTORY_SEED_BUILD } from "../../../src/backend/storage/sqlite/isolated-history-store.js";

const child = vi.hoisted(() => ({ execFileSync: vi.fn() }));

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: child.execFileSync,
}));

it.each([
  [[{ t: "span.started", kind: "task" }], 14, false],
  [[{ t: "span.started", kind: "task" }, { t: "span.ended", kind: "run" }], 14, false],
  [[{ t: "span.started", kind: "task" }, { t: "span.ended", kind: "task" }], 14, true],
  [Array.from({ length: 14 }, () => ({ t: "run.queued" })), 14, true],
])("keeps a history row for padding only when it meets the target or has a closed task span", (events, entries, accepted) => {
  expect(timelineCanPad(events, entries)).toBe(accepted);
});

const scaleInput = { now: new Date("2026-12-10T12:00:00.000Z"), existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities,
  profileId: "bench-scale", buildId: COPY_HISTORY_SEED_BUILD };
const template = planCopySeed(scaleInput);

function countingPlanner() {
  const copies: string[] = [];
  const plan: typeof planCopySeed = input => { copies.push(input.profileId); return template; };
  return { copies, plan };
}

it.each([[4_565, 25], [18_260, 25]])("gathers %i native waiting runs with %i paused, past the old 400-copy limit", (runs, pausedRuns) => {
  const { copies, plan } = countingPlanner();
  const rows = seededRunRows({ runs, pausedRuns, timelineEntries: 2, notifications: 0 }, scaleInput, "waiting", plan).runs;
  expect(rows).toHaveLength(runs);
  expect(rows.filter(row => row.state === "paused")).toHaveLength(pausedRuns);
  expect(rows.filter(row => row.state !== "paused").every(row => row.state === "waiting")).toBe(true);
  expect(copies.length).toBeGreaterThan(400);
  expect(new Set(copies).size).toBe(copies.length);
});

it("gathers the 20x archive history with its paused runs", () => {
  const { plan } = countingPlanner();
  const rows = seededRunRows({ runs: 18_260, pausedRuns: 25, timelineEntries: 14, notifications: 0 }, scaleInput, undefined, plan).runs;
  expect(rows).toHaveLength(18_260);
  expect(rows.filter(row => row.state === "paused")).toHaveLength(25);
});

it("stops with a named error when a copy adds nothing to a pool it still needs", () => {
  const noWaiting: typeof planCopySeed = () => ({ ...template, runs: template.runs.filter(row => row.state !== "waiting") });
  expect(() => seededRunRows({ runs: 50, pausedRuns: 1, timelineEntries: 2, notifications: 0 }, scaleInput, "waiting", noWaiting))
    .toThrow("seeded-store-size-unreachable");
});

it.each([
  [{}, { paused: 2, waiting: 1, succeeded: 637, cancelled: 155, failed: 118 }],
  [{ runs: 18_260 }, { paused: 2, waiting: 1, succeeded: 12_780, cancelled: 3_104, failed: 2_373 }],
  [{ runs: 18_260, pausedRuns: 25 }, { paused: 25, waiting: 1, succeeded: 12_764, cancelled: 3_100, failed: 2_370 }],
  [{ runs: 2 }, { paused: 2 }],
  [{ mix: "unfinished" }, { paused: 2, waiting: 911 }],
  [{ mix: "unfinished", runs: 18_260, pausedRuns: 25 }, { paused: 25, waiting: 18_235 }],
])("fills the native store for %j with the states of its mix", (options, expected) => {
  const states = nativeTemplates(scaleInput.now, "bench-mix", SeededStoreSizeSchema.parse(options)).map(row => row.state);
  expect(Object.fromEntries([...new Set(states)].map(state => [state, states.filter(other => other === state).length]))).toEqual(expected);
});

it.each([
  ["development", { finished: 9, active: 3 }, undefined],
  ["development", { finished: 0, active: 12 }, "seeded-store-native-counts-mismatch"],
  ["unfinished", { finished: 0, active: 12 }, undefined],
  ["unfinished", { finished: 9, active: 3 }, "seeded-store-native-counts-mismatch"],
] as const)("checks a %s store holding %j before timing", (mix, counts, reason) => {
  const database = { authority: { runs: { countByTerminal: () => counts, listByPauseState: () => [{}, {}] } } };
  const check = () => { assertSeededNativeCounts(database, SeededStoreSizeSchema.parse({ runs: 12, mix })); };
  if (reason === undefined) expect(check).not.toThrow();
  else expect(check).toThrow(reason);
});

it("asks the builder for the checkpoint OCR review only when the checkpoint requests it", () => {
  const size = { runs: 12, pausedRuns: 2, timelineEntries: 8, notifications: 5, mix: "development" } as const;
  const shared = seededStoreBuilderArgs("/tmp/relay-bench-seeded-abc", size);
  expect(shared.slice(-2)).toEqual(["/tmp/relay-bench-seeded-abc", JSON.stringify(size)]);
  expect(shared).not.toContain(CHECKPOINT_OCR_FLAG);
  expect(seededStoreBuilderArgs("/tmp/relay-bench-seeded-abc", size, { checkpoint: true }).at(-1)).toBe(CHECKPOINT_OCR_FLAG);
  expect(seededStoreBuilderArgs("/tmp/relay-bench-seeded-abc", size, { checkout: "/checkout" })[2]).toBe("/checkout/scripts/bench/seeded-store.ts");
});

it.each([false, true])("preserves a failing seed only when closure is unproved (%s)", async retain => {
  let directory: string | undefined;
  try {
    await expect(withSeededStore({ runs: 12, pausedRuns: 2, timelineEntries: 8, notifications: 5 }, (workspace, retainStore) => {
      directory = workspace;
      if (retain) retainStore();
      return Promise.reject(new Error("launch-failed"));
    })).rejects.toThrow("launch-failed");
    expect(directory).toBeDefined();
    expect(existsSync(directory ?? "")).toBe(retain);
  } finally { if (directory !== undefined) rmSync(directory, { recursive: true, force: true }); }
});

it.each([[12, 120_000], [4_565, 120_000], [18_260, 480_000]])("gives a store build of %i runs %i ms", async (runs, timeout) => {
  await withSeededStore({ runs }, () => Promise.resolve());
  expect(child.execFileSync).toHaveBeenLastCalledWith(process.execPath, expect.any(Array),
    expect.objectContaining({ timeout, killSignal: "SIGKILL" }));
});

async function failStoreBuild(code: string) {
  const cause = Object.assign(new Error("build failed"), { code });
  child.execFileSync.mockImplementationOnce(() => { throw cause; });
  await withSeededStore({ runs: 12 }, () => Promise.resolve());
}

it("names a store build that ran out of time", async () => {
  await expect(failStoreBuild("ETIMEDOUT")).rejects.toThrow("seeded-store-build-timeout: 12 runs after 120000 ms");
});

it("passes on any other store build failure unchanged", async () => {
  await expect(failStoreBuild("ENOENT")).rejects.toThrow("build failed");
});
