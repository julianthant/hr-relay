import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { UcpathReadJobSummary } from "../../../../src/models/systems/ucpath/read-job-summary.js";
import { payrollExample } from "../../../../src/models/systems/ucpath/read-sct-payroll.js";
import type { UcpathStoreDriver } from "../../../../src/models/ui/ucpath-driver.js";
import { UcpathJobSummarySchema } from "../../../../src/models/ui/ucpath-job-summary.js";
import { SCT_DISPLAYED_NAME, SCT_STAGED_STATE, SctProof, SctVerdict, type SctPayrollRow, type SctTarget } from "../../../../src/models/ui/ucpath-salary-cost-transfer.js";
import { type Fingerprint, IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { matchesSctProofTarget, planSctSelection, sctIdempotencyKey, sctTargetDigest } from "../../../../src/rules/salary-cost-transfer/plan.js";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { assertMintedMutationCapability } from "../../../../src/workflow-kit/mutation-capability.js";

type Target = z.output<typeof SctTarget>;
type PayrollRow = z.output<typeof SctPayrollRow>;
type Phase = Target["phase"];
type DriverOptions = {
  lost?: Phase; emptyRecheck?: boolean; rowDrift?: boolean;
  damage?: "missing" | "missing-member" | "extra" | "stale" | "duplicate" | "counter";
  wrongPerson?: boolean; wrongRecord?: boolean; mismatch?: boolean;
  serviceError?: "validate" | "submit"; unknown?: boolean; reopened?: boolean;
  onStage?: (phase: Phase) => void;
};
const { request, observedAt } = payrollExample;
export const sctReopenedReadAt = IsoInstantSchema.parse("2026-11-24T18:00:30.000Z");
const verificationAt = IsoInstantSchema.parse("2026-11-24T18:00:05.000Z");
const nextPayrollAt = IsoInstantSchema.parse("2026-11-24T18:00:15.000Z");
const displayedName = "Lee, Jordan";
const draftId = "SCT900001";
const summary = UcpathJobSummarySchema.parse({ ...UcpathReadJobSummary.example, displayedName, emplId: request.emplId,
  jobRows: UcpathReadJobSummary.example.jobRows.map(job => ({ ...job, positionNumber: { state: "present", value: request.positionNumber } })) });

export function sctRemote({ sameDate = false } = {}) {
  const payEndDate = sameDate ? "09/26/2026" : "10/10/2026";
  const payroll = { ...payrollExample, rows: [...payrollExample.rows, { ...payrollExample.rows[0], rowId: "member-retro", payEndDate }] };
  return {
    saved: new Set<Phase>(),
    payroll,
    employee: summary,
    draft: { draftId, status: "Initiated", displayedName },
    groups: [
      { groupId: "A", members: [{ rowId: "member-retro", date: payEndDate }], memberCount: 1 },
      { groupId: "B", members: [{ rowId: "member-earned", date: "09/26/2026" }], memberCount: 1 },
    ],
    groupCount: 2,
    validation: {
      comments: sameDate ? "Retroactively charging Work Study for PPE 09/26/2026."
        : "Retroactively charging Work Study for PPE 09/26/2026, 10/10/2026.",
      reasonCode: "Other (Specify in Comments)",
      choices: [{ groupId: "A", label: "Apply Work-study" }, { groupId: "B", label: "Apply Work-study" }],
      messages: "", submitEnabled: true,
    },
    submission: { transactionId: draftId, status: "Submitted", approval: "Pending" },
  };
}

type Remote = ReturnType<typeof sctRemote>;

function assertObservedMemberPeriods(groups: Remote["groups"], selectedRows: readonly PayrollRow[]) {
  if (new Set(groups.map(({ groupId }) => groupId)).size !== groups.length) {
    throw new Error("Duplicate synthetic redistribution group ID");
  }
  const remaining = new Map(selectedRows.map(({ rowId, payEndDate }) => [rowId, payEndDate]));
  for (const { members } of groups) {
    for (const { rowId, date } of members) {
      const expected = remaining.get(rowId);
      if (expected === undefined || expected !== date) {
        throw new Error("Synthetic redistribution member or pay-end date differs from the protected draft");
      }
      remaining.delete(rowId);
    }
  }
  if (remaining.size !== 0) throw new Error("Synthetic redistribution omits a protected draft member");
}

function readGroups(remote: Remote, options: DriverOptions, selectedRows: readonly PayrollRow[]) {
  const groups = structuredClone(remote.groups);
  const [first, second] = groups;
  if (options.damage === "missing") groups.pop();
  if (options.damage === "missing-member") first.members.pop();
  if (options.damage === "extra") {
    first.members.push({ rowId: "member-other", date: "10/10/2026" });
    first.memberCount += 1;
  }
  if (options.damage === "duplicate") first.members[0] = second.members[0];
  if (options.damage === "stale") [first.members, second.members] = [second.members, first.members];
  if (options.damage === "counter") first.memberCount = 0;
  if (groups.length !== remote.groupCount || groups.some(group => group.memberCount === 0 || group.members.length !== group.memberCount)) {
    throw new Error("Incomplete synthetic redistribution grid");
  }
  assertObservedMemberPeriods(groups, selectedRows);
  if (options.reopened) groups.reverse();
  return groups.map(group => ({
    groupId: group.groupId,
    rowIds: group.members.map(member => member.rowId),
    dates: group.members.map(member => member.date),
  })).sort((left, right) => left.groupId.localeCompare(right.groupId));
}

function observeSaved(remote: Remote, target: Target, time: typeof observedAt, options: DriverOptions) {
  const phase = target.phase;
  const selection = planSctSelection(remote.payroll.request, remote.employee, remote.payroll);
  const draft = { phase: "draft" as const, ...remote.draft, selection, observedAt: time };
  if (phase === "draft") return SctProof.parse(options.mismatch ? { ...draft, draftId: "SCT900002" } : draft);

  const priorDraft = phase === "run" ? target.draft : phase === "validate" ? target.run.draft : target.validation.run.draft;
  if (priorDraft.draftId !== draft.draftId || priorDraft.status !== draft.status || priorDraft.displayedName !== draft.displayedName
    || !matchesSctProofTarget({ phase: "draft", selection: priorDraft.selection }, SctProof.parse(draft))) {
    throw new Error("Synthetic draft differs from the earlier confirmation");
  }
  const groups = readGroups(remote, options, priorDraft.selection.selectedRows);
  if (phase === "run") return SctProof.parse({ phase, draft: priorDraft, groups, observedAt: time });

  const priorRun = phase === "validate" ? target.run : target.validation.run;
  if (!isDeepStrictEqual(priorRun.groups, groups)) throw new Error("Synthetic redistribution differs from the earlier confirmation");
  const validation = { phase: "validate" as const, run: priorRun, ...remote.validation, observedAt: time };
  if (phase === "validate") return SctProof.parse(validation);

  const { observedAt: _priorTime, ...priorValidationEffect } = target.validation;
  const { observedAt: _freshTime, ...currentValidationEffect } = SctProof.parse(validation);
  if (!isDeepStrictEqual(priorValidationEffect, currentValidationEffect)) {
    throw new Error("Synthetic validation differs from the earlier confirmation");
  }
  return SctProof.parse({ phase, validation: target.validation, ...remote.submission, observedAt: time });
}

function createDriver({ options, remote, events }: { options: DriverOptions; remote: Remote; events: string[] }): UcpathStoreDriver {
  let firstRead = true;
  let staged: Fingerprint | undefined;
  const driver: UcpathStoreDriver = {
    ...createDeterministicUcpathPersonOrgDriver(undefined, { state: "read", summary }),
    async readSalaryCostTransferPayroll() {
      events.push("payroll");
      const snapshot = structuredClone(remote.payroll);
      snapshot.observedAt = firstRead ? observedAt : nextPayrollAt;
      if (!firstRead && options.rowDrift) snapshot.rows[1].payEndDate = "10/24/2026";
      if (options.wrongRecord) snapshot.emplRecord = "9";
      firstRead = false;
      return snapshot;
    },
    async readSalaryCostTransferSubject() { return options.wrongPerson ? "Sample, Different" : remote.employee.displayedName; },
    async read(id) {
      if (id !== SCT_DISPLAYED_NAME) throw new Error("Unexpected transfer observation");
      return driver.readSalaryCostTransferSubject();
    },
    async stageSalaryCostTransfer(target) {
      staged = sctTargetDigest(target);
      events.push("stage-" + target.phase);
      options.onStage?.(target.phase);
      return { stagedPageState: SCT_STAGED_STATE, phase: target.phase, targetDigest: staged };
    },
    async probeSalaryCostTransfer(target) {
      events.push("probe-" + target.phase);
      const time = options.reopened ? sctReopenedReadAt : verificationAt;
      if (options.unknown) return { state: "unknown", reason: "No verified draft search", observedAt: time };
      if (remote.saved.has(target.phase) && !options.emptyRecheck) {
        return SctVerdict.parse({ state: "present", proof: observeSaved(remote, target, time, options) });
      }
      return absent(target, time);
    },
    async commitSalaryCostTransfer(target, capability) {
      assertMintedMutationCapability(capability);
      if (staged !== sctTargetDigest(target)) throw new Error("Wrong staged target");
      staged = undefined;
      events.push("commit-" + target.phase);
      if (options.serviceError === target.phase) throw new Error("Combination Code Validation Failed with reason: Communication Error - Web service Error (31001,94)");
      remote.saved.add(target.phase);
      if (options.lost === target.phase) throw new Error("Connection lost after action");
      return observeSaved(remote, target, observedAt, {});
    },
  };
  return driver;
}

function absent(target: Target, observedAt: typeof payrollExample.observedAt) {
  const key = sctIdempotencyKey(target);
  return SctVerdict.parse({ state: "absent", evidence: { idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", key),
    source: SCT_DISPLAYED_NAME, sourceState: SCT_STAGED_STATE, observedAt, queryDigest: sctTargetDigest(target),
    evidenceRef: "observation:00000000-0000-4000-8000-000000000000" } });
}

export function sctDriver(options: DriverOptions = {}, remote = sctRemote()) {
  const events: string[] = [];
  return { driver: createDriver({ options, remote, events }), events };
}
