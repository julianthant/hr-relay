import { recordQueueFacts } from "../../../support/helpers/backend/queue-facts.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { notificationDisplayContext, notificationPersonKey } from "../../../../src/backend/runs/queries/notification-display.js";
import { notificationWireOf } from "../../../../src/models/dashboard/notification-wire.js";
import { NotificationRecordSchema } from "../../../../src/models/notifications/notifications.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { RunEvidenceReceiptSchema } from "../../../../src/models/trust/evidence.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { notificationRecordOf, traceOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { createRunQueueProjectionTestWorld } from "../../../support/helpers/backend/run-queue-projection-world.js";
import { FICTIONAL_PERSON, seedPersonLookupPresentation } from "../../../support/fixtures/person-lookup-presentation.js";

const { world, cleanup } = createRunQueueProjectionTestWorld();
afterEach(cleanup);

async function scenario(options: Parameters<typeof seedPersonLookupPresentation>[1] = {}) {
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const { run, row } = seedPersonLookupPresentation(w, options);
  const record = NotificationRecordSchema.parse({
    ...notificationRecordOf({ seed: 1, title: "Synthetic notice", lastSeenAt: run.updatedAt }),
    links: [{ kind: "run", runId: run.envelope.runId }],
  });
  w.authority.notifications.push(record);
  const deps = {
    read: (id: string) => w.runReader.read(id),
    descriptor: () => personLookupDescriptor,
    receipt: (id: string) => w.authority.getReceipt(id),
    presentation: w.authority, runStateFacts: w.authority.runStateFacts,
    checkpoints: { listByAttempt: () => { throw new Error("result-title-must-not-read-subject-checkpoint"); } },
    command: () => undefined,
  } satisfies Parameters<typeof notificationDisplayContext>[1];
  return { w, run, row, record, deps, context: () => notificationDisplayContext(record, deps) };
}

it.each(["active", "not-found"] as const)("uses the same declared Person Lookup title as Queue for %s", async state => {
  const f = await scenario({ state, protectedInput: true });
  recordQueueFacts(f.w, f.run.envelope.runId, [{ key: "department", value: FICTIONAL_PERSON.department }]);
  const display = f.context();
  assert.ok(display.state === "available");
  const row = f.row();
  assert.ok(row);
  assert.equal(display.subject, row.title);
  assert.equal(display.workflow, personLookupDescriptor.label);
  const projected = notificationWireOf(f.record, f.w.clock.nowMs(), { context: display });
  assert.ok(projected && "context" in projected);
  assert.deepEqual(projected.context, display);
  assert.ok(row.facts.state === "present" && row.facts.value.some(fact => fact.value === FICTIONAL_PERSON.department));
  assert.equal(JSON.stringify(projected).includes(FICTIONAL_PERSON.department), false);
});

it("keeps canonical input-title behavior when a receipt is absent or unverified without reading a subject checkpoint", async () => {
  const f = await scenario(), receipt = f.w.authority.getReceipt(f.run.envelope.runId);
  assert.ok(receipt);
  f.w.authority.receipts.delete(f.run.envelope.runId);
  assert.deepEqual(f.context(), { state: "available", workflow: personLookupDescriptor.label, subject: FICTIONAL_PERSON.eid });
  f.w.authority.receipts.set(f.run.envelope.runId, RunEvidenceReceiptSchema.parse({ ...receipt, verification: [] }));
  assert.deepEqual(f.context(), { state: "available", workflow: personLookupDescriptor.label, subject: FICTIONAL_PERSON.eid });
});

it("refuses each foreign receipt identity without falling back to typed input or a checkpoint", async () => {
  const f = await scenario(), receipt = f.w.authority.getReceipt(f.run.envelope.runId);
  assert.ok(receipt);
  for (const replacement of [
    { runId: randomUUID() }, { traceId: traceOf(999) }, { attempt: f.run.envelope.attempt + 1 },
    { workflowId: "synthetic-other-workflow" }, { descriptorFingerprint: "f".repeat(64) }, { configFingerprint: "f".repeat(64) },
  ]) {
    f.w.authority.receipts.set(f.run.envelope.runId, RunEvidenceReceiptSchema.parse({ ...receipt, ...replacement }));
    assert.deepEqual(f.context(), { state: "workflow-only", workflow: "Person Lookup" });
  }
});

it("keeps forbidden protected input unavailable even when a matching result receipt exists", async () => {
  const f = await scenario({ protectedInput: true });
  const value = f.run.input.parsed.value;
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  f.w.authority.put(RunRecordSchema.parse({ ...f.run, input: { ...f.run.input, parsed: { ...f.run.input.parsed,
    value: { ...value, documentNumber: f.run.envelope.runId },
    protectedBindings: [{ kind: "test-data-local", inputPath: "documentNumber", name: "separationsKualiFinalizationCanaryDocumentNumber", sourceId: f.run.envelope.runId }],
  } } }));
  assert.deepEqual(f.context(), { state: "workflow-only", workflow: "Person Lookup" });
});

it("preserves descriptor compatibility refusal before receipt access and propagates unrelated read failures", async () => {
  const f = await scenario();
  f.w.authority.put(RunRecordSchema.parse({ ...f.run, envelope: { ...f.run.envelope,
    descriptorVersion: f.run.envelope.descriptorVersion + 1,
  } }));
  f.w.authority.putCheckpoint(RunCheckpointRecordSchema.parse({
    workflowId: f.run.envelope.workflow, itemId: f.run.envelope.itemId,
    nodeId: "retired-notification-fixture-node", runId: f.run.envelope.runId,
    attempt: f.run.envelope.attempt, claimGeneration: f.run.claimGeneration,
    descriptorVersion: f.run.envelope.descriptorVersion + 1,
    contractFingerprint: f.run.envelope.contractFingerprint,
    implFingerprint: f.run.envelope.contractFingerprint,
    output: { schemaHash: f.run.input.parsed.schemaHash, value: {} },
    provenance: [], writtenAt: f.run.updatedAt,
  }));
  let receiptReads = 0;
  assert.deepEqual(notificationDisplayContext(f.record, { ...f.deps,
    receipt: () => { receiptReads++; return f.w.authority.getReceipt(f.run.envelope.runId); },
  }), { state: "workflow-only", workflow: "Person Lookup" });
  assert.equal(receiptReads, 0);
  f.w.authority.put(f.run);
  const failure = new Error("synthetic-receipt-read-failure");
  assert.throws(() => notificationDisplayContext(f.record, { ...f.deps, receipt: () => { throw failure; } }), error => error === failure);
});

it.each(["failed", "verified-done"] as const)("keeps resolved-person display out of the durable %s delivery payload", async trigger => {
  const f = await scenario(), record = NotificationRecordSchema.parse({
    ...notificationRecordOf({ seed: 1, trigger, title: f.record.title, lastSeenAt: f.run.updatedAt }),
    links: f.record.links,
  });
  const before = JSON.stringify(record), display = notificationDisplayContext(record, f.deps);
  assert.ok(display.state === "available");
  assert.notEqual(display.subject, FICTIONAL_PERSON.eid);
  const wire = notificationWireOf(record, f.w.clock.nowMs(), { context: display });
  assert.ok("context" in wire);
  assert.deepEqual(wire.context, display);
  assert.equal(JSON.stringify(record), before);
  assert.equal(before.includes(FICTIONAL_PERSON.name), false);
  assert.throws(() => NotificationRecordSchema.parse({ ...record, context: display }));
  assert.equal(wire.channel, record.channel);
  assert.equal(wire.summary, record.summary);
});

it("serves one person key for one EID and none for protected input", async () => {
  const f = await scenario(), key = notificationPersonKey(f.record, f.deps.read);
  assert.ok(key);
  assert.match(key, /^eid:[0-9a-f]{64}$/u);
  assert.equal(key.includes(FICTIONAL_PERSON.eid), false);
  assert.equal(notificationPersonKey(f.record, f.deps.read), key);
  const value = f.run.input.parsed.value;
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  const put = (parsed: object) => f.w.authority.put(RunRecordSchema.parse({ ...f.run, input: { ...f.run.input, parsed: { ...f.run.input.parsed, ...parsed } } }));
  put({ value: { ...value, emplId: "10999999" } });
  assert.notEqual(notificationPersonKey(f.record, f.deps.read), key);
  put({ value: { ...value, documentNumber: f.run.envelope.runId },
    protectedBindings: [{ kind: "test-data-local", inputPath: "documentNumber", name: "separationsKualiFinalizationCanaryDocumentNumber", sourceId: f.run.envelope.runId }] });
  assert.equal(notificationPersonKey(f.record, f.deps.read), undefined);
});
