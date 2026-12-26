import { randomUUID } from "node:crypto";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { recordAdmission } from "../../../../src/backend/runs/lifecycle/run-recovery.js";
import { selectActiveRunSettings, selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { resolveInstances } from "../../../../src/backend/runs/start/plan.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { SCT_INPUT_EXAMPLE } from "../../../../src/models/workflows/salary-cost-transfer/input.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { JsonValueSchema, type JsonValue } from "../../../../src/rules/validation/canonical-json.js";
import { workflowPlanning, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { seedHistoricalRun } from "../historical-run.js";
import { syntheticTransferDescriptor as descriptor } from "./driver.js";

type HistoryWorld = {
  database: Parameters<typeof seedHistoricalRun>[0]; clock: Parameters<typeof seedHistoricalRun>[1];
};

export function retainedTransfer(world: HistoryWorld) {
  return retainedExecutorRun(world, descriptor, SCT_INPUT_EXAMPLE);
}

export function retainedExecutorRun({ database, clock }: HistoryWorld, descriptor: AnyWorkflowDescriptor, raw: JsonValue) {
  const planning = workflowPlanning(descriptor);
  const value = JsonValueSchema.parse(descriptor.canonicalInput.parse(descriptor.input.parse(raw)));
  const settings = selectActiveRunSettings(database.authority);
  return database.withAuthorityTransaction(repositories => {
    const run = seedHistoricalRun(database, clock, { commandId: randomUUID(), code: descriptor.code,
      workflow: descriptor.id, matchKey: planning.matchKey(value), descriptorVersion: descriptor.version,
      contractFingerprint: descriptor.contractFingerprint, resolvedInstance: resolveInstances(descriptor, undefined),
      configFingerprint: settings.fingerprint, configSnapshotId: settings.configSnapshotId, runtimeConfig: selectRunRuntime(repositories),
      priority: "bulk", shape: "single", dryRun: false,
      input: { raw, ingressSchemaHash: deriveSchemaHash(descriptor.input, "input"),
        parsed: { value, protectedBindings: [], schemaHash: deriveSchemaHash(descriptor.canonicalInput, "output") } } });
    const publication = { title: planning.title(value), actorId: LOCAL_OPERATOR_ACTOR_ID };
    recordAdmission(repositories, run, publication);
    createTimelineEmitter({ repository: repositories.timelineEvents, clock }).emit(runQueuedSpanEvent({ run, ...publication }));
    return run;
  });
}
