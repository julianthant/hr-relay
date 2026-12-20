import { z } from "zod";
import { probeVerdictSchema } from "../../rules/write-safety/write-safety-primitives.js";
import { DateOnlySchema, FingerprintSchema, IsoInstantSchema, PageStateIdSchema } from "../../rules/identity/ids.js";
import { SalaryCostTransferRequest } from "../workflows/salary-cost-transfer/input.js";

export const SctUsDate = z.string().regex(/^\d{2}\/\d{2}\/\d{4}$/u).refine(value => {
  const [month, day, year] = value.split("/");
  return DateOnlySchema.safeParse(`${year}-${month}-${day}`).success;
});
export const SCT_STAGED_STATE = PageStateIdSchema.parse("ucpath.salary-cost-transfer.staged");
export const SCT_DISPLAYED_NAME = z.literal("ucpath.salary-cost-transfer.displayed-name").brand<"ObservationId">().parse("ucpath.salary-cost-transfer.displayed-name");
const SctPhase = z.enum(["draft", "run", "validate", "submit"]);
const SctId = z.string().regex(/^SCT\d+$/u);
export const SctPayrollRow = z.strictObject({ rowId: z.string().regex(/^\d+$/u), positionNumber: z.string().regex(/^\d{8}$/u),
  payEndDate: SctUsDate, disabled: z.boolean(), selected: z.boolean() });
export const SctPayrollSnapshot = z.strictObject({ request: SalaryCostTransferRequest, fromDate: SctUsDate, thruDate: SctUsDate,
  emplRecord: z.string().regex(/^\d+$/u), mode: z.literal("earns-end-date"), pagination: z.literal("complete"),
  rows: z.array(SctPayrollRow).min(1), observedAt: IsoInstantSchema,
}).refine(value => new Set(value.rows.map(row => row.rowId)).size === value.rows.length);
export const SctSelection = z.strictObject({ request: SalaryCostTransferRequest, expectedName: z.string().min(1).refine(value => value === value.trim()),
  payroll: SctPayrollSnapshot, selectedRows: z.array(SctPayrollRow).min(1), selectionDigest: FingerprintSchema });
export const SctGroup = z.strictObject({ groupId: z.string().min(1), dates: z.array(SctUsDate).min(1) });
export const SctDraftProof = z.strictObject({ phase: z.literal("draft"), selection: SctSelection, draftId: SctId,
  status: z.literal("Initiated"), displayedName: z.string().min(1), observedAt: IsoInstantSchema });
export const SctRunProof = z.strictObject({ phase: z.literal("run"), draft: SctDraftProof, groups: z.array(SctGroup).min(1), observedAt: IsoInstantSchema });
export const SctValidationProof = z.strictObject({ phase: z.literal("validate"), run: SctRunProof,
  comments: z.string().min(1).max(254), reasonCode: z.literal("Other (Specify in Comments)"),
  choices: z.array(z.strictObject({ groupId: z.string().min(1), label: z.literal("Apply Work-study") })).min(1),
  messages: z.literal(""), submitEnabled: z.literal(true), observedAt: IsoInstantSchema });
export const SctSubmissionProof = z.strictObject({ phase: z.literal("submit"), validation: SctValidationProof,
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
