import { z } from "zod";
import { BrowserSessionIdSchema, BrowserSystemIdSchema, FingerprintSchema, IsoInstantSchema } from "../../rules/identity/ids.js";
import { BrowserPresentationModeSchema } from "../run/envelope.js";
import { WorkerBrowserObservationSchema } from "../run/worker-control.js";

/** Current session identity plus dated resource-owner observation. Historical spans
 * without an observation remain explicitly unverified; URLs and private profile paths are not served. */
export const WorkerBrowserWireSchema = z.strictObject({
  sessionId: BrowserSessionIdSchema,
  system: BrowserSystemIdSchema,
  openedAt: IsoInstantSchema,
  observation: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), health: WorkerBrowserObservationSchema.shape.health.exclude(["closed"]), observedAt: IsoInstantSchema,
      instance: z.string().optional(), browserMode: BrowserPresentationModeSchema, configFingerprint: FingerprintSchema }),
    z.strictObject({ state: z.literal("unavailable"), reason: z.string().min(1) }),
  ]).optional(),
  /** needs-duo: this worker holds the live Duo lease for the system; signed-out is never served without recorded authentication history. */
  signIn: z.enum(["signed-in", "signing-in", "needs-duo", "signed-out", "unknown"]).optional(),
});

/** The browser systems a worker for this workflow may need, independently of whether any session is open yet; this block is descriptor authority, and optional is read-forward compatibility only. */
export const WorkerBrowserRequirementsWireSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("present"),
    systems: z.array(BrowserSystemIdSchema).superRefine((systems, context) => {
      if (new Set(systems).size !== systems.length) {
        context.addIssue({ code: "custom", message: "worker browser requirement systems must be unique" });
      }
    }),
    /** Required systems with no open, authenticated session. */
    missing: z.array(BrowserSystemIdSchema).optional(),
  }),
  z.strictObject({ state: z.literal("unavailable"), reason: z.string().min(1) }),
]);
