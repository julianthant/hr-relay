import { PlannedRunOutputSchema } from "../dashboard/run-outputs.js";
import { valueFreeProtectedData, valueFreeProtectedInput, type ProtectedInputBinding } from "../write-safety/protected-input.js";
import { StartSupersedeTargetsSchema } from "./start-supersede.js";
import { isOrdinaryPersonLookupCanary, StartTestSubjectSchema } from "../config/test-data.js";
import { RerunPlanSchema, type RerunPlan } from "./rerun.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { StartRefusalCodeSchema } from "./start-refusal.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../rules/validation/canonical-json.js";
import {
  ActorIdSchema,
  ConfigSnapshotIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  ItemIdSchema,
  PositiveIntSchema,
  StartPlanIdSchema,
  WorkflowIdSchema,
} from "../../rules/identity/ids.js";
import { SchemaBoundCanonicalValueSchema } from "../validation/schema-bound-value.js";
import { StepOmissionsSchema, type StepOmissions } from "../workflow/step-omission.js";
import {
  BrowserPresentationModeSchema, InstanceSelectionSchema, RunPrioritySchema, RunRecoveryModeSchema,
} from "./envelope.js";
import { RowShapeSchema } from "../workflow/presentation-vocabulary.js";

export { StartRefusalCodeSchema, type StartRefusalCode } from "./start-refusal.js";

export const PlannedRunSchema = z.strictObject({
  outputs: z.array(PlannedRunOutputSchema).optional(),
  workbookReferences: z.array(SchemaBoundCanonicalValueSchema).optional(),
  supersedeTargets: StartSupersedeTargetsSchema.optional(),
  itemId: ItemIdSchema,
  title: z.string().min(1),
  subtitle: z.string().min(1).optional(),
  rawInput: JsonValueSchema,
  input: SchemaBoundCanonicalValueSchema,
  canonicalInputDigest: FingerprintSchema,
  matchKey: z.string().min(1),
});
export type PlannedRun = z.infer<typeof PlannedRunSchema>;

export const StartRefusalSchema = z.strictObject({
  entry: PositiveIntSchema,
  rawInput: JsonValueSchema,
  code: StartRefusalCodeSchema,
  message: z.string().min(1),
});
export type StartRefusal = z.infer<typeof StartRefusalSchema>;

export const StartPlanRecordSchema = z.strictObject({
  startPlanId: StartPlanIdSchema,
  workflowId: WorkflowIdSchema,
  descriptorVersion: PositiveIntSchema,
  descriptorFingerprint: FingerprintSchema,
  configFingerprint: FingerprintSchema,
  configSnapshotId: ConfigSnapshotIdSchema,
  ingressSchemaHash: FingerprintSchema,
  canonicalInputSchemaHash: FingerprintSchema,
  inputFingerprint: FingerprintSchema,
  requestedInstance: InstanceSelectionSchema.optional(),
  resolvedInstance: InstanceSelectionSchema,
  shape: RowShapeSchema,
  priority: RunPrioritySchema,
  dryRun: z.boolean(),
  testSubject: StartTestSubjectSchema.optional(),
  recovery: RunRecoveryModeSchema.optional(),
  browserMode: BrowserPresentationModeSchema.optional(),
  captureBrowserScreenshots: z.boolean().optional(),
  stepOmissions: StepOmissionsSchema.optional(),
  rerun: RerunPlanSchema.optional(),
  planned: z.array(PlannedRunSchema),
  refused: z.array(StartRefusalSchema),
  plannedBy: ActorIdSchema,
  plannedAt: IsoInstantSchema,
  expiresAt: IsoInstantSchema,
  consumedBy: z.strictObject({
    commandId: z.string().min(1),
    consumedAt: IsoInstantSchema,
  }).optional(),
  version: PositiveIntSchema,
  createdAt: IsoInstantSchema,
  updatedAt: IsoInstantSchema,
}).superRefine((plan, context) => {
  if (plan.testSubject !== undefined && !plan.dryRun && !isOrdinaryPersonLookupCanary(plan)) {
    context.addIssue({ code: "custom", path: ["dryRun"], message: "a test subject requires a dry run" });
  }
  if (plan.planned.length === 0 && plan.refused.length === 0) {
    context.addIssue({ code: "custom", message: "a start plan must propose or refuse at least one submission" });
  }
  if (Date.parse(plan.expiresAt) <= Date.parse(plan.plannedAt)) {
    context.addIssue({ code: "custom", path: ["expiresAt"], message: "a start plan must expire after it was planned" });
  }
  const entries = plan.refused.map(({ entry }) => entry);
  if (new Set(entries).size !== entries.length) {
    context.addIssue({ code: "custom", path: ["refused"], message: "a start plan cannot refuse one entry twice" });
  }
  refinePlannedInputs(plan, context);
  if (plan.inputFingerprint !== derivePlannedInputFingerprint(
    plan.planned,
    plan.ingressSchemaHash,
    plan.canonicalInputSchemaHash,
    plan.rerun,
    plan.stepOmissions,
    plan.testSubject,
  )) {
    context.addIssue({
      code: "custom",
      path: ["inputFingerprint"],
      message: "a start plan confirmation fingerprint must match its ordered accepted ingress identities",
    });
  }
  if (plan.consumedBy !== undefined && plan.version < 2) {
    context.addIssue({
      code: "custom",
      path: ["version"],
      message: "a consumed start plan must retain its pre-consume revision",
    });
  }
});
export type StartPlanRecord = z.infer<typeof StartPlanRecordSchema>;

function refinePlannedInputs(plan: StartPlanRecord, context: z.RefinementCtx): void {
  for (const [index, planned] of plan.planned.entries()) {
    if (planned.input.schemaHash !== plan.canonicalInputSchemaHash) {
      context.addIssue({
        code: "custom",
        path: ["planned", index, "input", "schemaHash"],
        message: "a planned canonical input must use the start plan canonical-input schema hash",
      });
    }
    if (planned.canonicalInputDigest !== deriveCanonicalInputDigest(planned.input.value, planned.input.protectedBindings)) {
      context.addIssue({
        code: "custom",
        path: ["planned", index, "canonicalInputDigest"],
        message: "a planned canonical-input digest must match its canonical JSON value",
      });
    }
  }
}

export function deriveCanonicalInputDigest(value: unknown, bindings?: readonly ProtectedInputBinding[]): string {
  return FingerprintSchema.parse(createHash("sha256")
    .update("hrauto:start-plan-canonical-input:v1\0")
    .update(canonicalJsonStringify(valueFreeProtectedInput(value, bindings)))
    .digest("hex"));
}

export function derivePlannedInputFingerprint(
  ...[planned, ingressSchemaHash, canonicalInputSchemaHash, rerun, stepOmissions, testSubject]: [
    planned: readonly PlannedRun[],
    ingressSchemaHash: string,
    canonicalInputSchemaHash: string,
    rerun?: RerunPlan,
    stepOmissions?: StepOmissions,
    testSubject?: string,
  ]
): string {
  return FingerprintSchema.parse(createHash("sha256")
    .update("hrauto:start-plan-input:v3\0")
    .update(canonicalJsonStringify({
      ingressSchemaHash,
      canonicalInputSchemaHash,
      ...(rerun === undefined ? {} : { rerun: valueFreeProtectedData(rerun) }),
      ...(stepOmissions === undefined ? {} : { stepOmissions }),
      ...(testSubject === undefined ? {} : { testSubject }),
      accepted: planned.map((run) => ({
        ...(run.supersedeTargets === undefined ? {} : { supersedeTargets: run.supersedeTargets }),
        itemId: run.itemId,
        matchKey: run.matchKey,
        rawInput: valueFreeProtectedData(run.rawInput, run.input.protectedBindings),
        canonicalInput: { ...run.input, value: valueFreeProtectedInput(run.input.value, run.input.protectedBindings) },
        canonicalInputDigest: run.canonicalInputDigest,
        ...(run.outputs === undefined ? {} : { outputs: run.outputs }),
        ...(run.workbookReferences === undefined ? {} : { workbookReferences: run.workbookReferences }),
      })),
    }))
    .digest("hex"));
}

export function isStartPlanExpired(plan: StartPlanRecord, nowMs: number): boolean {
  return Date.parse(plan.expiresAt) <= nowMs;
}
