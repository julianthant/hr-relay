import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { describe, it, vi } from "vitest";
import { buildBootstrap, laneAuthorityMeta, laneWorkbookCompatibility, type BootstrapQueryDeps } from "../../../../src/backend/runs/queries/bootstrap.js";
import type { DashboardReadLanes, DashboardReadReply } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { StorageAuthoritySummarySchema } from "../../../../src/models/storage/storage-status.js";
import { projectWorkbookCompatibility } from "../../../../src/models/dashboard/workbook-library.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { healthyDashboardPreflightReport } from "../../../support/fixtures/preflight-seams.js";

vi.mock("node:fs", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs")>(),
  readdirSync: vi.fn(() => { throw new Error("bootstrap must not scan backup directories"); }),
}));

describe("bootstrap storage authority contract", () => {
  it("requires authority and rejects removed status and restore fields", () => {
    assert.equal(StorageAuthoritySummarySchema.safeParse({}).success, false);
    assert.equal(StorageAuthoritySummarySchema.safeParse({ authority: "unknown" }).success, false);
    for (const authority of ["healthy", "unavailable"]) {
      assert.deepEqual(StorageAuthoritySummarySchema.parse({ authority }), { authority });
      for (const [field, value] of Object.entries({
        backup: "current", checkedAt: "2026-11-06T12:00:00.000Z",
        lastBackupAt: null, backupCheckedAt: null, restoreTarget: { state: "available" },
      })) assert.equal(StorageAuthoritySummarySchema.safeParse({ authority, [field]: value }).success, false, field);
    }
  });

  it("probes authority exactly once per cheap bootstrap read without scanning backups", async () => {
    const clock = manualClock(new Date("2026-11-06T13:00:00.000Z"));
    const authorityMeta = vi.fn(() => ({ schemaVersion: 27, authorityGeneration: 41 }));
    const deps = {
      appVersion: "0.1.0", actorLabel: () => "Fixture Operator", clock, modules: [],
      descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), settingsSchemaHash: FingerprintSchema.parse("b".repeat(64)),
      projection: { generation: () => 1 }, authorityMeta,
      workbookCompatibility: workflows => projectWorkbookCompatibility(workflows, []), preflightReport: () => healthyDashboardPreflightReport(clock),
    } satisfies BootstrapQueryDeps;
    vi.mocked(readdirSync).mockClear();
    assert.deepEqual((await buildBootstrap(deps)).storage, { authority: "healthy" });
    assert.equal(authorityMeta.mock.calls.length, 1);
    authorityMeta.mockImplementation(() => { throw new Error("authority unavailable"); });
    assert.deepEqual((await buildBootstrap(deps)).storage, { authority: "unavailable" });
    assert.equal(authorityMeta.mock.calls.length, 2);
    assert.equal(vi.mocked(readdirSync).mock.calls.length, 0);
  });

  it("serves an unreachable lane probe as unavailable", async () => {
    const clock = manualClock(new Date("2026-11-06T13:00:00.000Z"));
    const read = vi.fn(() => Promise.reject(new Error("read-lane-closed")));
    const deps = {
      appVersion: "0.1.0", actorLabel: () => "Fixture Operator", clock, modules: [],
      descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), settingsSchemaHash: FingerprintSchema.parse("b".repeat(64)),
      projection: { generation: () => 1 }, authorityMeta: laneAuthorityMeta({ read }),
      workbookCompatibility: workflows => projectWorkbookCompatibility(workflows, []), preflightReport: () => healthyDashboardPreflightReport(clock),
    } satisfies BootstrapQueryDeps;
    assert.deepEqual((await buildBootstrap(deps)).storage, { authority: "unavailable" });
    assert.equal(read.mock.calls.length, 1);
  });

  it("serves the Pacific zone as the dashboard clock zone when the machine zone is not Pacific", async () => {
    const prior = process.env.TZ;
    try {
      process.env.TZ = "UTC";
      const clock = manualClock(new Date("2026-11-06T13:00:00.000Z"));
      const deps = {
        appVersion: "0.1.0", actorLabel: () => "Fixture Operator", clock, modules: [],
        descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), settingsSchemaHash: FingerprintSchema.parse("b".repeat(64)),
        projection: { generation: () => 1 }, authorityMeta: () => ({ schemaVersion: 27, authorityGeneration: 41 }),
        workbookCompatibility: workflows => projectWorkbookCompatibility(workflows, []), preflightReport: () => healthyDashboardPreflightReport(clock),
      } satisfies BootstrapQueryDeps;
      assert.deepEqual((await buildBootstrap(deps)).serverClock, { now: "2026-11-06T13:00:00.000Z", zone: "America/Los_Angeles" });
    } finally {
      if (prior === undefined) delete process.env.TZ; else process.env.TZ = prior;
    }
  });

  it("builds the bootstrap from an awaited workbook compatibility read", async () => {
    const clock = manualClock(new Date("2026-11-06T13:00:00.000Z"));
    let settled = false;
    const workbookCompatibility = vi.fn(async (workflows: Parameters<BootstrapQueryDeps["workbookCompatibility"]>[0]) => {
      await new Promise(resolve => { setImmediate(resolve); });
      settled = true;
      return projectWorkbookCompatibility(workflows, []);
    });
    const deps = {
      appVersion: "0.1.0", actorLabel: () => "Fixture Operator", clock, modules: [],
      descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), settingsSchemaHash: FingerprintSchema.parse("b".repeat(64)),
      projection: { generation: () => 1 }, authorityMeta: () => ({ schemaVersion: 27, authorityGeneration: 41 }),
      workbookCompatibility, preflightReport: () => healthyDashboardPreflightReport(clock),
    } satisfies BootstrapQueryDeps;
    assert.equal((await buildBootstrap(deps)).wireVersion, 1);
    assert.equal(settled, true);
    assert.equal(workbookCompatibility.mock.calls.length, 1);
  });

  it("reads workbook compatibility on one read lane instead of the main thread", async () => {
    const workflows = [{ id: "roster-lookup", label: "Roster lookup", requiredWorkbookFields: ["eid"],
      workbookReference: { id: "roster", keyFieldId: "eid", mode: "all" as const, writableFields: [] } }];
    const reply: DashboardReadReply = {
      body: JSON.stringify(projectWorkbookCompatibility(workflows, [])),
      position: { source: "fixture", schemaVersion: 27, schemaCookie: 1, authorityGeneration: 41, changeLogSeq: 1,
        timelineThrough: null, processRevision: null, validUntil: null },
      cached: false, beginSeq: 1,
    };
    const calls: { name: string; lane: string; args: unknown }[] = [];
    const lanes: Pick<DashboardReadLanes, "read"> = {
      read: ({ name, lane }, args) => {
        calls.push({ name, lane, args });
        return Promise.resolve(reply);
      },
    };
    const compatibility = await laneWorkbookCompatibility(lanes)(workflows);
    assert.deepEqual(compatibility, projectWorkbookCompatibility(workflows, []));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { name: "workbook-compatibility", lane: "navigation", args: { workflows } });
  });
});
