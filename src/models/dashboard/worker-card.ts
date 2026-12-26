import { ErrorCatalogCodeSchema } from "../failures/error-catalog.js";
import { PreflightRefusalCodeSchema } from "../preflight/preflight-contract.js";
import { z } from "zod";
import { WorkerPoolMemberSchema } from "../run/worker-slot.js";
import {
  WorkerSetupRefusalCodeSchema, WorkerWaitActivitySchema, WorkerDirectiveSchema,
  WorkerStandingPhaseSchema,
} from "../run/worker-control.js";
import { WorkerBrowserRequirementsWireSchema, WorkerBrowserWireSchema } from "./worker-browser.js";
import {
  ActorIdSchema, BrowserSystemIdSchema, IsoInstantSchema, NodeIdSchema, TaskIdSchema, PositiveIntSchema,
  RunIdSchema, TraceIdSchema, WorkerIdSchema, WorkflowIdSchema,
} from "../../rules/identity/ids.js";
import { RowRevisionSchema } from "./primitives.js";
import { RunOutcomeSchema } from "../run/lifecycle-vocabulary.js";
import { StepInterruptWireSchema, WorkerControlWireSchema } from "./queue-fields.js";

export const WorkerLastRunWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), runId: RunIdSchema, traceId: TraceIdSchema,
    outcome: RunOutcomeSchema.optional(), endedAt: IsoInstantSchema.optional(),
    step: z.strictObject({ nodeId: NodeIdSchema, taskId: TaskIdSchema.optional(), state: z.enum(["open", "failed", "done"]), startedAt: IsoInstantSchema }).optional() }),
  z.strictObject({ state: z.literal("unavailable"), reason: z.enum(["no-run-recorded", "run-unavailable"]) }),
]);

export const WorkerCardUnavailableReasonSchema = z.enum(["worker-member-authority-unavailable", "worker-current-owner-unavailable",
  "worker-browser-closure-or-health-unavailable", "worker-current-run-authority-unavailable", "worker-lifetime-unavailable",
  "worker-current-phase-unavailable", "worker-card-unavailable"]);

export const UnavailableWorkerCardWireSchema = z.strictObject({
  member: WorkerPoolMemberSchema,
  workerId: WorkerIdSchema,
  availability: z.strictObject({ state: z.literal("unavailable"), reason: WorkerCardUnavailableReasonSchema }),
}).refine(card => card.member.workerId === card.workerId, { path: ["member"], message: "worker card must bind its exact member" });

export const WorkerCardWireSchema = z.strictObject({
  member: WorkerPoolMemberSchema,
  workerId: WorkerIdSchema,
  sample: z.literal(true).optional(),
  workflowId: WorkflowIdSchema,
  state: WorkerStandingPhaseSchema,
  controls: WorkerControlWireSchema.optional(),
  directive: z.enum([...WorkerDirectiveSchema.options, "stop"]),
  startedAt: IsoInstantSchema,
  endedAt: IsoInstantSchema.optional(),
  stopReason: z.enum(["operator", "shutdown", "forced", "crashed", "not-started", "setup-refused"]).optional(),
  failureCode: ErrorCatalogCodeSchema.optional(),
  currentRun: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
    z.strictObject({ state: z.literal("present"), runId: RunIdSchema, traceId: TraceIdSchema }),
  ]),
  browserRequirements: WorkerBrowserRequirementsWireSchema.optional(),
  closedBrowserSystems: z.array(BrowserSystemIdSchema).optional(),
  browsers: z.array(WorkerBrowserWireSchema),
  lastBrowsers: z.array(WorkerBrowserWireSchema).optional(),
  waitingActivity: WorkerWaitActivitySchema.optional(),
  refusal: z.strictObject({
    code: PreflightRefusalCodeSchema,
    summary: z.string().min(1).max(4096),
    retryAt: IsoInstantSchema,
  }).optional(),
  interrupt: StepInterruptWireSchema.optional(),
  lastRun: WorkerLastRunWireSchema.optional(),
  timeline: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present") }),
    z.strictObject({ state: z.literal("unavailable"), reason: z.enum(["run-not-in-day", "timeline-incompatible", "no-steps-recorded", "run-unavailable"]) }),
  ]).optional(),
  availability: z.strictObject({ state: z.literal("available") }).optional(),
  revision: RowRevisionSchema,
}).superRefine((card, context) => {
  if (card.lastRun?.state === "present" && (card.lastRun.outcome === undefined) !== (card.lastRun.endedAt === undefined)) {
    context.addIssue({ code: "custom", path: ["lastRun"], message: "a last run carries outcome and endedAt together" });
  }
  if (card.lastBrowsers !== undefined && card.state !== "failed") {
    context.addIssue({ code: "custom", path: ["lastBrowsers"], message: "only a failed worker card carries last browsers" });
  }
  if (card.waitingActivity !== undefined && card.state !== "waiting") {
    context.addIssue({ code: "custom", path: ["waitingActivity"], message: "only a waiting worker card carries waitingActivity" });
  }
  if (card.refusal !== undefined && card.state !== "idle") {
    context.addIssue({ code: "custom", path: ["refusal"], message: "only an idle worker card carries a refusal" });
  }
}).superRefine((card, context) => {
  const terminal = card.state === "failed";
  const exited = terminal && card.stopReason !== "not-started";
  if (exited !== (card.endedAt !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["endedAt"],
      message: `a ${card.stopReason ?? card.state} worker card must ${exited ? "carry" : "carry no"} endedAt`,
    });
  }
  if (terminal !== (card.stopReason !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["stopReason"],
      message: `a ${card.state} worker card must ${terminal ? "carry" : "carry no"} stopReason`,
    });
  }
}).superRefine((card, context) => {
  if (card.stopReason === "setup-refused" && !WorkerSetupRefusalCodeSchema.safeParse(card.failureCode).success) {
    context.addIssue({ code: "custom", path: ["failureCode"], message: "a setup refusal must carry its setup failure code" });
  }
  if (card.endedAt !== undefined && Date.parse(card.endedAt) < Date.parse(card.startedAt)) {
    context.addIssue({ code: "custom", path: ["endedAt"], message: "worker endedAt precedes startedAt" });
  }
  if (card.member.workerId !== card.workerId || card.member.workflowId !== card.workflowId) {
    context.addIssue({ code: "custom", path: ["member"], message: "worker card must bind its exact member" });
  }
  if (card.state === "failed" && card.browsers.length > 0) {
    context.addIssue({
      code: "custom",
      path: ["browsers"],
      message: `a ${card.state} worker card holds no browser sessions`,
    });
  }
  requireUnique(card.browsers.map(({ sessionId }) => String(sessionId)), "browsers", context);
});

export const WorkerPoolWireSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  desiredWorkers: z.number().int().nonnegative(),
  version: PositiveIntSchema,
  plannedBy: ActorIdSchema,
  plannedAt: IsoInstantSchema,
});

export function requireUnique(values: readonly string[], path: string, context: z.RefinementCtx): void {
  if (new Set(values).size !== values.length) {
    context.addIssue({ code: "custom", path: [path], message: `${path} identities must be unique` });
  }
}
