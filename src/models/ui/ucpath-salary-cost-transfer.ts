import { z } from "zod";
import { probeVerdictSchema } from "../../rules/write-safety/write-safety-primitives.js";
import { structuredProofField } from "../validation/proof-shape.js";
import { SctUsDate, sctSelectionDigest, matchesSctGroups, sctCommentText, payrollDatesMatch, sctGroupDates } from "../../rules/salary-cost-transfer/selection.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { FingerprintSchema, IsoInstantSchema, PageStateIdSchema } from "../../rules/identity/ids.js";
import { SalaryCostTransferRequest } from "../workflows/salary-cost-transfer/input.js";

export const SCT_STAGED_STATE = PageStateIdSchema.parse("ucpath.salary-cost-transfer.staged");
export const SCT_DISPLAYED_NAME = z.literal("ucpath.salary-cost-transfer.displayed-name").brand<"ObservationId">().parse("ucpath.salary-cost-transfer.displayed-name");
const SctPhase = z.enum(["draft", "run", "validate", "submit"]);
const SctId = z.string().regex(/^SCT\d+$/u);
export const SctPayrollRow = z.strictObject({ rowId: z.string().regex(/^member-[A-Za-z0-9_-]+$/u), positionNumber: z.string().regex(/^\d{8}$/u),
  payEndDate: SctUsDate, disabled: z.boolean(), selected: z.boolean() });
export const SctPayrollSnapshot = z.strictObject({ request: SalaryCostTransferRequest, fromDate: SctUsDate, thruDate: SctUsDate,
  emplRecord: z.string().regex(/^\d+$/u), mode: z.literal("earns-end-date"), pagination: z.literal("complete"),
  rows: z.array(SctPayrollRow).min(1), observedAt: IsoInstantSchema,
}).refine(value => new Set(value.rows.map(row => row.rowId)).size === value.rows.length);
export const SctSelection = z.strictObject({ request: SalaryCostTransferRequest, expectedName: z.string().min(1).refine(value => value === value.trim()),
  payroll: SctPayrollSnapshot, selectedRows: z.array(SctPayrollRow).min(1), selectionDigest: FingerprintSchema }).refine(({ payroll, request, selectionDigest, selectedRows }) => {
  const eligible = payroll.rows.filter(row => row.positionNumber === request.positionNumber && !row.disabled);
  return canonicalJsonStringify(request) === canonicalJsonStringify(payroll.request)
    && payrollDatesMatch(payroll)
    && selectionDigest === sctSelectionDigest(payroll)
    && canonicalJsonStringify(eligible) === canonicalJsonStringify(selectedRows)
    && payroll.rows.every(row => row.selected === (row.positionNumber === request.positionNumber && !row.disabled));
});
export const SctGroup = z.strictObject({
  groupId: z.string().min(1),
  members: z.array(z.strictObject({ rowId: SctPayrollRow.shape.rowId, payEndDate: SctUsDate })).min(1),
});
export const SctDraftProof = z.strictObject({ phase: z.literal("draft"), selection: structuredProofField(SctSelection), draftId: SctId,
  status: z.literal("Initiated"), displayedName: z.string().min(1), observedAt: IsoInstantSchema }).refine(value => value.displayedName === value.selection.expectedName);
export const SctRunProof = z.strictObject({ phase: z.literal("run"), draft: structuredProofField(SctDraftProof),
  groups: structuredProofField(z.array(SctGroup).min(1)), observedAt: IsoInstantSchema,
}).refine(value => matchesSctGroups(value.groups, value.draft.selection.selectedRows));
export const SctValidationProof = z.strictObject({ phase: z.literal("validate"), run: structuredProofField(SctRunProof),
  comments: z.string().min(1).max(254), reasonCode: z.literal("Other (Specify in Comments)"),
  choices: structuredProofField(z.array(z.strictObject({ groupId: z.string().min(1), label: z.literal("Apply Work-study") })).min(1)),
  messages: z.literal(""), submitEnabled: z.literal(true), observedAt: IsoInstantSchema,
}).refine(({ run, choices, comments }) => choices.length === run.groups.length
  && choices.every((choice, index) => choice.groupId === run.groups[index].groupId)
  && comments === sctCommentText(sctGroupDates(run.groups)).comment);
export const SctSubmissionProof = z.strictObject({ phase: z.literal("submit"), validation: structuredProofField(SctValidationProof),
  transactionId: SctId, status: z.literal("Submitted"), approval: z.literal("Pending"), observedAt: IsoInstantSchema,
}).refine(value => value.transactionId === value.validation.run.draft.draftId);
const SctDraftTarget = z.strictObject({ phase: z.literal("draft"), selection: SctSelection });
const SctRunTarget = z.strictObject({ phase: z.literal("run"), draft: SctDraftProof });
const SctValidationTarget = z.strictObject({ phase: z.literal("validate"), run: SctRunProof, comments: z.string().min(1).max(254), reasonCode: z.literal("Other (Specify in Comments)") });
const SctSubmissionTarget = z.strictObject({ phase: z.literal("submit"), validation: SctValidationProof });
export const SctTarget = z.discriminatedUnion("phase", [SctDraftTarget, SctRunTarget, SctValidationTarget, SctSubmissionTarget]);
export const SctProof = z.discriminatedUnion("phase", [SctDraftProof, SctRunProof, SctValidationProof, SctSubmissionProof]);
export const SctStaged = z.strictObject({ stagedPageState: z.literal(SCT_STAGED_STATE), phase: SctPhase, targetDigest: FingerprintSchema });
export const SctVerdict = probeVerdictSchema(SctProof);
