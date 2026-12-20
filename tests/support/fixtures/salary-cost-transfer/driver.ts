import type { z } from "zod";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { UcpathReadJobSummary } from "../../../../src/models/systems/ucpath/read-job-summary.js";
import { payrollExample } from "../../../../src/models/systems/ucpath/read-sct-payroll.js";
import type { UcpathStoreDriver } from "../../../../src/models/ui/ucpath-driver.js";
import { UcpathJobSummarySchema } from "../../../../src/models/ui/ucpath-job-summary.js";
import { SCT_DISPLAYED_NAME, SCT_STAGED_STATE, SctProof, SctVerdict, type SctTarget } from "../../../../src/models/ui/ucpath-salary-cost-transfer.js";
import { type Fingerprint, IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { sctIdempotencyKey, sctTargetDigest } from "../../../../src/rules/salary-cost-transfer/plan.js";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { assertMintedMutationCapability } from "../../../../src/workflow-kit/mutation-capability.js";

type Target = z.output<typeof SctTarget>;
type DriverOptions = {
  lost?: Target["phase"]; emptyRecheck?: boolean; rowDrift?: boolean;
  damage?: "missing" | "extra" | "stale"; wrongPerson?: boolean; wrongRecord?: boolean; mismatch?: boolean;
  serviceError?: "validate" | "submit"; unknown?: boolean;
};
const { request, observedAt } = payrollExample;
const displayedName = "Lee, Jordan";
const summary = UcpathJobSummarySchema.parse({ ...UcpathReadJobSummary.example, displayedName, emplId: request.emplId,
  jobRows: UcpathReadJobSummary.example.jobRows.map(job => ({ ...job, positionNumber: { state: "present", value: request.positionNumber } })) });

function saved(target: Target) {
  switch (target.phase) {
    case "draft": return SctProof.parse({ ...target, draftId: "SCT900001", displayedName, status: "Initiated", observedAt });
    case "run": return SctProof.parse({ ...target, groups: [{ groupId: "A", rowIds: ["9"], dates: ["10/10/2026"] }, { groupId: "B", rowIds: ["7"], dates: ["09/26/2026"] }], observedAt });
    case "validate": return SctProof.parse({ ...target, choices: [{ groupId: "A", label: "Apply Work-study" }, { groupId: "B", label: "Apply Work-study" }], messages: "", submitEnabled: true, observedAt });
    case "submit": return SctProof.parse({ ...target, transactionId: "SCT900001", status: "Submitted", approval: "Pending", observedAt });
  }
}

function damagedSubmitProof(proof: Extract<z.output<typeof SctProof>, { phase: "submit" }>, damage: NonNullable<DriverOptions["damage"]>) {
  const changed = structuredClone(proof);
  const [first, second] = changed.validation.run.groups;
  if (damage === "missing") changed.validation.run.groups.pop();
  if (damage === "extra") first.rowIds.push("8");
  if (damage === "stale") {
    [first.rowIds, second.rowIds] = [second.rowIds, first.rowIds];
    [first.dates, second.dates] = [second.dates, first.dates];
  }
  return SctVerdict.parse({ state: "present", proof: changed });
}

export function sctDriver(options: DriverOptions = {}) {
  const events: string[] = [];
  const savedActions = new Map<string, z.output<typeof SctProof>>();
  let firstRead = true;
  let staged: Fingerprint | undefined;
  const driver: UcpathStoreDriver = {
    ...createDeterministicUcpathPersonOrgDriver(undefined, { state: "read", summary }),
    async readSalaryCostTransferPayroll() {
      events.push("payroll");
      const snapshotTime = firstRead ? observedAt : IsoInstantSchema.parse("2026-11-24T18:00:15.000Z");
      const payEndDate = !firstRead && options.rowDrift ? "10/24/2026" : "10/10/2026";
      firstRead = false;
      return { ...payrollExample, observedAt: snapshotTime, rows: [...payrollExample.rows, { ...payrollExample.rows[0], rowId: "9", payEndDate }],
        emplRecord: options.wrongRecord ? "9" : "0" };
    },
    async readSalaryCostTransferSubject() { return options.wrongPerson ? "Sample, Different" : displayedName; },
    async read(id) {
      if (id !== SCT_DISPLAYED_NAME) throw new Error("Unexpected transfer observation");
      return driver.readSalaryCostTransferSubject();
    },
    async stageSalaryCostTransfer(target) {
      staged = sctTargetDigest(target);
      events.push("stage-" + target.phase);
      return { stagedPageState: SCT_STAGED_STATE, phase: target.phase, targetDigest: staged };
    },
    async probeSalaryCostTransfer(target) {
      const key = sctIdempotencyKey(target);
      const proof = savedActions.get(key);
      events.push("probe-" + target.phase);
      if (options.unknown) return { state: "unknown", reason: "No verified draft search", observedAt };
      if (proof?.phase === "submit" && options.damage) return damagedSubmitProof(proof, options.damage);
      if (proof && !options.emptyRecheck) return SctVerdict.parse({ state: "present", proof: options.mismatch ? { ...proof, draftId: "SCT900002" } : proof });
      return SctVerdict.parse({ state: "absent", evidence: { idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", key),
        source: SCT_DISPLAYED_NAME, sourceState: SCT_STAGED_STATE, observedAt, queryDigest: sctTargetDigest(target),
        evidenceRef: "observation:00000000-0000-4000-8000-000000000000" } });
    },
    async commitSalaryCostTransfer(target, capability) {
      assertMintedMutationCapability(capability);
      if (staged !== sctTargetDigest(target)) throw new Error("Wrong staged target");
      staged = undefined;
      events.push("commit-" + target.phase);
      if (options.serviceError === target.phase) throw new Error("Combination Code Validation Failed with reason: Communication Error - Web service Error (31001,94)");
      const proof = saved(target);
      savedActions.set(sctIdempotencyKey(target), proof);
      if (options.lost === target.phase) throw new Error("Connection lost after action");
      return proof;
    },
  };
  return { driver, events };
}
