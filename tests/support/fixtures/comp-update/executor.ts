import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { assertMintedMutationCapability } from "../../../../src/workflow-kit/mutation-capability.js";
import { CompensationSourceSchema, CompensationStagedSchema, CompensationProofSchema, COMPENSATION_STAGED, type CompensationTarget } from "../../../../src/models/ui/ucpath-compensation.js";
import { COMP_JOB, COMP_HISTORY } from "./job-history.js";

export function compensationExecutorFixture(options: { noJob?: boolean; noHours?: boolean; oldClockIn?: boolean; afterSubmit?: "lost" | "missing"; cancelled?: boolean } = {}) {
  const events: string[] = [];
  let historyStart = "04/01/2026", positionNumber = "40012345", saved: CompensationTarget | undefined;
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
      if (saved === undefined || options.afterSubmit === "missing") return { state: "unknown" as const, reason: "Synthetic unavailable receipt", observedAt: now };
      return { state: "filed" as const, proof: CompensationProofSchema.parse({ ...saved, kind: "ucpath-paypath-compensation", transactionId: "P1234567", workflowStatus: "Submitted", requestStatus: "Pending Approval", source: "paypath-exact-receipt-read" }), observedAt: now };
    },
  };
  const unavailable = async (): Promise<never> => { throw new Error("This fixture only reads compensation work history"); };
  const kronos = {
    system: "new-kronos" as const, searchEmployee: unavailable, readSeparationTimecard: unavailable,
    async readCompensationWorkHistory(input: Readonly<{ emplId: string; expectedName: string; rangeStart: string; rangeEnd: string }>) {
      events.push("timecard");
      return { ...input, lastDateWorked: options.noHours ? null : "08/03/2026", lastClockInDate: options.oldClockIn ? "07/31/2026" : "08/03/2026", complete: true as const, observedAt: now };
    },
  };
  return { ucpath, kronos, events, changeDate: () => { historyStart = "04/02/2026"; }, changePosition: () => { positionNumber = "40012346"; } };
}
