import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it } from "vitest";
import { createOperatorProjection, createOperatorRunDetail } from "../../../../src/backend/app/composition/dashboard/operator.js";
import { readRunAttemptHistoryBody } from "../../../../src/backend/runs/queries/run-detail/read-lane.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { verifyShellCommandEffect } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { ItemAttemptHistoryRequestSchema } from "../../../../src/models/dashboard/item-attempt-history.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { CommandRequestSchema, CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { createEmergencyContactRetryWorld } from "../../../support/helpers/backend/emergency-contact-retry-world.js";

const world = createEmergencyContactRetryWorld();
afterEach(world.cleanup);
afterAll(world.releaseTemplates);

async function reopenedBatch() {
  const f = await world.fixture({ failures: 0, filingFailures: 1 });
  const [member] = f.children(); assert.ok(member);
  const filings = f.database.authority.runs.listChildren(member.envelope.runId);
  const failed = filings.find(run => !filings.some(next => next.envelope.retryOf === run.envelope.runId)); assert.ok(failed);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", f.current(failed.envelope.runId))).state, "applied");
  return f;
}

const LOST_DAY_READS = {
  served: undefined,
  superseded: { status: 409, body: { state: "error", code: "READ_SUPERSEDED", message: "A newer request from this tab replaced this one.", retryable: false } },
  overtaken: { status: 500, body: { state: "error", code: "PROJECTION_DEGRADED", message: "queue-day-lane-read-overtaken", retryable: true } },
} as const;

function servedClient(f: Awaited<ReturnType<typeof reopenedBatch>>, lost: keyof typeof LOST_DAY_READS) {
  const { database, clock, resolve } = f, reader = f.canonical.lifecycle, descriptors = { resolve };
  const stateRoot = f.harness.authority.stateRoot;
  const projection = createOperatorProjection({ database, stateRoot, clock, reader, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(database.authority), descriptors });
  projection.rebuildFromAuthority();
  const detail = createOperatorRunDetail({ database, stateRoot, projection, runReader: reader, canonical: { database, reader, descriptors } });
  const reads: string[] = [];
  let firstDayRead = true;
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => {
    const url = new URL(String(input)); reads.push(url.pathname);
    const failure = LOST_DAY_READS[lost];
    if (url.pathname === "/api/v1/dashboard" && firstDayRead && failure !== undefined) { firstDayRead = false; return Response.json(failure.body, { status: failure.status }); }
    if (url.pathname === "/api/v1/dashboard") return Response.json(projection.buildDashboardDayWire(url.searchParams.get("day") ?? ""));
    const history = /^\/api\/v1\/runs\/([^/]+)\/attempt-history$/u.exec(url.pathname)?.[1];
    if (history !== undefined) return new Response(await readRunAttemptHistoryBody(detail, history, ItemAttemptHistoryRequestSchema.parse({ cursor: url.searchParams.get("cursor") ?? undefined })), { headers: { "content-type": "application/json" } });
    return Response.json({ code: "UNSERVED", message: url.pathname }, { status: 500 });
  } });
  return { client, projection, reads };
}

it.each(Object.keys(LOST_DAY_READS) as (keyof typeof LOST_DAY_READS)[])("confirms an applied Cancel of a reopened Emergency Contact batch when its first day read is %s", async lost => {
  const f = await reopenedBatch();
  const { client, projection, reads } = servedClient(f, lost);
  const root = f.current();
  const request = CommandRequestSchema.parse({ ...f.runCommand("retry", root), commandId: randomUUID(), type: "cancel" });
  const reply = CommandResultSchema.parse(f.canonical.kernel.execute(request));
  assert.equal(reply.state, "applied");
  projection.refreshRun(root.envelope.runId);
  const day = searchPartitionDay(new Date(root.envelope.enqueuedAt));
  const verified = await verifyShellCommandEffect(client, day, request, reply);
  const rows = projection.buildDashboardDayWire(day).queueSurfaces.map(row => ({ runId: row.runId, status: row.status, parent: row.parent?.runId ?? null }));
  assert.equal(verified.state, "matched", JSON.stringify({ affected: "affectedTargets" in reply ? reply.affectedTargets : [], rows, reads }));
  assert.equal(reads.filter(path => path === "/api/v1/dashboard").length, lost === "served" ? 1 : 2);
});
