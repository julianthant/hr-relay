import { z } from "zod";
import { ContractFieldPathSchema } from "../../../src/models/task/task-contract.js";
import { defineTaskContract } from "../../../src/models/task/task-contract.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";
import { ObservationIdSchema } from "../../../src/rules/identity/ids.js";
import { ScenarioIdSchema } from "../../../src/rules/identity/ids.js";
import { TaskIdSchema } from "../../../src/rules/identity/ids.js";

const INPUT = z.strictObject({ eid: EidSchema });
export const READ_OUTPUT = z.strictObject({ eid: EidSchema, found: z.literal(true) });
const COMMIT_OUTPUT = z.strictObject({ transactionId: z.string().min(1) });
const PROOF = z.strictObject({ transactionId: z.string().min(1) });
const OBSERVATION = ObservationIdSchema.parse("ucpath.person-org.displayed-eid");
export const SCENARIO = ScenarioIdSchema.parse("ucpath/person-org-happy");

export function personSubject(requiredAt: "before-subject-read" | "after-prepare-before-fence") {
  return {
    kind: "person" as const,
    expected: {
      fromInput: ContractFieldPathSchema.parse("eid"),
      identity: "eid" as const,
    },
    observe: OBSERVATION,
    match: "normalized-exact-eid" as const,
    requiredAt,
  };
}

export function readDefinition() {
  return {
    id: TaskIdSchema.parse("ucpath/search-person-org"),
    title: "Search Person Organizational Summary",
    effect: "read" as const,
    input: INPUT,
    output: READ_OUTPUT,
    errorCodes: ["eid-not-found", "unexpected-page-state"] as const,
    subject: personSubject("before-subject-read"),
    scenarios: [SCENARIO],
    freshness: {
      defaultMaxAgeMs: 0,
      byField: [{ path: ContractFieldPathSchema.parse("eid"), maxAgeMs: 0 }],
    },
    provenance: {
      default: "live" as const,
      byField: [{ path: ContractFieldPathSchema.parse("eid"), source: "live" as const }],
    },
    example: { eid: "10800000", found: true as const },
  };
}

export function readContract() {
  return defineTaskContract(readDefinition());
}

export function prepareDefinition() {
  return {
    id: TaskIdSchema.parse("ucpath/fill-person-org"),
    title: "Fill Person Organizational Summary",
    effect: "prepare" as const,
    input: INPUT,
    output: z.strictObject({ staged: z.literal(true) }),
    errorCodes: ["unexpected-page-state"] as const,
    subject: personSubject("after-prepare-before-fence"),
    scenarios: [SCENARIO],
    checkpoint: "in-memory-only" as const,
    example: { staged: true as const },
  };
}

export function prepareContract() {
  return defineTaskContract(prepareDefinition());
}

export function commitDefinition() {
  return {
    id: TaskIdSchema.parse("ucpath/submit-person-org"),
    title: "Submit Person Organizational Summary",
    effect: "commit" as const, launch: { state: "live" as const },
    input: INPUT,
    output: COMMIT_OUTPUT,
    errorCodes: ["submit-failed", "wrong-subject"] as const,
    subject: personSubject("after-prepare-before-fence"),
    scenarios: [SCENARIO],
    writeSafety: {
      completion: {
        kind: "receipt" as const,
        proofSchema: PROOF,
        proofFromOutput: (output: z.output<typeof COMMIT_OUTPUT>) => output,
        proofFromPresentProbe: ({ proof }: { proof: z.output<typeof PROOF> }) => proof,
        outputFromProof: (proof: z.output<typeof PROOF>) => proof,
      },
      idempotency: {
        probe: { taskId: TaskIdSchema.parse("ucpath/search-person-org"), effect: "read" as const },
        key: ({ eid }: z.output<typeof INPUT>) => `${eid}|person-org`,
        recoveryAbsence: {
          kind: "stabilized" as const,
          minSinceFenceMs: 1_000,
          consistentReads: 2 as const,
          minBetweenReadsMs: 500,
          requireSameSourceState: true as const,
        },
      },
    },
    example: { transactionId: "T123" },
  };
}

export function commitContract() {
  return defineTaskContract(commitDefinition());
}
