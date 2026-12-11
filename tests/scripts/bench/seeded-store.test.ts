import { existsSync, rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { planCopySeed } from "../../../scripts/profiles/seed-copy.js";
import { CHECKPOINT_SIGNIN_FLAG, seededRunRows, seededStoreBuilderArgs, timelineCanPad, withSeededStore } from "../../../scripts/bench/seeded-store.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../../src/backend/app/registries/workflow-registry.js";
import { COPY_HISTORY_SEED_BUILD } from "../../../src/backend/storage/sqlite/isolated-history-store.js";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: vi.fn(),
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

it("asks the builder for the checkpoint sign-in only when the checkpoint requests it", () => {
  const size = { runs: 12, pausedRuns: 2, timelineEntries: 8, notifications: 5 };
  const shared = seededStoreBuilderArgs("/tmp/relay-bench-seeded-abc", size);
  expect(shared.slice(-2)).toEqual(["/tmp/relay-bench-seeded-abc", JSON.stringify(size)]);
  expect(shared).not.toContain(CHECKPOINT_SIGNIN_FLAG);
  expect(seededStoreBuilderArgs("/tmp/relay-bench-seeded-abc", size, { signin: true }).at(-1)).toBe(CHECKPOINT_SIGNIN_FLAG);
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
