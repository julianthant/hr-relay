import { z } from "zod";
import { defineCanonicalInput } from "../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";
import { defineTaskContract } from "../../../src/models/task/task-contract.js";
import { flow } from "../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import { eligibilityRead, retryingRead } from "./source-bound-read-fixtures.js";
import { descriptorMetadata, WriteFixtureCanonicalInput, WriteFixtureInput } from "./write-sequencer-descriptors.js";
import {
  matchingWriteCommit, WriteFixtureCommit, WriteFixtureSaveCommit, WRITE_FIXTURE_EID, WRITE_FIXTURE_FINGERPRINT, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_WORKFLOW_ID, WriteFixturePrepare,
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

const routeSteps = ["route", "current-read", "former-read"];

export function branchWriteFixture(choose: () => "current" | "former", eids: Readonly<Record<"current" | "former", string>>,
  { formerReads = true, onRead }: { formerReads?: boolean; onRead?: () => void } = {}) {
  const commit = matchingWriteCommit(false);
  const read = { dependsOn: [], replay: "checkpoint", bind: ({ input }: { input: z.output<typeof Input> }) => {
    onRead?.();
    return { eid: input.eid };
  } } as const;
  const routed = flow(Input)
    .branch("route", { dependsOn: [], choose, cases: { current: ["current-read"], former: ["former-read"] } })
    .step("current-read", eligibilityRead, read);
  const write = { ...save, dependsOn: ["route"], commit: { uses: commit,
    bind: ({ input, outputs: { route } }: { input: z.output<typeof Input>; outputs: { route?: { selected: "current" | "former" } } }) =>
      ({ eid: route === undefined ? input.eid : EidSchema.parse(eids[route.selected]) }) } } as const;
  const never = { kind: "not-equals", of: { from: "input", path: "eid" }, value: WRITE_FIXTURE_EID } as const;
  const descriptor = defineWorkflowDescriptor({ ...definition, timeline: [
    { key: "route", label: "Route", nodes: routeSteps, manual: { off: "manual", form: { fields: [] }, produces: {},
      skips: routeSteps, orderOnlyReaders: [WRITE_FIXTURE_NODE_ID] } },
    { key: WRITE_FIXTURE_NODE_ID, label: "Save", nodes: [WRITE_FIXTURE_NODE_ID] },
  ], flow: routed
    .step("former-read", eligibilityRead, { ...read, ...(formerReads ? {} : { when: never }) })
    .transaction(WRITE_FIXTURE_NODE_ID, write)
    .build({ schema: commit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });
  return { commit, descriptor };
}

export function prerequisiteWriteFixture(replay: "checkpoint" | "always-rerun", readEid = () => String(WRITE_FIXTURE_EID),
  commit = matchingWriteCommit(false), beforePrepare?: () => void) {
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
        prepare: { uses: WriteFixturePrepare, bind: ({ input }) => {
        beforePrepare?.();
        return { eid: input.eid };
      } },
        commit: { uses: commit, bind: ({ outputs }) => ({ eid: outputs.eligible.eid }) } })
      .build({ schema: commit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }),
  });
  return { commit, descriptor };
}

export function saveAfterReadFixture(readEid: () => string, readBy: "commit" | "prepare" = "commit") {
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = WriteFixtureCommit;
  const commit = defineTaskContract({ id, title, effect, launch: { state: "live" }, input, output, errorCodes, subject, scenarios, example,
    writeSafety: { ...writeSafety, idempotency: { ...writeSafety.idempotency, key: () => `${WRITE_FIXTURE_EID}|fixture-submit` } } });
  const prepare = { uses: WriteFixturePrepare, bind: ({ input: { eid } }: { input: z.output<typeof WriteFixtureInput> }) => ({ eid }) };
  const options = { prepare, dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 } as const;
  const descriptor = defineWorkflowDescriptor({ ...descriptorMetadata({}, WriteFixtureCanonicalInput), flow: flow(WriteFixtureInput)
    .transaction("draft", { ...options, dependsOn: [], commit: { uses: WriteFixtureSaveCommit, bind: ({ input: { eid } }) => ({ eid }) } })
    .step("confirmed", eligibilityRead, { dependsOn: ["draft"], replay: "checkpoint", bind: () => ({ eid: EidSchema.parse(readEid()) }) })
    .transaction(WRITE_FIXTURE_NODE_ID, { ...options, dependsOn: ["confirmed"],
      prepare: { uses: WriteFixturePrepare, bind: ({ input: { eid }, outputs }) => ({ eid: readBy === "prepare" ? outputs.confirmed.eid : eid }) },
      commit: { uses: commit, bind: ({ input: { eid }, outputs }) => ({ eid: readBy === "commit" ? outputs.confirmed.eid : eid }) } })
    .build({ schema: commit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });
  return { commit, descriptor };
}

export function conditionalReadFixture() {
  const commit = matchingWriteCommit(false);
  const descriptor = defineWorkflowDescriptor({ ...definition, flow: flow(Input)
    .step("optional-read", eligibilityRead, { dependsOn: [], replay: "always-rerun", bind: save.prepare.bind,
      when: { kind: "not-equals", of: { from: "input", path: "eid" }, value: WRITE_FIXTURE_EID } })
    .transaction(WRITE_FIXTURE_NODE_ID, { ...save, dependsOn: [], commit: { uses: commit, bind: save.prepare.bind } })
    .build({ schema: commit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });
  return { descriptor, commit };
}

export function singleReadWriteFixture(retry: boolean) {
  const commit = matchingWriteCommit(false);
  const descriptor = defineWorkflowDescriptor({ ...definition, flow: flow(Input)
    .step("eligible", retry ? retryingRead : eligibilityRead, { dependsOn: [], replay: "always-rerun", bind: save.prepare.bind })
    .transaction(WRITE_FIXTURE_NODE_ID, { ...save, dependsOn: ["eligible"], commit: { uses: commit, bind: ({ outputs }) => ({ eid: outputs.eligible.eid }) } })
    .build({ schema: commit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });
  return { descriptor, commit };
}

export function aliasReadWriteFixture(alias: boolean) {
  const commit = matchingWriteCommit(false);
  const descriptor = defineWorkflowDescriptor({ ...definition, flow: flow(Input)
    .step("confirmed", eligibilityRead, { dependsOn: [], replay: "checkpoint",
      bind: ({ input }) => ({ eid: alias ? input.eid : EidSchema.parse("10000002") }) })
    .step("eligible", eligibilityRead, { dependsOn: ["confirmed"], replay: "always-rerun",
      bind: ({ input }) => ({ eid: input.eid, ...(alias ? { memo: "alias" } : {}) }) })
    .transaction(WRITE_FIXTURE_NODE_ID, { ...save, dependsOn: ["eligible"], commit: { uses: commit, bind: ({ outputs }) => ({ eid: outputs.eligible.eid }) } })
    .build({ schema: commit.output, dependsOn: [WRITE_FIXTURE_NODE_ID], derive: ({ outputs }) => outputs[WRITE_FIXTURE_NODE_ID].output }) });
  return { descriptor, commit };
}
