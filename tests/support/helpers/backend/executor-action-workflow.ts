import { z } from "zod";
import { SearchPersonOrg, SearchPersonOrgOutputSchema } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { EidSchema } from "../../../../src/rules/identity/ids.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { compileWorkflow, defineWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { type RunRecord } from "../../../../src/models/run/record.js";
import { CONFIG_SNAPSHOT, UUID_4, UUID_5, UUID_6 } from "../../fixtures/phase1c-contract-fixtures.js";
import { queuedRunFixture } from "../../fixtures/backend/queued-run.js";
import { type RunParent } from "../../../../src/models/run/envelope.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";

export const ACTION_BINDING_WORKFLOW_ID = "fixture-operation-action-binding";

export function actionWorkflow() {
  const ActionBindingInput = z.strictObject({ emplId: EidSchema });

  const ActionBindingCanonicalInput = defineCanonicalInput(
    ActionBindingInput,
    z.strictObject({ emplId: EidSchema }),
    [{ emplId: "10873698" }],
  );

  const actionBindingWorkflow = defineWorkflow({
    id: ACTION_BINDING_WORKFLOW_ID,
    version: 1,
    code: "fab",
    label: "Operation action binding fixture",
    icon: "Search",
    category: "operations",
    input: ActionBindingInput,
    canonicalInput: ActionBindingCanonicalInput,
    inputSubject: "eid",
    surface: { shape: "single" },
    enqueue: "reject-active",
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    details: [],
    identity: { matchKey: (input) => `fixture:${input.emplId}` },
    presentation: { title: (input) => `EID ${input.emplId}` },
    scenarios: ["fixture-operation-action-binding/happy"],
    role: defineWorkflowRole({ kind: "standalone" }),
    steps: ({ task, result }) => {
      const search = task({
        id: "search",
        contract: SearchPersonOrg,
        label: "Search",
        replay: "checkpoint",
      }, [], ({ input }) => ({ kind: "by-eid" as const, emplId: input.emplId }));
      return {
        steps: [[{ key: "search", label: "Search", operatorFields: [
          { label: "Employee ID", sources: [{ nodeId: "search", kind: "input", fieldPath: "emplId" }] },
          { label: "Selection", sources: [{ nodeId: "search", kind: "output", fieldPath: "selection.status" }] },
        ] }, [search]]],
        result: result(SearchPersonOrgOutputSchema, [search], ({ outputs }) => outputs.search),
      };
    },
  });

  const actionBindingCompiled = compileWorkflow(actionBindingWorkflow);
  return { ActionBindingInput, ActionBindingCanonicalInput, actionBindingCompiled };
}

export function queuedAction({ ActionBindingInput, ActionBindingCanonicalInput, actionBindingCompiled }: ReturnType<typeof actionWorkflow>) {
  function actionBindingQueuedRun(
    now: string,
    options: Readonly<{ protectedValue?: boolean; parent?: RunParent }> = {},
  ): RunRecord {
    return queuedRunFixture({
      descriptor: actionBindingCompiled.descriptor,
      appVersion: "0.1.0",
      runId: UUID_5,
      itemId: UUID_6,
      traceId: "fa-170000-5555",
      rawInput: { emplId: "10873698" },
      canonicalInput: {
        schemaHash: deriveSchemaHash(ActionBindingCanonicalInput, "output"),
        value: { emplId: "10873698" },
        ...(options.protectedValue !== false ? {
          protectedBindings: [{
            kind: "test-data-local" as const, sourceId: UUID_4,
            inputPath: "emplId" as const,
            name: "personLookupCanaryEid" as const,
          }],
        } : { protectedBindings: [] }),
      },
      ingressSchemaHash: deriveSchemaHash(ActionBindingInput, "input"),
      configFingerprint: CONFIG_SNAPSHOT.fingerprint,
      configSnapshotId: CONFIG_SNAPSHOT.configSnapshotId,
      resolvedInstance: { ucpath: "prod" },
      ...(options.parent === undefined ? {} : { parent: options.parent }),
      shape: options.parent === undefined ? "single" : "operation-member",
      priority: "bulk",
      dryRun: false,
      attempt: 1,
      runNumber: 1,
      now,
    });
  }
  return actionBindingQueuedRun;
}
