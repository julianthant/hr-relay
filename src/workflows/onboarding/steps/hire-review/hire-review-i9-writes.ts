import type { OnboardingInput } from "../../../../models/workflows/onboarding/input.js";
import { OnboardingReadI9ProfilePlan } from "../../../../models/workflows/onboarding/read-i9-profile-plan.js";
import { OnboardingReadWritePlan, ONBOARDING_WRITE_REVIEW_GATE } from "../../../../models/workflows/onboarding/read-write-plan.js";
import { I9CreateProfile } from "../../../../models/systems/i9/create-profile.js";
import { I9StageProfile } from "../../../../models/systems/i9/stage-profile.js";
import { I9CreateRemoteRecord } from "../../../../models/systems/i9/create-remote-record.js";
import { I9StageRemoteRecord } from "../../../../models/systems/i9/stage-remote-record.js";
import { I9ProfileTargetSchema } from "../../../../models/ui/i9-creation.js";
import { DRY_RUN_I9_PROFILE_ID, DryRunSampleSchema, type DryRunScope } from "../../../../models/workflow/dry-run.js";
import type { WorkflowAuthor } from "../../../../workflow-kit/workflow-definition.js";
import { defineStepEntries } from "../../../../workflow-kit/workflow-definition.js";
import type { buildCrmData } from "../crm-data/step.js";
import type { buildUcpathSearch } from "../ucpath-search/step.js";
import type { buildI9Search } from "../i9-search/step.js";
import type { buildHireReview } from "./hire-review-findings.js";
import { I9_CREATION_STEP } from "./hire-review-i9-display.js";

const entries = defineStepEntries(I9_CREATION_STEP);

export type HireWriteSources = Readonly<{
  author: WorkflowAuthor<typeof OnboardingInput>;
  crm: ReturnType<typeof buildCrmData>;
  ucpath: ReturnType<typeof buildUcpathSearch>;
  i9: ReturnType<typeof buildI9Search>;
  reviewed: ReturnType<typeof buildHireReview>;
}>;

export function previewProfile(dryRun: DryRunScope | undefined) {
  const source = dryRun?.transactions.find(step => step.nodeId === "i9-profile-save");
  if (source?.preview.outcome.state === "would-prepare") return { profileId: DRY_RUN_I9_PROFILE_ID,
    samples: [DryRunSampleSchema.parse({ label: "dry-run sample", sourceNodeId: "i9-profile-save", field: "I-9 profile ID", value: DRY_RUN_I9_PROFILE_ID })] };
  const probe = source?.preview.probe;
  if (probe?.state === "present" || probe?.state === "durable-intent") return { profileId: I9CreateProfile.output.parse(probe.output.value).receipt.profileId, samples: [] };
  throw new Error("onboarding-profile-preview-unavailable");
}

export function buildI9Writes({ author, crm, ucpath, i9, reviewed }: HireWriteSources) {
  const { findings, approval } = reviewed;
  const plan = author.task(entries.task("write-plan", OnboardingReadWritePlan, { replay: "always-rerun" }), [crm.plan, ucpath.matches, ucpath.subject, i9.lookup, findings, approval], ({ input, outputs }) => ({
    mode: input.mode, plan: outputs["hire-plan"], match: outputs["ucpath-source"], subject: outputs["hire-subject"], lookup: outputs["i9-lookup"],
    findings: outputs["hire-findings"], ...(outputs[ONBOARDING_WRITE_REVIEW_GATE] === undefined ? {} : { approval: outputs[ONBOARDING_WRITE_REVIEW_GATE] }),
  }));
  const route = author.branch({ step: I9_CREATION_STEP, id: "i9-route", label: "Choose the reviewed I-9 path",
    cases: { create: ["i9-profile-save", "i9-remote-create", "hire-create", "hire-receipt", "master-results"],
      existing: ["i9-profile-plan", "concurrent-hire-create", "concurrent-hire-receipt", "concurrent-master-results"] } }, [plan],
  ({ outputs }) => outputs["write-plan"].hire.mode === "new-hire" ? "create" : "existing");
  const notRequired = author.task(entries.task("i9-profile-plan", OnboardingReadI9ProfilePlan, { replay: "always-rerun" }), [crm.plan, i9.lookup, plan], ({ outputs }) => ({
    plan: outputs["hire-plan"], lookup: outputs["i9-lookup"].state === "checked" ? { state: "not-required" as const, subjectState: "review-required" as const } : outputs["i9-lookup"],
  }));
  const profile = author.transaction(entries.transaction("i9-profile-save", { label: "Save I-9 profile", prepare: I9StageProfile, commit: I9CreateProfile,
    dryRun: "stop-after-prepare", onAbsence: "stay-parked", probePolicy: "always", probeToFenceMaxMs: 120_000 }), [plan, approval], {
    prepareBind: ({ outputs }) => I9ProfileTargetSchema.parse(outputs["write-plan"].i9),
    commitBind: ({ outputs }) => I9ProfileTargetSchema.parse(outputs["write-plan"].i9),
  });
  const remote = author.transaction(entries.transaction("i9-remote-create", { label: "Create remote I-9 record", prepare: I9StageRemoteRecord, commit: I9CreateRemoteRecord,
    dryRun: "stop-after-prepare", onAbsence: "stay-parked", probePolicy: "always", probeToFenceMaxMs: 120_000 }), [plan, profile], {
    prepareBind: ({ outputs }) => ({ ...I9ProfileTargetSchema.parse(outputs["write-plan"].i9), profileId: outputs["i9-profile-save"].output.receipt.profileId, startDate: outputs["write-plan"].hire.employee.effectiveDate }),
    commitBind: ({ outputs }) => ({ ...I9ProfileTargetSchema.parse(outputs["write-plan"].i9), profileId: outputs["i9-profile-save"].output.receipt.profileId, startDate: outputs["write-plan"].hire.employee.effectiveDate }),
    previewBind: ({ outputs, dryRun }) => {
      const source = previewProfile(dryRun);
      if (source.samples.length > 0) return undefined;
      const target = { ...I9ProfileTargetSchema.parse(outputs["write-plan"].i9), profileId: source.profileId, startDate: outputs["write-plan"].hire.employee.effectiveDate };
      return { prepare: target, commit: target, samples: [] };
    },
  });
  return { plan, route, notRequired, profile, remote };
}
