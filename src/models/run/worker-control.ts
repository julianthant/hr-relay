import { z } from "zod";
import { bindErrorOrigin } from "../failures/error-origins.js";
import { BrowserSessionIdSchema, BrowserSystemIdSchema, FingerprintSchema, IsoInstantSchema, PositiveIntSchema, WorkerIdSchema } from "../../rules/identity/ids.js";
import { BrowserPresentationModeSchema } from "./envelope.js";

export const WorkerStandingPhaseSchema = z.enum(["starting", "running", "idle", "waiting", "paused", "failed"]);
export const WorkerDirectiveSchema = z.enum(["run", "pause"]);
export type WorkerDirective = z.infer<typeof WorkerDirectiveSchema>;
export const WorkerWaitActivitySchema = z.enum(["acquiring", "authenticating", "closing"]);
export const WorkerHeldReasonSchema = z.enum(["exit-unobserved", "kill-undelivered"]);
export const WorkerMemberStateSchema = z.enum(["starting", "running", "stopping", "exited"]);
export const WorkerExitSettlementSchema = z.enum(["settled", "failed"]);
export const WorkerBrowserCommandKindSchema = z.enum(["refresh-browser", "reopen-browser"]);

/** Current observations come from the resource owner, never inferred from an open span. */
export const WorkerBrowserObservationSchema = z.strictObject({
  workerId: WorkerIdSchema,
  sessionId: BrowserSessionIdSchema,
  system: BrowserSystemIdSchema,
  instance: z.string().min(1).optional(),
  configFingerprint: FingerprintSchema,
  signInFingerprint: FingerprintSchema,
  browserMode: BrowserPresentationModeSchema,
  profileDirectory: z.string().min(1).optional(),
  acceptDownloads: z.boolean(),
  exclusive: z.boolean(),
  health: z.enum(["starting", "authenticated", "unknown", "failed", "closed"]),
  observedAt: IsoInstantSchema,
  openedAt: IsoInstantSchema,
  profileRevision: PositiveIntSchema,
});
export type WorkerBrowserObservation = z.infer<typeof WorkerBrowserObservationSchema>;

export const WorkerSetupRefusalCodeSchema = z.enum([
  "DUO_READY_CREDENTIAL_REQUIRED", "DUO_SIGNING_SOURCE_REQUIRED", "DUO_DISPOSABLE_PROFILE_CLONE",
  "DUO_CREDENTIAL_BUSY", "DUO_CREDENTIAL_CONFLICT", "DUO_CREDENTIAL_UNCERTAIN", "DUO_CREDENTIAL_UNAVAILABLE",
]);
export type WorkerSetupRefusalCode = z.infer<typeof WorkerSetupRefusalCodeSchema>;

export class WorkerControlRefusal extends Error {
  override readonly name = "WorkerControlRefusal";
}
/** The worker lifecycle refusals a log row may name; any other refusal text stays unnamed. */
const NAMED_WORKER_REFUSALS: ReadonlySet<string> = new Set(["worker-start-failed", "worker-execution-lost"]);
bindErrorOrigin(WorkerControlRefusal, error => ({ key: "worker-refusal", reason: NAMED_WORKER_REFUSALS.has(error.message) ? error.message : "cause-unavailable" }));
