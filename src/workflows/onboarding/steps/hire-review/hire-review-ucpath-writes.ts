import { ReadWorkbookResult } from "../../../../models/processing/workbooks/read-result.js";
import { UcpathStageHire } from "../../../../models/systems/ucpath/stage-hire.js";
import { UcpathCreateHire } from "../../../../models/systems/ucpath/create-hire.js";
import { UcpathReadHireReceipt } from "../../../../models/systems/ucpath/read-hire-receipt.js";
import { defineStepEntries } from "../../../../workflow-kit/workflow-definition.js";
import { onboardingMasterResults } from "../../../../rules/onboarding/master-results.js";
import { MASTER_RESULTS_STEP } from "./hire-review-display.js";
import { UCPATH_HIRE_STEP } from "./hire-review-ucpath-display.js";
import { previewProfile, type buildI9Writes, type HireWriteSources } from "./hire-review-i9-writes.js";

const hireEntries = defineStepEntries(UCPATH_HIRE_STEP), masterEntries = defineStepEntries(MASTER_RESULTS_STEP);

export function buildUcpathWrites({ author, reviewed }: HireWriteSources, { plan, notRequired, profile, remote }: ReturnType<typeof buildI9Writes>) {
  const { approval } = reviewed;
  const hire = author.transaction(hireEntries.transaction("hire-create", { label: "Submit the reviewed hire", prepare: UcpathStageHire, commit: UcpathCreateHire,
    dryRun: "stop-after-prepare", onAbsence: "stay-parked", probePolicy: "always", probeToFenceMaxMs: 120_000 }), [plan, approval, profile, remote], {
    prepareBind: ({ outputs }) => ({ ...outputs["write-plan"].hire, comments: outputs["write-plan"].comments,
      profileId: outputs["i9-remote-create"].output.receipt.profileId }),
    commitBind: ({ outputs }) => ({ ...outputs["write-plan"].hire, comments: outputs["write-plan"].comments,
      profileId: outputs["i9-remote-create"].output.receipt.profileId }),
    previewBind: ({ outputs, dryRun }) => {
      const source = previewProfile(dryRun), target = { ...outputs["write-plan"].hire, comments: outputs["write-plan"].comments, profileId: source.profileId };
      return { prepare: target, commit: target, samples: source.samples.map(sample => ({ ...sample, field: "Tracker Profile ID" })) };
    },
  });
  const receipt = author.task(hireEntries.task("hire-receipt", UcpathReadHireReceipt, { replay: "always-rerun" }), [plan, hire], ({ outputs }) => ({
    query: outputs["write-plan"].hire, transactionId: outputs["hire-create"].output.receipt.transactionId,
  }));
  const master = author.task(masterEntries.task("master-results", ReadWorkbookResult, { replay: "always-rerun" }), [plan, receipt, remote, hire], ({ outputs }) =>
    onboardingMasterResults(outputs["write-plan"], outputs["hire-receipt"], outputs["i9-remote-create"].output.receipt, outputs["hire-create"].output.receipt));
  const concurrentHire = author.transaction(hireEntries.transaction("concurrent-hire-create", { label: "Submit the reviewed concurrent hire", prepare: UcpathStageHire, commit: UcpathCreateHire,
    dryRun: "stop-after-prepare", probePolicy: "always", onAbsence: "stay-parked", probeToFenceMaxMs: 120_000 }), [plan, approval, notRequired], {
    prepareBind: ({ outputs }) => ({ ...outputs["write-plan"].hire, comments: outputs["write-plan"].comments, profileId: null }),
    commitBind: ({ outputs }) => ({ ...outputs["write-plan"].hire, comments: outputs["write-plan"].comments, profileId: null }),
    previewBind: ({ outputs }) => {
      const target = { ...outputs["write-plan"].hire, comments: outputs["write-plan"].comments, profileId: null };
      return { prepare: { ...target, previewOnly: true }, commit: target, samples: [] };
    },
  });
  const concurrentReceipt = author.task(hireEntries.task("concurrent-hire-receipt", UcpathReadHireReceipt, { replay: "always-rerun" }), [plan, concurrentHire], ({ outputs }) => ({
    query: outputs["write-plan"].hire, transactionId: outputs["concurrent-hire-create"].output.receipt.transactionId,
  }));
  const concurrentMaster = author.task(masterEntries.task("concurrent-master-results", ReadWorkbookResult, { replay: "always-rerun" }), [plan, concurrentReceipt, concurrentHire], ({ outputs }) =>
    onboardingMasterResults(outputs["write-plan"], outputs["concurrent-hire-receipt"], null, outputs["concurrent-hire-create"].output.receipt));
  return { hire, receipt, master, concurrentHire, concurrentReceipt, concurrentMaster };
}
