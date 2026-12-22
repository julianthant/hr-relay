import { z } from "zod";
import { defineCanonicalInput } from "../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";
import { defineTaskContract } from "../../../src/models/task/task-contract.js";
import { flow } from "../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import { eligibilityRead } from "./source-bound-read-fixtures.js";
import { descriptorMetadata, WriteFixtureCanonicalInput, WriteFixtureInput } from "./write-sequencer-descriptors.js";
import {
  matchingWriteCommit, WriteFixtureCommit, WriteFixtureSaveCommit, WRITE_FIXTURE_EID, WRITE_FIXTURE_FINGERPRINT, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_WORKFLOW_ID, WriteFixturePrepare,
} from "./write-sequencer-contracts.js";

const Input = z.strictObject({ eid: EidSchema });

export function prerequisiteWriteFixture(replay: "checkpoint" | "always-rerun", readEid = () => String(WRITE_FIXTURE_EID),
  commit = matchingWriteCommit(false)) {
  const descriptor = defineWorkflowDescriptor({
    id: WRITE_FIXTURE_WORKFLOW_ID, version: 1, contractFingerprint: WRITE_FIXTURE_FINGERPRINT,
    code: "wf", label: "Write Fixture", icon: "ShieldCheck", category: "operations",
    canonicalInput: defineCanonicalInput(Input, Input, [{ eid: WRITE_FIXTURE_EID }]),
    inputSubject: "eid", surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {}, details: [], identity: { matchKey: input => `eid:${input.eid}` },
    presentation: { title: input => `Write fixture ${input.eid}` }, scenarios: ["write-fixture/happy"],
    timeline: [
      { key: "confirmed", label: "Confirmed", nodes: ["confirmed"] },
      { key: "eligible", label: "Eligible", nodes: ["eligible"], manual: {
        off: "manual", form: { fields: [] }, produces: { eligible: () => ({ eid: WRITE_FIXTURE_EID }) },
      } },
      { key: WRITE_FIXTURE_NODE_ID, label: "Save", nodes: [WRITE_FIXTURE_NODE_ID] },
    ],
    flow: flow(Input)
      .step("confirmed", eligibilityRead, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => ({ eid: input.eid }) })
      .step("eligible", eligibilityRead, { dependsOn: [], replay, bind: () => ({ eid: EidSchema.parse(readEid()) }) })
      .transaction(WRITE_FIXTURE_NODE_ID, {
        dependsOn: ["confirmed", "eligible"],
        prepare: { uses: WriteFixturePrepare, bind: ({ input }) => ({ eid: input.eid }) },
        commit: { uses: commit, bind: ({ outputs }) => ({ eid: outputs.eligible.eid }) },
        dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000,
      })
      .build({ schema: commit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }),
  });
  return { commit, descriptor };
}

export function saveAfterReadFixture(readEid: () => string) {
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = WriteFixtureCommit;
  const commit = defineTaskContract({ id, title, effect, input, output, errorCodes, subject, scenarios, example,
    writeSafety: { ...writeSafety, idempotency: { ...writeSafety.idempotency, key: () => `${WRITE_FIXTURE_EID}|fixture-submit` } } });
  const prepare = { uses: WriteFixturePrepare, bind: ({ input: { eid } }: { input: z.output<typeof WriteFixtureInput> }) => ({ eid }) };
  const options = { prepare, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 } as const;
  const descriptor = defineWorkflowDescriptor({ ...descriptorMetadata({}, WriteFixtureCanonicalInput), flow: flow(WriteFixtureInput)
    .transaction("draft", { ...options, dependsOn: [], commit: { uses: WriteFixtureSaveCommit, bind: ({ input: { eid } }) => ({ eid }) } })
    .step("confirmed", eligibilityRead, { dependsOn: ["draft"], replay: "checkpoint", bind: () => ({ eid: EidSchema.parse(readEid()) }) })
    .transaction(WRITE_FIXTURE_NODE_ID, { ...options, dependsOn: ["confirmed"], commit: { uses: commit, bind: ({ outputs }) => ({ eid: outputs.confirmed.eid }) } })
    .build({ schema: commit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });
  return { commit, descriptor };
}
