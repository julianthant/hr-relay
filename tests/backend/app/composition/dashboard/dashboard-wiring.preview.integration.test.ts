import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import { z } from "zod";
import { runDevDashboard } from "../../../../../scripts/dev/dashboard.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { ActivityPopulationSelectionSchema, ActivityReportSelectionSchema } from "../../../../../src/models/dashboard/activity.js";
import { FrontendBootstrapWireSchema } from "../../../../../src/models/dashboard/bootstrap.js";
import { NotificationWireSchema } from "../../../../../src/models/dashboard/notification-wire.js";
import { DashboardDayWireSchema } from "../../../../../src/models/dashboard/projection.js";
import { RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { PreflightReadinessWireSchema } from "../../../../../src/models/preflight/preflight-contract.js";
import { PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { CONFIG_SNAPSHOT } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { AuthorityDatabase, createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { runRecordOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";

async function previewPorts() {
  const locks: RuntimeLifetimeLock[] = [];
  try {
    for (let index = 0; index < 3; index++) locks.push(await RuntimeLifetimeLock.acquire(0));
    const [backend, lifetime, frontend] = locks;
    assert.ok(backend && lifetime && frontend);
    return { backendPort: backend.port, lockPort: lifetime.port, frontendPort: frontend.port };
  } finally { await Promise.all(locks.map(lock => lock.close())); }
}

it("serves seeded profile, queue, run detail, shell and notices without making Start eligible", async () => {
  const fixture = await createBoundProfileFixture();
  const signals = new EventEmitter();
  let stopped: Promise<number> | undefined;
  try {
    const now = new Date();
    const run = runRecordOf({ seed: 4279, descriptor: personLookupDescriptor, enqueuedAt: now.toISOString() });
    const { runId } = run.envelope;
    const notificationId = uuidOf(4280);
    const database = AuthorityDatabase.open({ path: fixture.path, busyTimeoutMs: 500, migrationOwner: "preview-fixture" });
    try {
      database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
      database.authority.runs.enqueue(run);
      database.authority.notifications.create({ notificationId, actorId: "local-operator", dedupeFingerprint: "e".repeat(64),
        trigger: "backfill-gap", channel: "ping", status: "unread", snooze: { state: "not-snoozed" },
        title: "Fixture notice", summary: "Fixture timeline gap", links: [], count: 1, version: 1,
        lastSeenAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString() });
    } finally { database.close(); }
    const profileId = fixture.admission.profileBinding.profileId;
    await fixture.closeController();
    writeFileSync(join(fixture.workspace, ".relay-preview-store"), "", { mode: 0o600 });
    const before = readFileSync(fixture.path);
    const ports = await previewPorts();
    stopped = runDevDashboard({ preview: { storeDirectory: fixture.workspace, ...ports }, signals,
      webArgs: ["-e", "setInterval(() => {}, 60_000)"] });
    const base = `http://127.0.0.1:${ports.backendPort}/api/v1`;
    const read = async (path: string) => {
      const response = await fetch(base + path);
      assert.equal(response.status, 200, path);
      return await response.json() as unknown;
    };
    const profile = PublicProfileStateSchema.parse(await vi.waitFor(() => read("/profile/state"), { timeout: 15_000 }));
    assert.equal(profile.state, "active");
    assert.equal(profile.profileId, profileId);
    assert.ok(profile.account);
    assert.equal(profile.account.name, "Fixture Example");
    const bootstrap = FrontendBootstrapWireSchema.parse(await read("/bootstrap"));
    assert.equal(bootstrap.actor.label, "Fixture Example");
    const queue = DashboardDayWireSchema.parse(await read(`/dashboard?day=${searchPartitionDay(now)}`));
    assert.deepEqual(queue.queueSurfaces.map(row => row.runId), [runId]);
    const detail = RunDetailWireSchema.parse(await read(`/runs/${runId}`));
    assert.equal(detail.runId, runId);
    z.looseObject({ section: z.literal("logs"), payload: z.looseObject({ notes: z.array(z.unknown()) }) }).parse(await read(`/runs/${runId}/logs`));
    const day = searchPartitionDay(now);
    ActivityReportSelectionSchema.parse(await read(`/reports/activity?from=${day}&to=${day}`));
    ActivityPopulationSelectionSchema.parse(await read(`/reports/activity/population?from=${day}&to=${day}`));
    const notifications = z.array(NotificationWireSchema).parse(await read("/notifications"));
    assert.deepEqual(notifications.map(notice => notice.notificationId), [notificationId]);
    const selection = encodeURIComponent(JSON.stringify({ workflowId: "person-lookup" }));
    const preflight = PreflightReadinessWireSchema.parse(await read(`/preflight?selection=${selection}`));
    assert.equal(preflight.state, "present");
    assert.ok(preflight.report.results.some(result => result.check === "secrets.ucpath-sso" && result.status === "fail"));
    for (const path of ["/start-plans", "/commands", "/preflight/rerun", "/profile/sign-in"]) {
      assert.equal((await fetch(base + path, { method: "POST" })).status, 404, path);
    }
    signals.emit("SIGTERM");
    assert.equal(await stopped, 0);
    assert.deepEqual(readFileSync(fixture.path), before);
  } finally {
    signals.emit("SIGTERM");
    await stopped;
    await fixture.close();
  }
});
