import { z } from "zod";
import { defineTaskContract } from "../../../src/models/task/task-contract.js";
import { taskImplFingerprint } from "../../../src/workflow-kit/fingerprints.js";
import { ContractFieldPathSchema } from "../../../src/models/task/task-contract.js";
import { EidSchema, taskId, FingerprintSchema, ObservationIdSchema, PageStateIdSchema, ScenarioIdSchema, TaskIdSchema } from "../../../src/rules/identity/ids.js";
import { deriveIdempotencyKeyDigest } from "../../../src/rules/write-safety/write-safety.js";
import { HASH_C, UUID_2, UUID_3, UUID_4 } from "./phase1c-contract-fixtures.js";

export const WRITE_FIXTURE_EID = "10812345";
export const WRITE_FIXTURE_KEY = `${WRITE_FIXTURE_EID}|fixture-termination`;
export const WRITE_FIXTURE_KEY_DIGEST = deriveIdempotencyKeyDigest("ucpath", WRITE_FIXTURE_KEY);
export const WRITE_FIXTURE_SCENARIO = ScenarioIdSchema.parse("ucpath/write-fixture-happy");
export const WRITE_FIXTURE_OBSERVATION = ObservationIdSchema.parse("ucpath.write-fixture.subject-eid");
export const WRITE_FIXTURE_STAGED_STATE = PageStateIdSchema.parse("ucpath.write-fixture.staged");
export const WRITE_FIXTURE_WORKFLOW_ID = "write-fixture";
export const WRITE_FIXTURE_NODE_ID = "submit-write";
export const WRITE_FIXTURE_RUN_ID = UUID_2;
export const WRITE_FIXTURE_ITEM_ID = UUID_3;
export const WRITE_FIXTURE_WORKER_ID = "write-fixture-worker-1";
export const WRITE_FIXTURE_FINGERPRINT = FingerprintSchema.parse("e".repeat(64));
export const WRITE_FIXTURE_SECRET_CANARY = "RAW_TRANSACTION_SECRET_CANARY";

const SubjectInput = z.strictObject({ eid: EidSchema });
export const WriteFixtureProofSchema = z.strictObject({
  transactionId: z.string().regex(/^T\d{6,}$/),
  documentNumber: z.string().optional(),
});
export const ProbeOutputSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), proof: WriteFixtureProofSchema }),
  z.strictObject({
    state: z.literal("absent"),
    evidence: z.strictObject({
      idempotencyKeyDigest: FingerprintSchema,
      source: ObservationIdSchema,
      sourceState: PageStateIdSchema,
      observedAt: z.iso.datetime({ offset: true }),
      queryDigest: FingerprintSchema,
      evidenceRef: z.string().regex(/^(observation|artifact|span):[A-Za-z0-9/_.:#-]{1,256}$/),
    }),
  }),
  z.strictObject({
    state: z.literal("ambiguous"),
    matches: z.number().int().min(2),
    observedAt: z.iso.datetime({ offset: true }),
    queryDigest: FingerprintSchema,
    evidence: z.array(z.string().regex(/^(observation|artifact|span):[A-Za-z0-9/_.:#-]{1,256}$/)).min(2),
  }),
  z.strictObject({
    state: z.literal("unknown"),
    reason: z.string().min(1),
    observedAt: z.iso.datetime({ offset: true }),
  }),
]);

export function ambiguousProbeVerdict(observedAt: string) {
  return {
    state: "ambiguous" as const,
    matches: 2,
    observedAt,
    queryDigest: HASH_C,
    evidence: [`observation:${UUID_4}`, `observation:${UUID_2}`],
  };
}

export function unknownProbeVerdict(observedAt: string, reason = "grid did not render") {
  return { state: "unknown" as const, reason, observedAt };
}

function personSubject(requiredAt: "before-subject-read" | "after-prepare-before-fence") {
  return {
    kind: "person" as const,
    expected: { fromInput: ContractFieldPathSchema.parse("eid"), identity: "eid" as const },
    observe: WRITE_FIXTURE_OBSERVATION,
    match: "normalized-exact-eid" as const,
    requiredAt,
  };
}

export function absentProbeEvidence(observedAt: string, evidenceRef = `observation:${UUID_4}`) {
  return {
    state: "absent" as const,
    evidence: {
      idempotencyKeyDigest: WRITE_FIXTURE_KEY_DIGEST,
      source: WRITE_FIXTURE_OBSERVATION,
      sourceState: WRITE_FIXTURE_STAGED_STATE,
      observedAt,
      queryDigest: HASH_C,
      evidenceRef,
    },
  };
}

export const WriteFixtureProbe = defineTaskContract({
  id: taskId("ucpath/read-write-fixture-probe"),
  title: "Read Write Fixture Probe",
  effect: "read" as const,
  input: SubjectInput,
  output: ProbeOutputSchema,
  errorCodes: ["unexpected-page-state"] as const,
  subject: personSubject("before-subject-read"),
  scenarios: [WRITE_FIXTURE_SCENARIO],
  freshness: { defaultMaxAgeMs: 0 },
  provenance: { default: "live" as const },
  example: absentProbeEvidence("2026-08-03T09:00:00.000Z"),
});

export const WriteFixturePrepare = defineTaskContract({
  id: taskId("ucpath/fill-write-fixture"),
  title: "Fill Write Fixture",
  effect: "prepare" as const,
  input: SubjectInput,
  output: z.strictObject({ staged: z.literal(true), stagedPageState: PageStateIdSchema }),
  errorCodes: ["unexpected-page-state"] as const,
  subject: personSubject("after-prepare-before-fence"),
  scenarios: [WRITE_FIXTURE_SCENARIO],
  checkpoint: "in-memory-only" as const,
  example: { staged: true as const, stagedPageState: WRITE_FIXTURE_STAGED_STATE },
});

export const WRITE_FIXTURE_FOREIGN_RECEIPT = "T000000";

export function writeFixtureAttribution({ proof }: Readonly<{ proof: z.output<typeof WriteFixtureProofSchema> }>): boolean {
  return proof.transactionId !== WRITE_FIXTURE_FOREIGN_RECEIPT;
}

export const WriteFixtureCommit = defineTaskContract({
  id: taskId("ucpath/submit-write-fixture"),
  title: "Submit Write Fixture",
  effect: "commit" as const, launch: { state: "live" },
  input: SubjectInput,
  output: WriteFixtureProofSchema,
  errorCodes: ["submit-failed"] as const,
  subject: personSubject("after-prepare-before-fence"),
  scenarios: [WRITE_FIXTURE_SCENARIO],
  writeSafety: {
    completion: {
      kind: "receipt" as const,
      proofSchema: WriteFixtureProofSchema,
      proofFromOutput: (output: z.output<typeof WriteFixtureProofSchema>) => output,
      proofFromPresentProbe: ({ proof }: { proof: z.output<typeof WriteFixtureProofSchema> }) => proof,
      outputFromProof: (proof: z.output<typeof WriteFixtureProofSchema>) => proof,
    },
    attemptAttribution: writeFixtureAttribution,
    idempotency: {
      probe: { taskId: TaskIdSchema.parse("ucpath/read-write-fixture-probe"), effect: "read" as const },
      key: ({ eid }: z.output<typeof SubjectInput>) => `${eid}|fixture-termination`,
      recoveryAbsence: {
        kind: "stabilized" as const,
        minSinceFenceMs: 30_000,
        consistentReads: 2 as const,
        minBetweenReadsMs: 5_000,
        requireSameSourceState: true as const,
      },
    },
  },
  example: { transactionId: "T123456" },
});

export const WRITE_FIXTURE_IMPL_FINGERPRINT = taskImplFingerprint(WriteFixtureCommit);

export const WriteFixtureVerify = defineTaskContract({
  id: taskId("ucpath/read-write-fixture-verify"),
  title: "Read Write Fixture Verify",
  effect: "read" as const,
  input: SubjectInput,
  output: ProbeOutputSchema,
  errorCodes: ["unexpected-page-state"] as const,
  subject: personSubject("before-subject-read"),
  scenarios: [WRITE_FIXTURE_SCENARIO],
  freshness: { defaultMaxAgeMs: 0 },
  provenance: { default: "live" as const },
  example: { state: "present" as const, proof: { transactionId: "T123456" } },
});

export const WriteFixtureSaveCommit = defineTaskContract({
  id: taskId("ucpath/save-write-fixture"),
  title: "Save Write Fixture",
  effect: "commit" as const, launch: { state: "live" },
  input: SubjectInput,
  output: WriteFixtureProofSchema,
  errorCodes: ["submit-failed"] as const,
  subject: personSubject("after-prepare-before-fence"),
  scenarios: [WRITE_FIXTURE_SCENARIO],
  writeSafety: {
    completion: {
      kind: "save-verify" as const,
      verify: { taskId: TaskIdSchema.parse("ucpath/read-write-fixture-verify"), effect: "read" as const },
      proofSchema: WriteFixtureProofSchema,
      proofFromOutput: (output: z.output<typeof WriteFixtureProofSchema>) => output,
      proofFromPresentProbe: ({ proof }: { proof: z.output<typeof WriteFixtureProofSchema> }) => proof,
      outputFromProof: (proof: z.output<typeof WriteFixtureProofSchema>) => proof,
    },
    attemptAttribution: writeFixtureAttribution,
    idempotency: {
      probe: { taskId: TaskIdSchema.parse("ucpath/read-write-fixture-probe"), effect: "read" as const },
      key: ({ eid }: z.output<typeof SubjectInput>) => `${eid}|fixture-termination`,
      recoveryAbsence: {
        kind: "operator-only" as const,
        reason: "the fixture save target has no trustworthy negative read",
      },
    },
  },
  example: { transactionId: "T123456" },
});

export const WRITE_FIXTURE_TASK_IDS = Object.freeze([
  WriteFixtureProbe.id,
  WriteFixturePrepare.id,
  WriteFixtureCommit.id,
  WriteFixtureSaveCommit.id,
  WriteFixtureVerify.id,
]);

export const WRITE_FIXTURE_NOW = "2026-08-03T09:00:00.000Z";

export function matchingWriteCommit(readback: boolean) {
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = WriteFixtureCommit;
  const completion = readback ? WriteFixtureSaveCommit.writeSafety.completion : writeSafety.completion;
  return defineTaskContract({ id, title, effect, launch: { state: "live" }, input, output, errorCodes, subject, scenarios, example,
    writeSafety: {
      completion: { ...completion, effectIdentity: proof => proof.transactionId },
      idempotency: { ...writeSafety.idempotency, key: () => WRITE_FIXTURE_KEY, repeat: "forbidden" },
      attemptAttribution: writeFixtureAttribution,
      matchesRetainedProof: (request, proof) => request.eid === proof.documentNumber,
    } });
}
