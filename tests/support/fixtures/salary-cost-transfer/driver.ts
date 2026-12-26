import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { UcpathReadJobSummary } from "../../../../src/models/systems/ucpath/read-job-summary.js";
import { payrollExample } from "../../../../src/models/systems/ucpath/read-sct-payroll.js";
import type { UcpathStoreDriver } from "../../../../src/models/ui/ucpath-driver.js";
import { UcpathJobSummarySchema } from "../../../../src/models/ui/ucpath-job-summary.js";
import { SCT_DISPLAYED_NAME, SCT_STAGED_STATE, SctDraftProof, SctProof, SctRunProof, SctVerdict, type SctTarget } from "../../../../src/models/ui/ucpath-salary-cost-transfer.js";
import { type Fingerprint, IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { matchesSctProofTarget, planSctSelection, sctIdempotencyKey, sctTargetDigest } from "../../../../src/rules/salary-cost-transfer/plan.js";
import { deriveIdempotencyKeyDigest, type WriteAttemptRecord } from "../../../../src/rules/write-safety/write-safety.js";
import { assertMintedMutationCapability } from "../../../../src/workflow-kit/mutation-capability.js";

import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { salaryCostTransferWorkflow } from "../../../../src/workflows/salary-cost-transfer/workflow.js";

export const syntheticTransferDescriptor = compileWorkflow({
  ...salaryCostTransferWorkflow, capabilities: { review: false, editData: false },
}).descriptor;

type Target = z.output<typeof SctTarget>;
type Phase = Target["phase"];
type DraftAttempt = Pick<WriteAttemptRecord, "generation" | "bindingProofDigest">;
type DriverOptions = {
  lost?: Phase; emptyRecheck?: boolean; rowDrift?: boolean;
  damage?: "missing" | "missing-member" | "extra" | "stale" | "duplicate" | "counter";
  wrongPerson?: boolean; wrongRecord?: boolean; mismatch?: boolean;
  serviceError?: "validate" | "submit"; unknown?: boolean; reopened?: boolean;
  draftAttempt?: DraftAttempt;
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
  const draft = { draftId, status: "Initiated", displayedName };
  const savedDraft: { record?: { attempt: DraftAttempt; draft: typeof draft; payroll: typeof payroll; employee: typeof summary } } = {};
  return {
    saved: new Set<Phase>(),
    payroll,
    employee: summary,
    draft,
    savedDraft,
    groups: [
      { groupId: "A", members: [{ rowId: "member-retro", payEndDate }], memberCount: 1 },
      { groupId: "B", members: [{ rowId: "member-earned", payEndDate: "09/26/2026" }], memberCount: 1 },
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

function readSavedDraft(remote: Remote, target: Extract<Target, { phase: "draft" }>, time: typeof observedAt,
  attempt: DraftAttempt | undefined) {
  const { record } = remote.savedDraft;
  if (!remote.saved.has("draft") || record === undefined || !isDeepStrictEqual(record.attempt, attempt)
    || !isDeepStrictEqual(record.draft, remote.draft)) return undefined;

  const selection = planSctSelection(record.payroll.request, record.employee, record.payroll);
  const proof = SctDraftProof.parse({ phase: "draft", ...record.draft, selection, observedAt: time });
  return matchesSctProofTarget(target, proof) ? proof : undefined;
}

function readGroups(remote: Remote, options: DriverOptions) {
  const groups = structuredClone(remote.groups);
  const [first, second] = groups;
  if (options.damage === "missing") groups.pop();
  if (options.damage === "missing-member") first.members.pop();
  if (options.damage === "extra") {
    first.members.push({ rowId: "member-other", payEndDate: "10/10/2026" });
    first.memberCount += 1;
  }
  if (options.damage === "duplicate") first.members[0] = second.members[0];
  if (options.damage === "stale") [first.members, second.members] = [second.members, first.members];
  if (options.damage === "counter") first.memberCount = 0;
  if (groups.length !== remote.groupCount || groups.some(group => group.memberCount === 0 || group.members.length !== group.memberCount)) {
    throw new Error("Incomplete synthetic redistribution grid");
  }
  if (options.reopened) groups.reverse();
  return groups.map(({ groupId, members }) => ({ groupId, members }))
    .sort((left, right) => left.groupId.localeCompare(right.groupId));
}

type LaterTarget = Exclude<Target, { phase: "draft" }>;

function priorDraftOf(target: LaterTarget) {
  return target.phase === "run" ? target.draft : target.phase === "validate" ? target.run.draft : target.validation.run.draft;
}

function matchesSavedDraft(state: DriverState, target: LaterTarget, time: typeof observedAt) {
  const priorDraft = priorDraftOf(target);
  const draft = readSavedDraft(state.remote, { phase: "draft", selection: priorDraft.selection }, time, state.draftAttempt);
  return draft !== undefined && draft.draftId === priorDraft.draftId && draft.status === priorDraft.status
    && draft.displayedName === priorDraft.displayedName;
}

function observeSaved(remote: Remote, target: LaterTarget, time: typeof observedAt, options: DriverOptions) {
  const phase = target.phase;
  const currentRun = SctRunProof.parse({ phase: "run", draft: priorDraftOf(target), groups: readGroups(remote, options), observedAt: time });
  if (phase === "run") return currentRun;

  const priorRun = phase === "validate" ? target.run : target.validation.run;
  if (!isDeepStrictEqual(priorRun.groups, currentRun.groups)) throw new Error("Synthetic redistribution differs from the earlier confirmation");
  const validation = { phase: "validate" as const, run: priorRun, ...remote.validation, observedAt: time };
  if (phase === "validate") return SctProof.parse(validation);

  const { observedAt: _priorTime, ...priorValidationEffect } = target.validation;
  const { observedAt: _freshTime, ...currentValidationEffect } = SctProof.parse(validation);
  if (!isDeepStrictEqual(priorValidationEffect, currentValidationEffect)) {
    throw new Error("Synthetic validation differs from the earlier confirmation");
  }
  return SctProof.parse({ phase, validation: target.validation, ...remote.submission, observedAt: time });
}

type DriverState = {
  options: DriverOptions;
  remote: Remote;
  events: string[];
  staged?: Fingerprint;
  draftAttempt?: DraftAttempt;
};

function probeTransfer(state: DriverState, target: Target) {
  const { options, remote, events, draftAttempt } = state;
  events.push("probe-" + target.phase);
  const time = options.reopened ? sctReopenedReadAt : verificationAt;
  if (options.unknown) return { state: "unknown" as const, reason: "No verified draft search", observedAt: time };
  if (target.phase !== "draft" && !matchesSavedDraft(state, target, time)) return unmatchedDraft(time);
  if (!remote.saved.has(target.phase) || options.emptyRecheck) return absent(target, time);

  const proof = target.phase === "draft" ? readSavedDraft(remote, target, time, draftAttempt)
    : observeSaved(remote, target, time, options);
  if (proof === undefined) return unmatchedDraft(time);
  return SctVerdict.parse({ state: "present", proof: proof.phase === "draft" && options.mismatch ? { ...proof, draftId: "SCT900002" } : proof });
}

function unmatchedDraft(observedAt: typeof verificationAt) {
  return { state: "unknown" as const, reason: "Saved draft evidence does not match the Save attempt", observedAt };
}

function commitTransfer(state: DriverState, target: Target, capability: Parameters<UcpathStoreDriver["commitSalaryCostTransfer"]>[1]) {
  const { options, remote, events } = state;
  assertMintedMutationCapability(capability);
  if (state.staged !== sctTargetDigest(target)) throw new Error("Wrong staged target");
  delete state.staged;
  events.push("commit-" + target.phase);
  if (options.serviceError === target.phase) throw new Error("Combination Code Validation Failed with reason: Communication Error - Web service Error (31001,94)");
  if (target.phase === "draft") {
    const attempt = { generation: capability.intentGeneration, bindingProofDigest: capability.bindingDigest };
    state.draftAttempt = attempt;
    remote.savedDraft.record = structuredClone({ attempt, draft: remote.draft, payroll: remote.payroll, employee: remote.employee });
  }
  remote.saved.add(target.phase);
  if (options.lost === target.phase) throw new Error("Connection lost after action");
  if (target.phase !== "draft") {
    if (!matchesSavedDraft(state, target, observedAt)) throw new Error("Synthetic draft differs from the earlier confirmation");
    return observeSaved(remote, target, observedAt, {});
  }

  const proof = readSavedDraft(remote, target, observedAt, state.draftAttempt);
  if (proof === undefined) throw new Error("Newly saved draft does not match the Save attempt");
  return proof;
}

function createDriver({ options, remote, events }: DriverState): UcpathStoreDriver {
  let firstRead = true;
  const state: DriverState = { options, remote, events, draftAttempt: options.draftAttempt };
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
      const targetDigest = sctTargetDigest(target);
      state.staged = targetDigest;
      events.push("stage-" + target.phase);
      options.onStage?.(target.phase);
      return { stagedPageState: SCT_STAGED_STATE, phase: target.phase, targetDigest };
    },
    async probeSalaryCostTransfer(target) { return probeTransfer(state, target); },
    async commitSalaryCostTransfer(target, capability) { return commitTransfer(state, target, capability); },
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
