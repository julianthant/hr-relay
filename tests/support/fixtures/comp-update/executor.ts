import { refusePayRuleOperations } from "../new-kronos.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { UcpathSubmitCompensation } from "../../../../src/models/systems/ucpath/submit-compensation.js";
import { executorSteps, executorStores } from "../integration/executor-contracts.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { compensationWorkflow } from "../../../../src/workflows/comp-update/workflow.js";
import { ucpathStore } from "../../../../src/backend/systems/ucpath/task-registry.js";
import { ucpathDriver } from "../../../../src/backend/systems/ucpath/driver-declaration.js";
import { ucpathSession } from "../../../../src/backend/systems/ucpath/session-provider.js";
import { matchCompensationTask } from "../../../../src/backend/systems/ucpath/tasks/match-compensation.js";
import { compensationKey, CompensationVerdictSchema } from "../../../../src/models/systems/ucpath/match-compensation.js";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { defineBrowserStore } from "../../../../src/workflow-kit/task-registry.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { assertMintedMutationCapability } from "../../../../src/workflow-kit/mutation-capability.js";
import { CompensationSourceSchema, CompensationStagedSchema, CompensationProofSchema, COMPENSATION_STAGED, type CompensationProof, type CompensationTarget } from "../../../../src/models/ui/ucpath-compensation.js";
import { COMP_JOB, COMP_HISTORY } from "./job-history.js";

export const compensationExecutorDescriptor = compileWorkflow({ ...compensationWorkflow, surfaces: {} }).descriptor;

const { __sealed: _seal, ...submission } = UcpathSubmitCompensation;
const syntheticSubmission = defineTaskContract({ ...submission, writeSafety: { ...submission.writeSafety,
  savedRecovery: { membership: "complete-and-stable",
    identify: (proof: CompensationProof) => ["ucpath", "compensation", proof.emplId, proof.transactionId] as const },
} });
const syntheticSubmit = defineTask(ucpathDriver, syntheticSubmission, ucpathStore.tasks.submitCompensation.impl);
export const syntheticSavedDescriptor = compileWorkflow({ ...compensationWorkflow, surfaces: {},
  steps: executorSteps(compensationWorkflow.steps, { "save-compensation": syntheticSubmission }) }).descriptor;

type CompensationFixtureOptions = {
  syntheticSavedRecovery?: boolean;
  lastDateWorked?: string; lastClockInDate?: string;
  noJob?: boolean; noHours?: boolean; oldClockIn?: boolean; afterSubmit?: "lost" | "missing" | "wrong-detail" | "verify-wrong-detail";
  preview?: boolean; cancelled?: boolean; initialAbsence?: boolean; staleAbsence?: boolean; recoverPositive?: boolean;
};

export function compensationExecutorFixture(options: CompensationFixtureOptions = {}) {
  const events: string[] = [];
  let historyStart = "04/01/2026", positionNumber = "40012345", saved: CompensationTarget | undefined;
  let receiptReads = 0;
  const now = "2026-08-03T18:00:00.000Z";
  const ucpath = { ...createDeterministicUcpathPersonOrgDriver(),
    async readCompensationSource() {
      events.push("eligibility");
      if (options.cancelled) throw new DOMException("Cancelled", "AbortError");
      return CompensationSourceSchema.parse(options.noJob ? { state: "no-active-job", observedAt: now }
        : { state: "read", job: { ...COMP_JOB, positionNumber }, history: [{ ...COMP_HISTORY[0], positionNumber, effectiveDate: historyStart }], observedAt: now });
    },
    async probeCompensation() {
      events.push("probe");
      if (options.recoverPositive === true && saved !== undefined) return { state: "filed" as const, proof: CompensationProofSchema.parse({ ...saved,
        kind: "ucpath-paypath-compensation", transactionId: "P1234567", workflowStatus: "Submitted", requestStatus: "Pending Approval",
        source: "paypath-linked-saved-detail-read" }), observedAt: now };
      return { state: "new" as const, observedAt: now };
    },
    async stageCompensation(target: CompensationTarget) {
      events.push("prepare");
      return CompensationStagedSchema.parse({ pageStateId: COMPENSATION_STAGED, target, displayedName: COMP_JOB.expectedName, observedAt: now });
    },
    async readPayPathSubject() { return COMP_JOB.expectedName; },
    async read() { return COMP_JOB.expectedName; },
    async submitCompensation(target: CompensationTarget, capability: Parameters<typeof assertMintedMutationCapability>[0]) {
      assertMintedMutationCapability(capability);
      events.push("submit");
      saved = target;
      if (options.afterSubmit === "lost") throw new Error("Synthetic response loss");
    },
    async readCompensationReceipt() {
      events.push("receipt");
      receiptReads++;
      if (saved === undefined || options.afterSubmit === "missing") return { state: "unknown" as const, reason: "Synthetic unavailable receipt", observedAt: now };
      const wrongDetail = options.afterSubmit === "wrong-detail" || (options.afterSubmit === "verify-wrong-detail" && receiptReads > 1);
      return { state: "filed" as const, proof: CompensationProofSchema.parse({ ...saved, ...(wrongDetail ? { positionNumber: "40012346" } : {}),
        kind: "ucpath-paypath-compensation", transactionId: "P1234567", workflowStatus: "Submitted", requestStatus: "Pending Approval",
        source: "paypath-linked-saved-detail-read" }), observedAt: now };
    },
  };
  return { ucpath, kronos: compensationKronosFixture(options, events, now), events, stores: compensationSyntheticStore(options, events, now),
    changeDate: () => { historyStart = "04/02/2026"; }, changePosition: () => { positionNumber = "40012346"; },
  };
}

function compensationKronosFixture(options: CompensationFixtureOptions, events: string[], now: string) {
  const unavailable = async (): Promise<never> => { throw new Error("This fixture only reads compensation work history"); };
  return {
    system: "new-kronos" as const, ...refusePayRuleOperations, searchEmployee: unavailable, readSeparationTimecard: unavailable,
    async readCompensationWorkHistory(input: Readonly<{ emplId: string; expectedName: string; rangeStart: string; rangeEnd: string }>) {
      events.push("timecard");
      return { ...input, lastDateWorked: options.noHours ? null : options.lastDateWorked ?? "08/03/2026",
        lastClockInDate: options.oldClockIn ? "07/31/2026" : options.lastClockInDate ?? "08/03/2026", complete: true as const, observedAt: now };
    },
  };
}

function compensationSyntheticStore(options: CompensationFixtureOptions, events: string[], observedAt: string) {
  let firstAbsence = options.initialAbsence !== false;
  const match = defineTask(ucpathDriver, matchCompensationTask.contract, {
    sessions: matchCompensationTask.impl.sessions,
    async run({ input, ctx }) {
      if (!firstAbsence && !(options.staleAbsence && events.includes("submit"))) return matchCompensationTask.impl.run({ input, ctx });
      firstAbsence = options.preview === true;
      events.push("synthetic-independent-absence");
      return CompensationVerdictSchema.parse({ state: "absent", evidence: {
        idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", compensationKey(input)), source: "ucpath.compensation.synthetic-history",
        sourceState: "ucpath.compensation.synthetic-history-complete", observedAt, queryDigest: "a".repeat(64),
        evidenceRef: "observation:aaaaaaaa-0000-4000-8000-000000000001",
      } });
    },
  });
  const submitCompensation = options.syntheticSavedRecovery ? syntheticSubmit : ucpathStore.tasks.submitCompensation;
  const replacement = defineBrowserStore("ucpath", ucpathDriver, ucpathSession, { ...ucpathStore.tasks, submitCompensation, matchCompensation: match });
  return executorStores(replacement);
}
