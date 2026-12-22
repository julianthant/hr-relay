import { z } from "zod";
import { defineCanonicalInput } from "../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";
import { flow } from "../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import { eligibilityRead } from "./source-bound-read-fixtures.js";
import {
  matchingWriteCommit, WRITE_FIXTURE_EID, WRITE_FIXTURE_FINGERPRINT, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_WORKFLOW_ID, WriteFixturePrepare,
} from "./write-sequencer-contracts.js";

const Input = z.strictObject({ eid: EidSchema });

const save = { prepare: { uses: WriteFixturePrepare, bind: ({ input }: { input: z.output<typeof Input> }) => ({ eid: input.eid }) },
  dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 } as const;
const definition = {
  id: WRITE_FIXTURE_WORKFLOW_ID, version: 1, contractFingerprint: WRITE_FIXTURE_FINGERPRINT,
  code: "wf", label: "Write Fixture", icon: "ShieldCheck", category: "operations",
  canonicalInput: defineCanonicalInput(Input, Input, [{ eid: WRITE_FIXTURE_EID }]),
  inputSubject: "eid", surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: {}, details: [], identity: { matchKey: (input: z.output<typeof Input>) => `eid:${input.eid}` },
  presentation: { title: (input: z.output<typeof Input>) => `Write fixture ${input.eid}` }, scenarios: ["write-fixture/happy"],
} as const;

export function branchWriteFixture(choose: () => "current" | "former", eids: Readonly<Record<"current" | "former", string>>) {
  const commit = matchingWriteCommit(false);
  const read = { dependsOn: ["route"], replay: "checkpoint", bind: ({ input }: { input: z.output<typeof Input> }) => ({ eid: input.eid }) } as const;
  const descriptor = defineWorkflowDescriptor({
    ...definition,
    flow: flow(Input)
      .branch("route", { dependsOn: [], choose, cases: { current: ["current-read"], former: ["former-read"] } })
      .step("current-read", eligibilityRead, read)
      .step("former-read", eligibilityRead, read)
      .transaction(WRITE_FIXTURE_NODE_ID, { ...save, dependsOn: ["route"],
        commit: { uses: commit, bind: ({ outputs }) => ({ eid: EidSchema.parse(eids[outputs.route.selected]) }) } })
      .build({ schema: commit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }),
  });
  return { commit, descriptor };
}

export function prerequisiteWriteFixture(replay: "checkpoint" | "always-rerun", readEid = () => String(WRITE_FIXTURE_EID),
  commit = matchingWriteCommit(false)) {
  const descriptor = defineWorkflowDescriptor({
    ...definition,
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
      .transaction(WRITE_FIXTURE_NODE_ID, { ...save, dependsOn: ["confirmed", "eligible"],
        commit: { uses: commit, bind: ({ outputs }) => ({ eid: outputs.eligible.eid }) } })
      .build({ schema: commit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }),
  });
  return { commit, descriptor };
}
