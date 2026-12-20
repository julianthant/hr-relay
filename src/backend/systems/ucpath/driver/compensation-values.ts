import { CompensationTargetSchema, type CompensationTarget } from "../../../../models/ui/ucpath-compensation.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { CompensationControls } from "./compensation-controls.js";
import { assertCompensationIdentity, compensationTransactionId } from "./compensation-controls.js";
import { COMPENSATION_UI as ui } from "./compensation-ui-registry.js";

export async function compensationDate(controls: CompensationControls, expected: string) {
  const frame = ui.frame(controls.page), date = ui.effectiveDate(frame);
  const actual = await date.isVisible() ? await controls.value(date)
    : /^\s*Effective Date:\s*(\d{2}\/\d{2}\/\d{4})\b/mu.exec(await controls.text(ui.body(frame)))?.[1];
  if (actual !== expected) throw new Error("Compensation Job Data effective date did not persist");
  return actual;
}

export async function readCompensationValues(controls: CompensationControls, target: CompensationTarget) {
  const frame = ui.frame(controls.page);
  await assertCompensationIdentity(controls, target);
  if (await compensationTransactionId(controls) !== "NEW") throw new Error("Compensation requires a NEW PayPath transaction");
  const initiatorComments = await controls.value(ui.initiatorComments(frame));
  await controls.tab(frame, ui.jobDataTab(frame), "ucpath.paypath.job-data-tab");
  await assertCompensationIdentity(controls, target);
  const effectiveDate = await compensationDate(controls, target.effectiveDate);
  const action = await controls.value(ui.action(frame)), actionReason = await controls.value(ui.actionReason(frame));
  const newRate = Number(await controls.value(ui.rate(frame))), comments = await controls.value(ui.jobDataComments(frame));
  const actual = CompensationTargetSchema.parse({ ...target, effectiveDate, action, actionReason, newRate, comments });
  if (comments !== initiatorComments || canonicalJsonStringify(actual) !== canonicalJsonStringify(target)) throw new Error("Compensation PayPath values did not persist on both tabs");
  await controls.tab(frame, ui.additionalPayDataTab(frame), "ucpath.paypath.additional-pay-data-tab");
  await assertCompensationIdentity(controls, target);
  return actual;
}

export async function fillCompensationValues(controls: CompensationControls, target: CompensationTarget, capture: () => Promise<void>) {
  const frame = ui.frame(controls.page);
  if (await compensationTransactionId(controls) !== "NEW") throw new Error("Compensation requires a NEW PayPath transaction");
  await controls.tab(frame, ui.jobDataTab(frame), "ucpath.paypath.job-data-tab");
  await assertCompensationIdentity(controls, target);
  await controls.fill(frame, ui.action(frame), target.action, "ucpath.paypath.compensation-action");
  await controls.fill(frame, ui.actionReason(frame), target.actionReason, "ucpath.paypath.compensation-reason");
  await controls.fill(frame, ui.effectiveDate(frame), target.effectiveDate, "ucpath.paypath.compensation-date");
  await compensationDate(controls, target.effectiveDate);
  if (Number(await controls.value(ui.rate(frame))) !== target.oldRate) throw new Error("Compensation current hourly rate differs from the required previous rate");
  await controls.fill(frame, ui.rate(frame), target.newRate.toFixed(2), "ucpath.paypath.compensation-rate");
  await controls.fill(frame, ui.jobDataComments(frame), target.comments, "ucpath.paypath.job-data-comments");
  await capture();
  await controls.tab(frame, ui.additionalPayDataTab(frame), "ucpath.paypath.additional-pay-data-tab");
  await assertCompensationIdentity(controls, target);
  await controls.fill(frame, ui.initiatorComments(frame), target.comments, "ucpath.paypath.initiator-comments");
  await readCompensationValues(controls, target);
  await capture();
}
