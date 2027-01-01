import { QueueRecordMemberSchema, QueueReadingMemberSchema, QueuePageFailureMemberSchema } from "./queue-members.js";
import { z } from "zod";
import { WorkerSlotRecordSchema } from "../run/worker-slot.js";
import { CommandIdSchema, FingerprintSchema, LocalDateSchema, ProjectionCursorSchema, WorkflowIdSchema } from "../../rules/identity/ids.js";
import { ProjectionGenerationSchema } from "./primitives.js";
import { QueueStatusSchema, type WorkerMemberBasisSchema } from "./queue-fields.js";
import { QueueBaseFields, QueueSurfaceWireSchema } from "./queue-surface.js";
import { UnavailableWorkerCardWireSchema, WorkerCardWireSchema, WorkerPoolWireSchema, requireUnique } from "./worker-card.js";

export const DAMAGED_ENDING = "Mark as failed record is damaged";
export const DayCountWireSchema = z.strictObject({ day: LocalDateSchema, count: z.number().int().nonnegative() });
export const StatusCountWireSchema = z.strictObject({ status: QueueStatusSchema, count: z.number().int().nonnegative() });
export const WorkflowCountWireSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  count: z.number().int().nonnegative(),
  statusCounts: z.array(StatusCountWireSchema),
}).superRefine((entry, context) => {
  const statuses = entry.statusCounts.map(({ status }) => status);
  if (new Set(statuses).size !== statuses.length) {
    context.addIssue({ code: "custom", path: ["statusCounts"], message: "workflow statusCounts identities must be unique" });
  }
  const summed = entry.statusCounts.reduce((sum, { count }) => sum + count, 0);
  if (summed !== entry.count) {
    context.addIssue({
      code: "custom",
      path: ["statusCounts"],
      message: `workflow statusCounts must sum to count (${summed} !== ${entry.count})`,
    });
  }
});
export const DashboardDayWireSchema = z.strictObject({
  day: LocalDateSchema,
  descriptorHash: FingerprintSchema,
  projectionGeneration: ProjectionGenerationSchema,
  snapshotCursor: ProjectionCursorSchema,
  monthCounts: z.array(DayCountWireSchema),
  workflowCounts: z.array(WorkflowCountWireSchema),
  statusCounts: z.array(StatusCountWireSchema),
  queueSurfaces: z.array(QueueSurfaceWireSchema),
  failedStarts: z.array(z.strictObject({
    commandId: CommandIdSchema, workflowId: WorkflowIdSchema, status: z.literal("failed"), people: z.array(z.string().min(1)),
  })).optional(),
  attemptHistory: z.array(z.strictObject({ runId: QueueBaseFields.runId, startedAt: QueueBaseFields.startedAt, endedAt: QueueBaseFields.endedAt })).optional(),
  workerCards: z.array(WorkerCardWireSchema),
  unavailableWorkerCards: z.array(UnavailableWorkerCardWireSchema).optional(),
  workerAuthority: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), members: z.array(WorkerSlotRecordSchema) }),
    z.strictObject({ state: z.literal("unavailable"), members: z.array(WorkerSlotRecordSchema), reason: z.string().min(1) }),
  ]),
  workerPools: z.array(WorkerPoolWireSchema),
}).superRefine((day, context) => {
  requireUnique(day.monthCounts.map(({ day: value }) => value), "monthCounts", context);
  requireUnique(day.workflowCounts.map(({ workflowId }) => workflowId), "workflowCounts", context);
  requireUnique(day.statusCounts.map(({ status }) => status), "statusCounts", context);
  requireUnique((day.failedStarts ?? []).map(row => row.commandId), "failedStarts", context);
  requireUnique(day.queueSurfaces.map(({ runId }) => runId), "queueSurfaces", context);
  requireUnique((day.attemptHistory ?? []).map(entry => entry.runId), "attemptHistory", context);
  if (day.attemptHistory !== undefined) {
    const rows = new Map(day.queueSurfaces.map(row => [row.runId, row]));
    if (day.attemptHistory.length !== day.queueSurfaces.length) {
      context.addIssue({ code: "custom", path: ["attemptHistory"], message: "attempt metadata must include every served run" });
    }
    for (const [index, entry] of day.attemptHistory.entries()) {
      const row = rows.get(entry.runId);
      if (row === undefined || row.startedAt !== entry.startedAt || JSON.stringify(row.endedAt) !== JSON.stringify(entry.endedAt)) {
        context.addIssue({ code: "custom", path: ["attemptHistory", index], message: "attempt metadata must match its exact served run" });
      }
    }
  }
}).superRefine((day, context) => {
  const cards = [...day.workerCards, ...day.unavailableWorkerCards ?? []];
  requireUnique(cards.map(({ workerId }) => workerId), "workerCards", context);
  requireUnique(day.workerAuthority.members.map(({ workerId }) => workerId), "workerAuthority", context);
  const memberCards = cards.filter(card => !("sample" in card) || card.sample !== true);
  if (day.workerAuthority.state === "present" && (day.workerAuthority.members.length !== memberCards.length
    || day.workerAuthority.members.some(member => member.retiredAt !== null || !memberCards.some(card =>
      card.workerId === member.workerId
      && card.member.ordinal === member.ordinal && card.member.poolIndex === member.poolIndex && card.member.workflowId === member.workflow)))) {
    context.addIssue({ code: "custom", path: ["workerAuthority"], message: "available worker authority requires every exact standing member card" });
  }
  requireUnique(day.workerPools.map(({ workflowId }) => workflowId), "workerPools", context);
});

export type QueueSurfaceWire = z.infer<typeof QueueSurfaceWireSchema>;
export type DashboardDayWire = z.infer<typeof DashboardDayWireSchema>;

export {
  QueueParentWireSchema, QueueMemberTargetSchema, FilingAttemptLinkSchema, QueueRecordMemberSchema,
  QueueRecordMembersSchema,
  type QueueRecordMembers, type QueueRecordMember, type QueueMemberTarget,
} from "./queue-members.js";

export {
  WorkerMemberBasisSchema, WorkerControlWireSchema,
  ResolvedInstanceSchema, QueueStatusSchema, RunWarningsWireSchema, QueueBusinessOutcomeSchema,
  type QueueBusinessOutcome, StepInterruptWireSchema, type StepInterruptWire,
  QUEUE_NOT_STARTING_NO_WORKER, QueueNotStartingWireSchema, UNAVAILABLE_WORKFLOW_LABEL,
  UNAVAILABLE_WORKFLOW_ID, TERMINAL_QUEUE_STATUSES, isTerminalQueueStatus,
} from "./queue-fields.js";

export { QueueSurfaceWireSchema } from "./queue-surface.js";

export {
  WorkerLastRunWireSchema,
  WorkerCardUnavailableReasonSchema, UnavailableWorkerCardWireSchema, WorkerCardWireSchema,
  WorkerPoolWireSchema,
} from "./worker-card.js";

export type WorkerMemberBasis = z.infer<typeof WorkerMemberBasisSchema>;
export type WorkerPoolWire = z.infer<typeof WorkerPoolWireSchema>;

export const QueueMemberSelectionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: QueueRecordMemberSchema.shape.kind, record: QueueRecordMemberSchema.shape.record }),
  z.strictObject({ kind: QueueReadingMemberSchema.shape.kind, ownerRunId: QueueReadingMemberSchema.shape.ownerRunId }),
  z.strictObject({ kind: QueuePageFailureMemberSchema.shape.kind, ownerRunId: QueuePageFailureMemberSchema.shape.ownerRunId,
    sourcePage: QueuePageFailureMemberSchema.shape.sourcePage }),
]);
export type QueueMemberSelection = z.infer<typeof QueueMemberSelectionSchema>;
