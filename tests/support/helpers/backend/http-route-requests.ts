import assert from "node:assert/strict";
import { request } from "node:http";
import { join } from "node:path";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { type DashboardHttpServer } from "../../../../src/backend/transports/http/http-server.js";
import { ActivityReportSelectionSchema } from "../../../../src/models/dashboard/activity.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { separationsRunResultRecord, CURRENT_SEPARATIONS_RESULT, seedSeparationsRunAuthority, TERMINAL_SEPARATIONS_RUN } from "../../fixtures/integration/separations-run-fixtures.js";
import { AT, DAY, traceOf, uuidOf } from "./dashboard-harness.js";

import type { Harness } from "./http-route-storage.js";
export function currentSeparationsRun(input: Readonly<{
  seed: number;
  shape: "single" | "operation" | "operation-member";
  parent?: RunRecord;
  runId?: string;
  enqueuedAt?: string;
}>): RunRecord {
  const endedAt = input.enqueuedAt ?? AT.toISOString();
  const completion = TERMINAL_SEPARATIONS_RUN.completion;
  assert.ok(completion);
  return RunRecordSchema.parse({
    ...TERMINAL_SEPARATIONS_RUN,
    lifecycle: { state: "terminal", outcome: "done", endedAt },
    completion: { ...completion, authorizedAt: endedAt },
    createdAt: input.enqueuedAt ?? AT.toISOString(),
    updatedAt: input.enqueuedAt ?? AT.toISOString(),
    envelope: {
      ...TERMINAL_SEPARATIONS_RUN.envelope,
      enqueuedAt: input.enqueuedAt ?? AT.toISOString(),
      runId: input.runId ?? uuidOf(input.seed),
      itemId: uuidOf(input.seed + 5_000),
      traceId: traceOf(input.seed),
      shape: input.shape,
      ...(input.parent === undefined ? {} : {
        parent: {
          runId: input.parent.envelope.runId,
          tracePrefix: input.parent.envelope.traceId,
          edgeId: "members",
        },
      }),
    },
  });
}

export function seedCurrentSeparationsRun(
  h: Harness,
  run: RunRecord,
  canonicalSubject = "10800000",
): void {
  const result = separationsRunResultRecord(run, {
    ...CURRENT_SEPARATIONS_RESULT,
    approved: { ...CURRENT_SEPARATIONS_RESULT.approved, emplId: canonicalSubject },
  });
  assert.equal(run.completion?.kind, "done");
  const settled = RunRecordSchema.parse({ ...run, completion: { ...run.completion, resultDigest: result.resultDigest } });
  seedSeparationsRunAuthority(h.database, join(h.stateRoot, "state.db"), settled, result);
}

export function persistCurrentSeparationsEvidence(
  h: Harness,
  runs: readonly RunRecord[],
): void {
  for(const run of runs)assert.equal(h.database.custody.canonicalPerson(run.envelope.runId).state,"available");
}

export function projectCurrentSeparationsRuns(h: Harness, runs: readonly RunRecord[]): void {
  const writer = createTimelineEmitter({ repository: h.database.authority.timelineEvents, clock: h.clock, pid: 4_243 });
  for (const run of runs) {
    writer.emit({
      t: "run.queued",
      kind: "run",
      ts: h.clock.now().toISOString(),
      workflow: run.envelope.workflow,
      runId: run.envelope.runId,
      attempt: run.envelope.attempt,
      traceId: run.envelope.traceId,
      spanPath: run.envelope.traceId,
      itemId: run.envelope.itemId,
      ...(run.envelope.parent === undefined ? {} : { parentRunId: run.envelope.parent.runId }),
      shape: run.envelope.shape,
      priority: run.envelope.priority,
      dryRun: run.envelope.dryRun,
      actorId: "local-operator",
      title: `Separations proof ${run.envelope.runId.slice(0, 8)}`,
      descriptorVersion: run.envelope.descriptorVersion,
      contractFingerprint: run.envelope.contractFingerprint,
      resolvedInstance: run.envelope.resolvedInstance,
      configFingerprint: run.envelope.configFingerprint,
      configSnapshotId: run.envelope.configSnapshotId,
    });
  }
  h.projection.ingestFromTimeline();
  h.projection.ingestAuthority();
}

export async function activityPeople(h: Harness): Promise<unknown> {
  const response = await h.app.request(`/api/v1/reports/activity?from=${DAY}&to=${DAY}`);
  assert.equal(response.status, 200);
  return ActivityReportSelectionSchema.parse(await response.json()).people;
}

export async function loopbackResponse(
  server: DashboardHttpServer,
  path: string,
  init: Readonly<{ method: "GET" | "HEAD"; headers?: Readonly<Record<string, string>> }>,
): Promise<Readonly<{ status: number; headers: Readonly<Record<string, string | string[] | undefined>>; body: Buffer }>> {
  return new Promise((resolve, reject) => {
    const client = request({
      hostname: "127.0.0.1",
      port: server.port,
      path,
      method: init.method,
      headers: init.headers,
    }, (response) => {
      const chunks: Uint8Array[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(Uint8Array.from(chunk)));
      response.once("end", () => resolve(Object.freeze({
        status: response.statusCode ?? 0,
        headers: Object.freeze({ ...response.headers }),
        body: Buffer.concat(chunks),
      })));
      response.once("error", reject);
    });
    client.once("error", reject);
    client.end();
  });
}

export function foreignOriginCases() {
return [
    ["missing Origin", { host: "localhost" }],
    ["foreign Origin", { host: "localhost", origin: "https://hostile.example" }],
    ["malformed Origin", { host: "localhost", origin: "not an origin" }],
    ["Host-mismatched Origin", { host: "localhost:3938", origin: "http://127.0.0.1:3938" }],
    ["non-loopback Host", { host: "attacker.example", origin: "http://attacker.example" }],
  ] as const;
}
