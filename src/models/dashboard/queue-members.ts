import { QueueParentSchema } from "./queue-parent.js";
import { DelegatedRecordRefSchema } from "../workflow/delegated-record.js";
import { z } from "zod";
import { PositiveIntSchema, RunIdSchema, WorkflowIdSchema } from "../../rules/identity/ids.js";
import { RowRevisionSchema } from "./primitives.js";
import { QueueStatusSchema, LinkedRunWireSchema } from "./queue-fields.js";

export const QueueParentWireSchema = QueueParentSchema.extend({
  ...LinkedRunWireSchema.shape,
  title: z.string().min(1),
  filing: z.strictObject({ rootWorkflowId: WorkflowIdSchema }).optional(),
});

export const QueueMemberTargetSchema = z.discriminatedUnion("section", [
  LinkedRunWireSchema.extend({ section: z.literal("logs") }),
  LinkedRunWireSchema.extend({ section: z.literal("review"), record: DelegatedRecordRefSchema }),
]);
export const FilingAttemptLinkSchema = LinkedRunWireSchema.extend({
  section: z.literal("logs"), label: z.literal("OnBase Emergency Contact"), attempt: PositiveIntSchema, version: RowRevisionSchema,
});
const MemberFilingSchema = z.strictObject({
  state: z.enum(["queued", "filing", "retry-queued", "retrying", "failed", "review", "verification", "damaged", "cancelled", "filed", "filed-after-stop", "previewed"]),
  saveLabel: z.enum(["Saved", "Already present", "Save previewed"]).optional(),
  current: FilingAttemptLinkSchema,
});
const MemberPresentationFields = {
  title: z.string().min(1), status: QueueStatusSchema,
  statusLabel: z.enum(["Done", "Running", "Reading", "Looking up", "Verified", "Needs lookup", "Needs review", "Ready", "Saved",
    "Saving", "Previewing", "Previewed", "Not approved", "Failed", "Blocked", "Interrupted", "Cancelled", "Save unclear", "Skipped", "Save preview unavailable",
    "Done outside Relay"]),
  childRunIds: z.array(RunIdSchema), target: QueueMemberTargetSchema,
};
export const QueueRecordMemberSchema = z.strictObject({
  kind: z.literal("record"), record: DelegatedRecordRefSchema,
  previewState: z.enum(["previewed", "skipped", "unavailable"]).optional(),
  skipReason: z.enum(["No CRM record", "Oath not signed in CRM"]).optional(),
  ...MemberPresentationFields, filing: MemberFilingSchema.optional(),
}).superRefine((member, context) => {
  if (new Set(member.childRunIds).size !== member.childRunIds.length
    || member.filing !== undefined && !member.childRunIds.includes(member.filing.current.runId)
    || member.target.section === "review" && (member.target.runId !== member.record.runId
      || member.target.record.runId !== member.record.runId || member.target.record.recordId !== member.record.recordId)
    || member.target.section === "logs" && member.target.runId !== member.record.runId && !member.childRunIds.includes(member.target.runId)) {
    context.addIssue({ code: "custom", message: "record member target must retain its owner, record and child membership" });
  }
});
export const QueueReadingMemberSchema = z.strictObject({
  kind: z.literal("reading"), ownerRunId: RunIdSchema, ...MemberPresentationFields,
}).superRefine((member, context) => {
  if (new Set(member.childRunIds).size !== member.childRunIds.length
    || member.target.section !== "logs" || member.target.runId !== member.ownerRunId) {
    context.addIssue({ code: "custom", message: "reading member must target its exact source run" });
  }
});
export const QueuePageFailureMemberSchema = z.strictObject({
  kind: z.literal("page-failure"), ownerRunId: RunIdSchema, sourcePage: z.number().int().positive(),
  ...MemberPresentationFields, status: z.literal("failed"),
}).superRefine((member, context) => {
  if (new Set(member.childRunIds).size !== member.childRunIds.length
    || member.target.section !== "logs" || !member.childRunIds.includes(member.target.runId)) {
    context.addIssue({ code: "custom", message: "failed page must target its exact child history" });
  }
});
export const QueueRecordMembersSchema = z.strictObject({
  members: z.array(z.discriminatedUnion("kind", [QueueRecordMemberSchema, QueueReadingMemberSchema, QueuePageFailureMemberSchema])),
  runIds: z.array(RunIdSchema),
}).superRefine((presentation, context) => {
  const ids = new Set(presentation.runIds);
  const keys = presentation.members.map(member => member.kind === "record" ? `${member.record.runId}/${member.record.recordId}`
    : member.kind === "reading" ? `reading/${member.ownerRunId}` : `page/${member.ownerRunId}/${member.sourcePage}`);
  if (ids.size !== presentation.runIds.length || new Set(keys).size !== keys.length
    || presentation.members.some(member => member.childRunIds.some(runId => !ids.has(runId)))) {
    context.addIssue({ code: "custom", message: "record presentation must retain distinct rows and complete child membership" });
  }
});
export type QueueRecordMembers = z.infer<typeof QueueRecordMembersSchema>;
export type QueueRecordMember = QueueRecordMembers["members"][number];
export type QueueMemberTarget = z.infer<typeof QueueMemberTargetSchema>;
