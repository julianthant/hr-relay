import { z } from "zod";
import { ArtifactRefSchema } from "../artifacts/artifacts.js";
import {
  FingerprintSchema,
  IntakeManifestIdSchema,
  IntakeSessionIdSchema,
  IsoInstantSchema,
  PositiveIntSchema,
  WorkflowIdSchema,
} from "../../rules/identity/ids.js";
import { ServedHeaderCandidateSchema, HeaderDiscoverySchema } from "../../rules/intake/header-discovery.js";
import {
  IntakeManifestTerminalProjectionSchema,
  IntakeManifestTotalsSchema,
  RerunDiffSchema,
  RowRejectSchema,
} from "./manifest.js";
import { ColumnBindingSchema, DetectedColumnSchema } from "./mapping.js";
import { IntakeTargetSchema } from "./projection.js";
import {
  IntakeConstantSchema,
  IntakeRowCorrectionSchema,
  IntakeRowExclusionSchema,
  IntakeSessionStateSchema,
  WorkbookIntakeSourceSchema,
} from "./session.js";
import { SuggestionSchema } from "./suggestions.js";

export const IntakeValidationWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("none") }),
  z.strictObject({
    state: z.literal("validated"),
    validatedAt: IsoInstantSchema,
    readAt: IsoInstantSchema,
    validRows: z.number().int().nonnegative(),
    unresolvedRows: z.array(PositiveIntSchema),
    rejected: z.array(RowRejectSchema),
    excluded: z.array(PositiveIntSchema),
  }),
]);

export const IntakeRerunWireSchema = z.strictObject({
  intakeManifestId: IntakeManifestIdSchema,
  createdAt: IsoInstantSchema,
  totals: IntakeManifestTotalsSchema,
  diff: RerunDiffSchema,
});

export const IntakeManifestWireSchema = IntakeManifestTerminalProjectionSchema;
export type IntakeManifestWire = z.infer<typeof IntakeManifestWireSchema>;

export const IntakeSessionWireSchema = z.strictObject({
  wireVersion: z.literal(1),
  intakeSessionId: IntakeSessionIdSchema,
  workflow: WorkflowIdSchema,
  artifact: ArtifactRefSchema,
  sourceName: z.string().min(1).optional(),
  workbookSource: WorkbookIntakeSourceSchema.optional(),
  state: IntakeSessionStateSchema,
  expectedVersion: PositiveIntSchema,
  reviewBinding: FingerprintSchema.optional(),
  comparisonManifestId: IntakeManifestIdSchema.optional(),
  reservedManifestId: IntakeManifestIdSchema.optional(),
  intakeManifestId: IntakeManifestIdSchema.optional(),
  manifest: IntakeManifestWireSchema.optional(),
  createdAt: IsoInstantSchema,
  updatedAt: IsoInstantSchema,

  sheets: z.array(z.string().min(1)).min(1),
  sheet: z.string().min(1),
  headerCandidates: z.array(ServedHeaderCandidateSchema),
  headerDiscoveryReason: HeaderDiscoverySchema.shape.reason,
  headerRowIndex: z.number().int().nonnegative().nullable(),
  headerFingerprint: FingerprintSchema.nullable(),
  columns: z.array(DetectedColumnSchema),
  rowCount: z.number().int().nonnegative(),

  targets: z.array(IntakeTargetSchema),
  bindings: z.array(ColumnBindingSchema),
  constants: z.array(IntakeConstantSchema),
  corrections: z.array(IntakeRowCorrectionSchema),
  exclusions: z.array(IntakeRowExclusionSchema),
  suggestions: z.array(SuggestionSchema),
  validation: IntakeValidationWireSchema,
  rerun: IntakeRerunWireSchema.optional(),
}).superRefine((session, context) => {
  if (session.state === "enqueued" && session.intakeManifestId === undefined) {
    context.addIssue({
      code: "custom",
      path: ["intakeManifestId"],
      message: "an enqueued session names the manifest it fanned out as",
    });
  }
  if (session.state !== "enqueued" && session.intakeManifestId !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["intakeManifestId"],
      message: "only an enqueued session carries a manifest id",
    });
  }
  if (session.state === "enqueued" && session.manifest === undefined) {
    context.addIssue({
      code: "custom",
      path: ["manifest"],
      message: "an enqueued session serves the immutable manifest it committed",
    });
  }
  if (session.state !== "enqueued" && session.manifest !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["manifest"],
      message: "a manifest exists only after the session enqueues",
    });
  }
}).superRefine((session, context) => {
  if (
    session.manifest !== undefined
    && session.intakeManifestId !== undefined
    && session.manifest.manifestId !== session.intakeManifestId
  ) {
    context.addIssue({
      code: "custom",
      path: ["manifest", "manifestId"],
      message: "the terminal manifest matches the session's committed manifest id",
    });
  }
  if (
    session.rerun !== undefined
    && session.intakeManifestId !== undefined
    && session.rerun.intakeManifestId !== session.intakeManifestId
  ) {
    context.addIssue({
      code: "custom",
      path: ["rerun", "intakeManifestId"],
      message: "the terminal rerun matches the session's committed manifest id",
    });
  }
  if (
    session.reservedManifestId !== undefined
    && session.intakeManifestId !== undefined
    && session.reservedManifestId !== session.intakeManifestId
  ) {
    context.addIssue({
      code: "custom",
      path: ["intakeManifestId"],
      message: "an enqueued session consumes its reserved manifest id exactly",
    });
  }
});
export type IntakeSessionWire = z.infer<typeof IntakeSessionWireSchema>;
