import { recordHistoricalRecover } from "./record-historical-recover.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { defineWorkflowDescriptor, descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { EidSchema } from "../../../../src/rules/identity/ids.js";
import { sourceBoundReadContract, sourceBoundReadDescriptor } from "../../fixtures/source-bound-read-fixtures.js";
import { writeFixtureMemoDescriptor } from "../../fixtures/write-sequencer-descriptors.js";
import { WRITE_FIXTURE_EID } from "../../fixtures/write-sequencer-contracts.js";
import type { sourceBoundHarness } from "../../fixtures/integration/source-bound-fixtures.js";
import type { RunRecord } from "../../../../src/models/run/record.js";

export const ContinuationInput = z.strictObject({ eid: EidSchema, memo: z.string().optional() });
const prior = writeFixtureMemoDescriptor;
export const continuationMetadata = { id: prior.id, version: prior.version, contractFingerprint: prior.contractFingerprint,
  code: prior.code, label: prior.label, icon: prior.icon, category: prior.category, canonicalInput: defineCanonicalInput(ContinuationInput, ContinuationInput, [{ eid: WRITE_FIXTURE_EID }]),
  inputSubject: "eid", surface: prior.surface, enqueue: prior.enqueue, actions: prior.actions, surfaces: {}, details: [],
  identity: { matchKey: (input: z.output<typeof ContinuationInput>) => `eid:${input.eid}` }, presentation: { title: (input: z.output<typeof ContinuationInput>) => input.eid }, scenarios: ["write-fixture/happy"],
} as const;

export const staleRead = defineTaskContract({ id: sourceBoundReadContract.id, title: sourceBoundReadContract.title, effect: sourceBoundReadContract.effect,
  input: sourceBoundReadContract.input, output: sourceBoundReadContract.output, errorCodes: sourceBoundReadContract.errorCodes,
  subject: sourceBoundReadContract.subject, scenarios: sourceBoundReadContract.scenarios, freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" },
  provenance: sourceBoundReadContract.provenance, example: sourceBoundReadContract.example });

export const staleChildDescriptor = defineWorkflowDescriptor({ id: sourceBoundReadDescriptor.id, version: 1,
  contractFingerprint: sourceBoundReadDescriptor.contractFingerprint, code: "sr", label: "Source read", icon: "Search", category: "operations",
  canonicalInput: sourceBoundReadDescriptor.canonicalInput, inputSubject: "eid", surface: { shape: "single" }, enqueue: "reject-active",
  actions: sourceBoundReadDescriptor.actions, surfaces: {}, details: [], identity: { matchKey: (input: z.output<typeof ContinuationInput>) => input.eid },
  presentation: { title: (input: z.output<typeof ContinuationInput>) => input.eid }, scenarios: ["source-read/happy"],
  flow: flow(ContinuationInput).step("read", staleRead, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => input })
    .build({ schema: staleRead.output, dependsOn: ["read"], derive: ({ outputs }) => outputs.read }) });

type RecoveryFixture = Pick<Awaited<ReturnType<typeof sourceBoundHarness>>, "database" | "clock" | "lifecycle" | "descriptors"> & { failed: RunRecord };
type EffectsFixture = Pick<Awaited<ReturnType<typeof sourceBoundHarness>>, "database"> & { descriptor: AnyWorkflowDescriptor };

export function runOwnedTransactionEffects(h: EffectsFixture, { envelope }: Pick<RunRecord, "envelope">) {
  const { writeIntents, runCheckpoints } = h.database.authority;
  const nodes = descriptorRuntimeNodes(h.descriptor);
  return {
    intents: writeIntents.listByRun(envelope.runId),
    checkpoints: runCheckpoints.listByItem(envelope.workflow, envelope.itemId, envelope.runId)
      .filter(row => row.runId === envelope.runId && nodes.some(node => node.kind === "transaction" && node.id === row.nodeId)),
  };
}

export function operatorRecover(h: RecoveryFixture, run = h.failed, replay = false) {
  const command = { commandId: randomUUID(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator",
    source: "dashboard", family: "run", type: "recover-run", target: { runId: run.envelope.runId, expectedVersion: run.version } };
  const result = recordHistoricalRecover(h, h.descriptors.resolve, command);
  if (replay) {
    const repeated = recordHistoricalRecover(h, h.descriptors.resolve, command); assert.ok(repeated.state === "already-applied");
    assert.ok(result.state === "applied"); assert.deepEqual(repeated.affectedTargets, result.affectedTargets);
  }
  assert.equal(result.state, "applied"); assert.ok(result.state === "applied");
  const target = result.affectedTargets[0]; assert.ok(target?.family === "run");
  const next = h.database.authority.runs.get(target.runId); assert.ok(next); return next;
}
