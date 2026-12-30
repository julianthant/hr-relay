import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { pacificDayStart, planCopySeed } from "../../../scripts/profiles/seed-copy.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../../src/backend/app/registries/workflow-registry.js";
import { COPY_HISTORY_SEED_BUILD } from "../../../src/backend/storage/sqlite/isolated-history-store.js";
import { searchPartitionDay } from "../../../src/models/dashboard/search-calendar.js";
import { servesWorkflowRuns, WorkflowSourcePolicySchema } from "../../../src/models/config/dashboard-workflow-sources.js";
import workflowSources from "../../../config/dashboard-workflow-sources.json" with { type: "json" };

const sources = WorkflowSourcePolicySchema.parse(workflowSources);

it.each(["2026-11-24T08:05:00.000Z", "2026-11-24T20:00:00.000Z", "2026-03-08T08:05:00.000Z", "2026-11-01T07:05:00.000Z", "2026-03-08T20:00:00.000Z", "2026-11-01T20:00:00.000Z"])("plans today's live runs inside the Pacific day at %s", at => {
  const now = new Date(at);
  const start = pacificDayStart(now);
  expect(searchPartitionDay(new Date(start))).toBe(searchPartitionDay(now));
  expect(searchPartitionDay(new Date(start - 1))).not.toBe(searchPartitionDay(now));

  const plan = planCopySeed({ now, existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities,
    profileId: "11111111-1111-4111-8111-111111111111", buildId: COPY_HISTORY_SEED_BUILD });
  const oath = plan.runs.filter(row => row.workflow.id === "oath-signature");
  expect(oath.length).toBeGreaterThan(0);
  for (const { run } of oath) {
    expect(run.input.raw).toEqual({ emplId: "10000001", source: { kind: "direct" } });
    expect(run.input.parsed.value).toEqual(run.input.raw);
  }
  const live = plan.runs.filter(row => "live" in row);
  const paused = live.filter(row => row.state === "paused");
  expect(paused.length).toBeGreaterThan(0);
  expect(paused.map(({ run }) => run.pause?.origin)).toEqual(paused.map(() => "operator"));
  for (const { run } of live) {
    const enqueuedAt = Date.parse(run.envelope.enqueuedAt);
    expect(enqueuedAt).toBeGreaterThanOrEqual(start);
    expect(enqueuedAt).toBeLessThanOrEqual(now.getTime());
    expect(searchPartitionDay(new Date(enqueuedAt))).toBe(searchPartitionDay(now));
    if (run.lifecycle.state === "running") expect(Date.parse(run.lifecycle.claimedAt)).toBeLessThanOrEqual(now.getTime());
  }
  expect(new Set(live.map(row => row.workflow.id))).toEqual(new Set(Object.keys(sources).filter(id => servesWorkflowRuns(sources[id]))));
  expect(plan.sessions.every(({ payload }) => servesWorkflowRuns(sources[payload.workflow]))).toBe(true);
  const duo = live.filter(row => row.state === "needs-duo").map(row => row.workflow.id);
  expect(duo).not.toContain("emergency-contact");
  expect(duo).not.toContain("i9-check-start");
  expect(plan.batches.map(batch => batch.workflow)).toEqual(["person-lookup"]);
  const [batch] = plan.batches;
  expect(live.filter(row => row.run.sessionId === batch?.sessionId).map(row => row.run.lifecycle.state === "terminal" ? row.run.lifecycle.outcome : row.run.lifecycle.state))
    .toEqual(["done", "cancelled"]);
});

it("seeds historical and live standalone OCR runs with explicit no-roster input", () => {
  const plan = planCopySeed({ now: new Date("2026-11-24T20:00:00.000Z"), existing: [], modules: WORKFLOW_MODULES,
    capabilities: workflowQueueCapabilities, profileId: "11111111-1111-4111-8111-111111111111", buildId: COPY_HISTORY_SEED_BUILD });
  const standalone = plan.runs.filter(row => row.workflow.id === "standalone-ocr");

  expect(new Set(standalone.map(row => "live" in row))).toEqual(new Set([false, true]));
  for (const { run } of standalone) {
    expect(run.input.raw).toMatchObject({ fileName: "sample.pdf", formType: "oath", reading: { kind: "subscription" },
      rosterMode: "none", rosterChoice: "not-required", roster: null });
    expect(run.input.parsed.value).toEqual(run.input.raw);
  }
});

it("exits silently when invoked directly", () => {
  const entry = fileURLToPath(new URL("../../../scripts/profiles/seed-copy.ts", import.meta.url));
  const result = spawnSync(process.execPath, ["--import", "tsx", entry, "production"], {
    encoding: "utf8", timeout: 20_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("");
});
