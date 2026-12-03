import { DeclaredActionIdentitySchema } from "../../workflow/operation-action-identity.js";
import { z } from "zod";
import {
  BrowserSessionIdSchema,
  DiagnosticBundleIdSchema,
  ErrorCodeSchema,
  IsoInstantSchema,
  NodeIdSchema,
  PositiveIntSchema,
  RunIdSchema,
} from "../../../rules/identity/ids.js";
import { ArtifactRefWireSchema } from "../artifacts.js";

/** What the initial run read can truthfully say before the lazy capture list is requested. */
export const RunCaptureAvailabilityWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("available"), artifactCount: z.number().int().positive() }),
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  z.strictObject({
    state: z.literal("error"),
    code: ErrorCodeSchema,
    message: z.string().min(1),
    retryable: z.boolean(),
  }),
]);
export type RunCaptureAvailabilityWire = z.infer<typeof RunCaptureAvailabilityWireSchema>;

/** Provenance is a closed membership, not failure detail or actor data. */
export const RunCaptureOriginWireSchema = z.strictObject({
  operation: DeclaredActionIdentitySchema.optional(),
  browserCapture: z.strictObject({ nodeId: NodeIdSchema, attempt: PositiveIntSchema, sessionId: BrowserSessionIdSchema,
    boundary: z.enum(["step", "before-submit", "after-submit"]).optional() }).optional(),
  capturedAt: IsoInstantSchema.optional(),
  bundleId: DiagnosticBundleIdSchema,
  originKind: z.enum(["failure", "unexpected-state", "subject-mismatch", "recovery-park", "operator-request"]),
}).superRefine((origin, context) => {
  if ((origin.operation === undefined && origin.browserCapture === undefined) !== (origin.capturedAt === undefined)) context.addIssue({ code: "custom", message: "an exact capture anchor requires its capture instant" });
});
export const RunCaptureArtifactWireSchema = z.strictObject({
  artifact: ArtifactRefWireSchema,
  origins: z.array(RunCaptureOriginWireSchema).min(1),
}).superRefine((capture, context) => {
  const seen = new Set<string>();
  for (const [index, origin] of capture.origins.entries()) {
    if (seen.has(origin.bundleId)) {
      context.addIssue({ code: "custom", path: ["origins", index, "bundleId"],
        message: "a capture requires one membership per verified bundle" });
    }
    seen.add(origin.bundleId);
  }
});
export type RunCaptureArtifactWire = z.infer<typeof RunCaptureArtifactWireSchema>;

export const CaptureListSchema = z.strictObject({
  runId: RunIdSchema,
  /** Every ref was verified before this response; later byte loss fails at the byte route. */
  artifacts: z.array(RunCaptureArtifactWireSchema).min(1),
}).superRefine((captures, context) => {
  const seen = new Set<string>();
  const origins = new Map<string, string>();
  for (const [index, capture] of captures.artifacts.entries()) {
    if (seen.has(capture.artifact.artifactId)) {
      context.addIssue({ code: "custom", path: ["artifacts", index, "artifact", "artifactId"],
        message: "a capture list requires one entry per artifact" });
    }
    seen.add(capture.artifact.artifactId);
    for (const origin of capture.origins) {
      const existing = origins.get(origin.bundleId);
      if (existing !== undefined && existing !== origin.originKind) {
        context.addIssue({ code: "custom", path: ["artifacts", index, "origins"],
          message: "a verified bundle cannot have conflicting origin kinds" });
      }
      origins.set(origin.bundleId, origin.originKind);
    }
  }
});
