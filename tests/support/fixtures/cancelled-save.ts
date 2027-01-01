import { z } from "zod";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { defineCanonicalInput } from "../../../src/models/workflow/canonical-input.js";
import { EidSchema, WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import { flow } from "../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import { WRITE_FIXTURE_EID, WRITE_FIXTURE_NODE_ID, WriteFixtureCommit, WriteFixturePrepare } from "./write-sequencer-contracts.js";
import { descriptorMetadata, writeFixtureQueuedRun } from "./write-sequencer-descriptors.js";

const input = z.strictObject({ name: EidSchema });
const value = { name: WRITE_FIXTURE_EID };
const canonicalInput = defineCanonicalInput(input, input, [value]);
export const receiptWriteDescriptor = defineWorkflowDescriptor({
  ...descriptorMetadata({}, canonicalInput),
  id: WorkflowIdSchema.parse("wiring-projection"),
  inputSubject: "name",
  identity: { matchKey: subject => subject.name },
  presentation: { title: () => "Receipt fixture" },
  flow: flow(input).transaction(WRITE_FIXTURE_NODE_ID, {
    dependsOn: [],
    prepare: { uses: WriteFixturePrepare, bind: ({ input }) => ({ eid: input.name }) },
    commit: { uses: WriteFixtureCommit, bind: ({ input }) => ({ eid: input.name }) },
    dryRun: "stop-after-prepare",
    probePolicy: "always",
    probeToFenceMaxMs: 30_000,
  }).build({ schema: z.strictObject({ done: z.boolean() }), dependsOn: [WRITE_FIXTURE_NODE_ID], derive: () => ({ done: true }) }),
});

export function receiptWriteRun(options: Parameters<typeof writeFixtureQueuedRun>[0] = {}): Record<string, unknown> {
  const queued = RunRecordSchema.parse(writeFixtureQueuedRun(options));
  return { ...queued, envelope: { ...queued.envelope, workflow: receiptWriteDescriptor.id },
    input: { raw: value, parsed: { ...queued.input.parsed, schemaHash: deriveSchemaHash(canonicalInput, "output"), value },
      ingressSchemaHash: deriveSchemaHash(input, "input") } };
}
