import { z } from "zod";
import { WorkerActivitySchema, WorkerDirectiveSchema, WorkerParentMessageSchema } from "../../../runtime/workers/worker-messages.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";
import { WorkerBrowserObservationSchema, WorkerSetupRefusalCodeSchema } from "../../../../models/run/worker-control.js";
import { WorkerPoolMemberSchema, WorkerSlotRecordSchema } from "../../../../models/run/worker-slot.js";
import { ErrorCatalogCodeSchema } from "../../../../models/failures/error-catalog.js";
import { BrowserSystemIdSchema, IsoInstantSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { READABLE_WORKFLOW_MODULES } from "../../registries/workflow-registry.js";
import type { CopySamples } from "./copy-samples.js";

const WORKFLOW_IDS = Object.freeze(READABLE_WORKFLOW_MODULES.map(module => module.descriptor.id));

const exitBase = { code: z.number().int().nullable(), signal: z.string().nullable(), at: z.string().min(1), settlement: z.enum(["settled", "failed"]) };
const WorkerExitFactSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ ...exitBase, outcome: z.literal("stopped"), reason: WorkerParentMessageSchema.options[0].shape.reason.optional() }),
  z.strictObject({ ...exitBase, outcome: z.literal("crashed"), failureCode: ErrorCatalogCodeSchema.optional() }),
  z.strictObject({ ...exitBase, outcome: z.literal("setup-refused"), failureCode: WorkerSetupRefusalCodeSchema }),
]);

const WorkerMemberViewSchema = z.strictObject({
  member: WorkerPoolMemberSchema,
  lifetimeId: z.string().min(1),
  version: z.number().int().nonnegative(),
  state: z.enum(["starting", "running", "stopping", "exited"]),
  directive: WorkerDirectiveSchema,
  pid: z.number().int().positive().optional(),
  startedAt: z.string().min(1),
  activity: WorkerActivitySchema.optional(),
  browsers: z.array(WorkerBrowserObservationSchema),
  browserSystems: z.array(BrowserSystemIdSchema).optional(),
  exit: WorkerExitFactSchema.optional(),
  held: z.enum(["exit-unobserved", "kill-undelivered"]).optional(),
});
const ProcessFactsSchema = z.strictObject({ workers: z.array(WorkerMemberViewSchema), startupPending: z.array(WorkflowIdSchema),
  sampleSessions: z.array(z.strictObject({ slot: WorkerSlotRecordSchema,
    leases: z.array(z.strictObject({ system: BrowserSystemIdSchema, since: IsoInstantSchema })) })).optional() });
export type ProcessFacts = Readonly<{ workers: readonly WorkerMemberView[]; startupPending: readonly string[];
  sampleSessions?: ReturnType<CopySamples["dayFacts"]> }>;

function exitOf(exit: z.infer<typeof WorkerExitFactSchema> | undefined): WorkerMemberView["exit"] {
  if (exit === undefined) return undefined;
  const base = { code: exit.code, signal: exit.signal, at: exit.at, settlement: exit.settlement };
  switch (exit.outcome) {
    case "stopped": return { ...base, outcome: exit.outcome, ...(exit.reason === undefined ? {} : { reason: exit.reason }) };
    case "crashed": return { ...base, outcome: exit.outcome, ...(exit.failureCode === undefined ? {} : { failureCode: exit.failureCode }) };
    case "setup-refused": return { ...base, outcome: exit.outcome, failureCode: exit.failureCode };
  }
}

export function admitProcessFacts(input: unknown): ProcessFacts {
  const parsed = ProcessFactsSchema.parse(input);
  const workers = parsed.workers.map((view): WorkerMemberView => ({ member: view.member, lifetimeId: view.lifetimeId, version: view.version,
    state: view.state, directive: view.directive, pid: view.pid, startedAt: view.startedAt, activity: view.activity, browsers: view.browsers,
    ...(view.browserSystems === undefined ? {} : { browserSystems: view.browserSystems }), exit: exitOf(view.exit), held: view.held }));
  return { workers, startupPending: parsed.startupPending,
    ...(parsed.sampleSessions === undefined ? {} : { sampleSessions: parsed.sampleSessions }) };
}

export function queueProcessFacts(workerMembers: () => readonly WorkerMemberView[], workerStartupPending: (workflowId: string) => boolean,
  samples?: Pick<CopySamples, "dayFacts">): () => Readonly<{ revision: number; facts: ProcessFacts }> {
  let revision = 0, held: string | undefined;
  return () => {
    const current: ProcessFacts = { workers: workerMembers(), startupPending: WORKFLOW_IDS.filter(id => workerStartupPending(id)),
      ...(samples === undefined ? {} : { sampleSessions: samples.dayFacts() }) };
    const key = JSON.stringify(current);
    if (key !== held) { held = key; revision += 1; }
    return { revision, facts: current };
  };
}
