import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CreateRunRequestSchema, type CreateRunRequest } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import type { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { deriveItemId, deriveTraceId } from "../../../src/rules/identity/identifiers.js";
import type { Clock } from "../../../src/rules/time/clock.js";
import { QUEUED_RUN } from "./phase1f-run-fixtures.js";

export function seedHistoricalRun(database: AuthorityDatabase, clock: Clock, request: CreateRunRequest) {
  const { code, matchKey, commandId, runtimeConfig, input, ...fields } = CreateRunRequestSchema.parse(request);
  void commandId;
  void runtimeConfig;
  const runId = randomUUID();
  const now = clock.now().toISOString();
  const itemId = deriveItemId(fields.workflow, matchKey);
  const { runs } = database.authority;
  const inserted = runs.enqueue({ ...QUEUED_RUN, input, createdAt: now, updatedAt: now, runNumber: runs.nextWorkflowRunNumber(fields.workflow),
    envelope: { ...QUEUED_RUN.envelope, ...fields, runId, itemId, traceId: deriveTraceId(code, runId, clock),
      attempt: runs.nextItemAttempt({ workflow: fields.workflow, itemId }), enqueuedAt: now } });
  assert.equal(inserted.state, "inserted");
  return inserted.record;
}
