import { WorkbookActiveSelectionSchema } from "./workbook-library.js";
import { PlannedRunOutputSchema } from "./run-outputs.js";
import { RerunSourceSchema, PublicRerunPlanSchema } from "../run/rerun.js";
import { StartSupersedeTargetsSchema } from "../run/start-supersede.js";
import { z } from "zod";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import {
  ActorIdSchema,
  ConfigSnapshotIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  StartPlanIdSchema,
  WorkflowIdSchema,
} from "../../rules/identity/ids.js";
import { BrowserPresentationModeSchema, InstanceSelectionSchema, RunPrioritySchema } from "../run/envelope.js";
import { StartRefusalCodeSchema } from "../run/start-refusal.js";
import { TimelineCategoryKeySchema } from "../workflow/presentation.js";
import { StepOmissionsSchema } from "../workflow/step-omission.js";
import { WorkbookReferenceSnapshotSchema } from "./workbooks.js";
import { StartTestSubjectSchema } from "../config/test-data.js";

const SHARED_REQUEST_LEAVES = {
  workflowId: WorkflowIdSchema,
  testSubject: StartTestSubjectSchema.optional(),
  rerunSource: RerunSourceSchema.omit({ gateCorrection: true }).optional(),
  warningAcknowledgment: FingerprintSchema.optional(),
  submissions: z.array(JsonValueSchema),
  dryRun: z.boolean(),
  priority: RunPrioritySchema.optional(),
  requestedInstance: InstanceSelectionSchema.optional(),
  selectedStepKeys: z.array(z.string().min(1)).optional(),
  stepOmissions: StepOmissionsSchema.optional(),
  workbookReferences: z.array(WorkbookActiveSelectionSchema).optional(),
} as const;

const hasStartSelection = (request: { rerunSource?: unknown; selectedStepKeys?: string[] | undefined; stepOmissions?: z.infer<typeof StepOmissionsSchema> | undefined }) =>
  request.rerunSource !== undefined || request.selectedStepKeys?.length !== 0
  || request.stepOmissions?.some(entry => entry.workflow === undefined || Object.keys(entry.facts).length > 0) === true;
const hasStartInput = (request: { rerunSource?: unknown; submissions: unknown[] }) =>
  request.submissions.length > 0 || request.rerunSource !== undefined;

export const StartPlanRequestSchema = z.strictObject({
  ...SHARED_REQUEST_LEAVES,
  browserMode: BrowserPresentationModeSchema,
  captureBrowserScreenshots: z.boolean(),
}).refine(hasStartInput, { path: ["submissions"], message: "Provide at least one submission or a Rerun source." });
export type StartPlanRequest = z.infer<typeof StartPlanRequestSchema>;

export const StartPlanIngressSchema = z.strictObject({
  ...SHARED_REQUEST_LEAVES,
  browserMode: BrowserPresentationModeSchema.default("headless"),
  captureBrowserScreenshots: z.boolean().default(false),
  priority: RunPrioritySchema.default("interactive"),
}).refine(hasStartInput, { path: ["submissions"], message: "Provide at least one submission or a Rerun source." })
  .refine(hasStartSelection, { path: ["selectedStepKeys"], message: "Select at least one step to start." });
export type StartPlanIngress = z.infer<typeof StartPlanIngressSchema>;

export const StartPlanWireSchema = z.strictObject({
  wireVersion: z.literal(1),
  startPlanId: StartPlanIdSchema,
  workflowId: WorkflowIdSchema,
  expectedVersion: z.number().int().positive(),
  expiresAt: IsoInstantSchema,
  dryRun: z.boolean(),
  browserMode: BrowserPresentationModeSchema.optional(),
  captureBrowserScreenshots: z.boolean().optional(),
  omittedSteps: z.array(TimelineCategoryKeySchema).min(1).optional(),
  priority: RunPrioritySchema,
  plannedBy: ActorIdSchema,
  configSnapshotId: ConfigSnapshotIdSchema,
  fingerprints: z.strictObject({
    descriptorFingerprint: FingerprintSchema,
    configFingerprint: FingerprintSchema,
    ingressSchemaHash: FingerprintSchema,
    canonicalInputSchemaHash: FingerprintSchema,
    inputFingerprint: FingerprintSchema,
  }),
  rerun: PublicRerunPlanSchema.optional(),
  planned: z.array(z.strictObject({
    supersedeTargets: StartSupersedeTargetsSchema.optional(),
    outputs: z.array(PlannedRunOutputSchema).optional(),
    workbookReferences: z.array(WorkbookReferenceSnapshotSchema.pick({ libraryId: true, version: true, worksheets: true, type: true }).extend({ selectedRow: WorkbookActiveSelectionSchema.shape.selectedRow })).optional(),
    logicalKey: z.string().min(1),
    title: z.string().min(1),
    subtitle: z.string().min(1).optional(),
    matchKey: z.string().min(1),
  })),
  refused: z.array(z.strictObject({
    entry: z.number().int().positive(),
    code: StartRefusalCodeSchema,
    message: z.string().min(1),
  })),
});
export type StartPlanWire = z.infer<typeof StartPlanWireSchema>;
