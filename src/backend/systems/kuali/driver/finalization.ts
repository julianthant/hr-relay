import { taskFailer } from "../../../../workflow-kit/task.js";
import { KualiStageSeparationFinalization } from "../../../../models/systems/kuali/stage-separation-finalization.js";
import { KUALI_RRSS_EID_FIELD, KUALI_RRSS_SAVE_BUTTON } from "../../../../models/ui/kuali-rrss-document.js";
import {
  KUALI_RRSS_FINALIZATION_STAGED,
  KualiCommentsChangedError,
  KualiDepartmentOptionNotOfferedError,
  KualiFinalizationReadBackSchema,
  KualiFinalizationStageNotPersistedError,
  KualiFinalizationStagingSchema,
  KualiFinalizationTargetSchema,
  KualiSavedFinalizationProofSchema,
  compareKualiFinalizationFields,
  kualiFinalizationFields,
} from "../../../../models/ui/kuali-separation-finalization.js";
import type {
  KualiFinalizationFields,
  KualiFinalizationReadBack,
  KualiFinalizationStaging,
  KualiFinalizationTarget,
} from "../../../../models/ui/kuali-separation-finalization.js";
import { kualiFinalizationConflictReason } from "../finalization-verdict.js";
import { actionDialog, bindChecklist, readChecklistRefusal } from "./separation-checklist.js";
import type { KualiVisit } from "./document-page.js";
import { NAVIGATION_TIMEOUT_MS, assertExactKualiDocumentUrl, exactlyOne, openDocument, readDisplayedEid } from "./document-page.js";
import { lookupActionList } from "./action-list.js";
import { readFinalizationFields } from "./document-controls.js";
import { stageFields } from "./stage-fields.js";

const failFinalizationStage = taskFailer(KualiStageSeparationFinalization);

async function bindAction(visit: KualiVisit, view: Awaited<ReturnType<typeof openDocument>>) {
  const { page, assertCurrent } = visit;
  const refusal = await readChecklistRefusal(visit, view.documentNumber);
  if (refusal !== undefined) throw new Error(refusal);
  const dialog = await actionDialog(page).elementHandle();
  const eid = await (await exactlyOne(assertCurrent, page, KUALI_RRSS_EID_FIELD)).elementHandle();
  const save = await (await exactlyOne(assertCurrent, page, KUALI_RRSS_SAVE_BUTTON)).elementHandle();
  const owner = await bindChecklist(page, view, dialog, { eid, save });
  const verifyAction = async () => {
    assertCurrent();
    assertExactKualiDocumentUrl(page.url(), view.actionId);
    const reason = await readChecklistRefusal(visit, view.documentNumber);
    if (reason !== undefined) throw new Error(reason);
    if (!await actionDialog(page).evaluate((current, initial) => current === initial, dialog)
      || await readDisplayedEid(assertCurrent, page) !== view.observedEid) {
      throw new Error("Review the employee in the Kuali Action dialog.");
    }
    const currentSave = await exactlyOne(assertCurrent, page, KUALI_RRSS_SAVE_BUTTON);
    if (!await currentSave.evaluate((control, binding) => binding.accepts(control), owner)) throw new Error("Review the active Kuali checklist.");
    assertCurrent();
  };
  return { verifyAction, owner };
}

async function prepareFinalization(visit: KualiVisit, target: KualiFinalizationTarget, fields: KualiFinalizationFields) {
  const { assertCurrent } = visit;
  visit.staged = undefined;
  assertCurrent();
  const { documentIdsByAction } = await lookupActionList(visit, target.documentNumber);
  assertCurrent();
  const documentId = documentIdsByAction.get(target.actionId);
  if (documentIdsByAction.size !== 1 || documentId === undefined) {
    throw new Error(`Kuali finalization staging could not verify the requested action for document ${target.documentNumber}`);
  }
  const view = await openDocument(visit, {
    actionId: target.actionId,
    documentNumber: target.documentNumber,
  });
  assertCurrent();
  if (view.observedEid !== target.emplId) {
    failFinalizationStage("subject-mismatch", `Kuali document ${view.documentNumber} displays a different EID than the run named`, {
      subject: target.emplId,
    });
  }
  const { verifyAction, owner } = await bindAction(visit, view);
  await verifyAction();
  const before = await readFinalizationFields(visit, view.documentNumber);
  if (before.fields.timekeeperComments !== target.variables.observedExistingComments) {
    throw new KualiCommentsChangedError({
      documentNumber: view.documentNumber,
      expected: target.variables.observedExistingComments,
      observed: before.fields.timekeeperComments,
    });
  }
  const conflict = kualiFinalizationConflictReason(target, before.fields);
  if (conflict !== undefined) throw new Error(conflict);
  if (!before.departmentOptions.includes(fields.department)) {
    throw new KualiDepartmentOptionNotOfferedError({
      documentNumber: view.documentNumber,
      requested: fields.department,
      observedOptions: before.departmentOptions,
    });
  }
  return { view, documentId, before, verifyAction, owner };
}

export async function stageSeparationFinalization(visit: KualiVisit,
  input: KualiFinalizationTarget,
): Promise<KualiFinalizationStaging> {
  const target = KualiFinalizationTargetSchema.parse(input);
  const fields = kualiFinalizationFields(target.variables);
  const { assertCurrent, now } = visit;
  const { view, documentId, before, verifyAction, owner } = await prepareFinalization(visit, target, fields);
  await stageFields(visit, view.documentNumber, fields, { verifyAction, owner });
  assertCurrent();
  const after = await readFinalizationFields(visit, view.documentNumber);
  const mismatches = compareKualiFinalizationFields(fields, after.fields);
  if (mismatches.length > 0) {
    throw new KualiFinalizationStageNotPersistedError({
      documentNumber: view.documentNumber,
      mismatches,
    });
  }
  assertCurrent();
  await verifyAction();
  visit.staged = {
    owner,
    verifyAction,
    kind: "finalization",
    actionId: view.actionId,
    documentId,
    documentNumber: view.documentNumber,
    fields,
  };
  assertCurrent();
  return KualiFinalizationStagingSchema.parse({
    stagedPageState: KUALI_RRSS_FINALIZATION_STAGED,
    actionId: view.actionId,
    documentNumber: view.documentNumber,
    observedEid: view.observedEid,
    previousFields: before.fields,
    stagedFields: fields,
    observedDepartmentOptions: after.departmentOptions,
    observedAt: now(),
  });
}

function savedFinalizationProof(view: Awaited<ReturnType<typeof openDocument>>, fields: KualiFinalizationFields) {
  return KualiSavedFinalizationProofSchema.parse({
    kind: "kuali-saved-finalization",
    actionId: view.actionId,
    documentNumber: view.documentNumber,
    observedEid: view.observedEid,
    fields,
    source: "reload-read-back",
  });
}

export async function readSavedSeparationFinalization(visit: KualiVisit,
  input: KualiFinalizationTarget,
): Promise<KualiFinalizationReadBack> {
  const { assertCurrent, page, now } = visit;
  const target = KualiFinalizationTargetSchema.parse(input);
  const expected = kualiFinalizationFields(target.variables);
  try {
    assertCurrent();
    await page.reload({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
    assertCurrent();
    const view = await openDocument(visit, { actionId: target.actionId, documentNumber: target.documentNumber });
    assertCurrent();
    const refusal = await readChecklistRefusal(visit, view.documentNumber);
    if (refusal !== undefined) throw new Error(refusal);
    const observed = await readFinalizationFields(visit, view.documentNumber);
    const changed = await readChecklistRefusal(visit, view.documentNumber);
    if (changed !== undefined) throw new Error(changed);
    const mismatches = compareKualiFinalizationFields(expected, observed.fields);
    if (mismatches.length === 0) {
      assertCurrent();
      return KualiFinalizationReadBackSchema.parse({
        state: "present",
        proof: savedFinalizationProof(view, expected),
        observedAt: now(),
      });
    }
    assertCurrent();
    return KualiFinalizationReadBackSchema.parse({
      state: "absent",
      actionId: view.actionId,
      documentNumber: view.documentNumber,
      observedEid: view.observedEid,
      observedFields: observed.fields,
      mismatches,
      observedAt: now(),
    });
  } catch (error) {
    assertCurrent();
    assertCurrent();
    return KualiFinalizationReadBackSchema.parse({
      state: "unknown",
      reason: `Kuali finalization reload read-back failed: ${error instanceof Error ? error.message : "non-Error thrown"}`,
      observedAt: now(),
    });
  }
}
