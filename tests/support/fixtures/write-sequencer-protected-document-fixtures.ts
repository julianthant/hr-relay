import { z } from "zod";
import { defineTaskContract } from "../../../src/models/task/task-contract.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";
import { defineWorkerSessionProvider } from "../../../src/workflow-kit/session.js";
import { defineBrowserStore, defineTaskStoreRegistry, type TaskStoreRegistry } from "../../../src/workflow-kit/task-registry.js";
import { defineTask } from "../../../src/workflow-kit/task.js";
import {
  absentProbeEvidence, WRITE_FIXTURE_SCENARIO, WRITE_FIXTURE_STAGED_STATE, WriteFixtureCommit,
  WriteFixturePrepare, WriteFixtureProbe, WriteFixtureProofSchema,
} from "./write-sequencer-contracts.js";
import { writeFixtureDriverDeclaration, type WriteFixtureWorld } from "./write-sequencer-fixtures.js";

const protectedDocumentSession = defineWorkerSessionProvider("ucpath");

/* ── protected-document variant: the permanent key derives from a protected input ── */

const ProtectedDocumentInput = z.strictObject({ eid: EidSchema, documentNumber: z.string().min(1) });

export function protectedDocumentFixtureKey(documentNumber: string): string {
  return `protected-document:${documentNumber}`;
}

export const ProtectedDocumentFixtureProbe = defineTaskContract({
  id: WriteFixtureProbe.id,
  title: "Read Protected Document Fixture Probe",
  effect: "read" as const,
  input: ProtectedDocumentInput,
  output: WriteFixtureProbe.output,
  errorCodes: ["unexpected-page-state"] as const,
  subject: WriteFixtureProbe.subject,
  scenarios: [WRITE_FIXTURE_SCENARIO],
  freshness: { defaultMaxAgeMs: 0 },
  provenance: { default: "live" as const },
  example: absentProbeEvidence("2026-08-03T09:00:00.000Z"),
});

export const ProtectedDocumentFixtureCommit = defineTaskContract({
  id: WriteFixtureCommit.id,
  title: "Submit Protected Document Fixture",
  effect: "commit" as const,
  input: ProtectedDocumentInput,
  output: WriteFixtureProofSchema,
  errorCodes: ["submit-failed"] as const,
  subject: WriteFixtureCommit.subject,
  scenarios: [WRITE_FIXTURE_SCENARIO],
  writeSafety: {
    completion: WriteFixtureCommit.writeSafety.completion,
    idempotency: {
      probe: { taskId: ProtectedDocumentFixtureProbe.id, effect: "read" as const },
      key: ({ documentNumber }: z.output<typeof ProtectedDocumentInput>) => protectedDocumentFixtureKey(documentNumber),
      recoveryAbsence: WriteFixtureCommit.writeSafety.idempotency.recoveryAbsence,
    },
  },
  example: { transactionId: "T123456", documentNumber: "12345678" },
});

/** The fixture store with the protected-document probe and commit in place of the EID-keyed pair, under the same task IDs. */
export function buildProtectedDocumentWriteFixtureRegistry(world: WriteFixtureWorld): TaskStoreRegistry {
  const probe = defineTask(writeFixtureDriverDeclaration, ProtectedDocumentFixtureProbe, {
    sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
    async run({ input, ctx }) {
      world.events.push("probe");
      const next = world.probeResults.shift();
      if (next === undefined) throw new Error("protected-document probe was invoked with no queued result");
      const verdict = WriteFixtureProbe.output.parse(next);
      ctx.recordData([
        { direction: "read", field: "state", value: verdict.state },
        { direction: "read", field: "eid", value: input.eid },
      ]);
      return verdict;
    },
  });
  const prepare = defineTask(writeFixtureDriverDeclaration, WriteFixturePrepare, {
    sessions: [{ system: "ucpath", access: "transaction", session: "reuse-worker" }],
    async run({ ctx }) {
      world.events.push("prepare");
      await ctx.driver.prepare("ucpath.write-fixture.eid-input");
      const staged = { staged: true as const, stagedPageState: WRITE_FIXTURE_STAGED_STATE };
      ctx.recordData([
        { direction: "write", field: "staged", value: staged.staged },
        { direction: "read", field: "stagedPageState", value: staged.stagedPageState },
      ]);
      return staged;
    },
  });
  const commit = defineTask(writeFixtureDriverDeclaration, ProtectedDocumentFixtureCommit, {
    sessions: [{ system: "ucpath", access: "transaction", session: "reuse-worker" }],
    async run({ ctx }) {
      await ctx.driver.commit("ucpath.write-fixture.save-submit", ctx.mutation);
      const proof = WriteFixtureProofSchema.parse(world.commitOutput);
      ctx.recordData({ direction: "write", field: "transactionId", value: proof.transactionId });
      return proof;
    },
  });
  const store = defineBrowserStore("ucpath", writeFixtureDriverDeclaration, protectedDocumentSession, {
    readWriteFixtureProbe: probe,
    fillWriteFixture: prepare,
    submitWriteFixture: commit,
  });
  return defineTaskStoreRegistry([store], {
    scenarioIds: [WRITE_FIXTURE_SCENARIO],
    tasks: [ProtectedDocumentFixtureProbe, WriteFixturePrepare, ProtectedDocumentFixtureCommit].map(({ id, effect }) => ({ id, effect })),
  });
}
