import { z } from "zod";
import { ErrorCatalogCodeSchema } from "../../../../models/failures/error-catalog.js";
import {
  WorkerBrowserObservationSchema, WorkerSetupRefusalCodeSchema, WorkerHeldReasonSchema,
  WorkerMemberStateSchema, WorkerExitSettlementSchema, WorkerDirectiveSchema,
} from "../../../../models/run/worker-control.js";
import { WorkerPoolMemberSchema } from "../../../../models/run/worker-slot.js";
import { BrowserSystemIdSchema, IsoInstantSchema } from "../../../../rules/identity/ids.js";
import { WorkerActivitySchema, WorkerStopReasonSchema } from "../../../runtime/workers/worker-messages.js";
import type { WorkerMemberView } from "../../../runtime/workers/worker-pool.js";

const workerExitBase = {
  forced: z.literal(true).optional(), code: z.int().nullable(), signal: z.string().nullable(), at: IsoInstantSchema, settlement: WorkerExitSettlementSchema,
};
const WorkerExitSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ ...workerExitBase, outcome: z.literal("stopped"), reason: WorkerStopReasonSchema.optional() }),
  z.strictObject({ ...workerExitBase, outcome: z.literal("crashed"), failureCode: ErrorCatalogCodeSchema.optional() }),
  z.strictObject({ ...workerExitBase, outcome: z.literal("setup-refused"), failureCode: WorkerSetupRefusalCodeSchema }),
]);
const WorkerMemberSchema = z.strictObject({
  member: WorkerPoolMemberSchema, lifetimeId: z.string().min(1), version: z.int().nonnegative(),
  state: WorkerMemberStateSchema, directive: WorkerDirectiveSchema,
  pid: z.int().positive().optional(), startedAt: IsoInstantSchema, activity: WorkerActivitySchema.optional(),
  browsers: z.array(WorkerBrowserObservationSchema), browserSystems: z.array(BrowserSystemIdSchema).optional(),
  exit: WorkerExitSchema.optional(), held: WorkerHeldReasonSchema.optional(),
}).transform((view): WorkerMemberView => ({
  ...view, pid: view.pid, activity: view.activity, exit: view.exit, held: view.held,
}));
export const ProcessFactsSchema = z.strictObject({ operatorName: z.string().optional(), workers: z.array(WorkerMemberSchema) });
