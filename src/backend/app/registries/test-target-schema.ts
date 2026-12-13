import { z } from "zod";
import {
  TestDataDocumentNumberReferenceSchema,
  TestDataEidReferenceSchema,
  type TestDataInputName,
} from "../../../models/config/test-data.js";
import { SeparationsInput } from "../../../workflows/separations/workflow.js";
import { crmDocDownloadWorkflow } from "../../../workflows/crm-doc-download/workflow.js";
import { emergencyContactWorkflow } from "../../../workflows/emergency-contact/workflow.js";
import { i9CheckStartWorkflow } from "../../../workflows/i9-check-start/workflow.js";
import { onboardingWorkflow } from "../../../workflows/onboarding/workflow.js";
import { workStudyWorkflow } from "../../../workflows/work-study/workflow.js";
import { SeparationsKualiFinalizationInput } from "../../../workflows/separations/steps/kuali-finalization/step.js";
import { DryRunSubjectKindSchema } from "../../../models/trust/dry-run-scenario.js";

export const FINALIZATION_WORKFLOW = "separations-kuali-finalization";
export const SEPARATIONS_WORKFLOW = "separations";
export const PERSON_LOOKUP_WORKFLOW = "person-lookup";

const SeparationsKualiFinalizationSubjectKindSchema = z.enum([
  "ordinary",
]);

const SeparationsChainSubjectKindSchema = DryRunSubjectKindSchema.extract([
  "full-chain-dry-run",
  "controlled-commit-candidate",
]);

const TestTargetAvailabilitySchema = z.strictObject({
  state: z.enum(["available", "pending", "consumed", "gone", "unknown"]),
  lastObserved: z.iso.date(),
  reason: z.string().min(1),
});

const TestTargetProvenanceSchema = z.strictObject({
  document: z.string().min(1),
  section: z.string().min(1),
});

const SeparationsKualiFinalizationPublicTestInputSchema =
  SeparationsKualiFinalizationInput.omit({
    employeeName: true,
    emplId: true,
    documentEid: true,
    timekeeperName: true,
  }).partial();

const FinalizationPendingShape = {
  transactionNumber: z.string().min(1).optional(),
  timekeeperComments: z.string().min(1).optional(),
  terminationEffectiveDate: z.string().min(1).optional(),
};

const SeparationsKualiFinalizationPendingSchema = z
  .strictObject(FinalizationPendingShape)
  .refine(
    (pending) => Object.values(pending).some((reason) => reason !== undefined),
    {
      message:
        "pending declares no field; an arm with nothing pending omits the block",
    },
  );

type FinalizationPendingField = keyof typeof FinalizationPendingShape;

const FINALIZATION_PENDING_ORDER = {
  transactionNumber: 0,
  timekeeperComments: 1,
  terminationEffectiveDate: 2,
} satisfies Record<FinalizationPendingField, number>;

function isFinalizationPendingField(
  key: string,
): key is FinalizationPendingField {
  return Object.hasOwn(FINALIZATION_PENDING_ORDER, key);
}

export const FINALIZATION_PENDING_FIELDS = Object.freeze(
  Object.keys(FinalizationPendingShape)
    .map((key) => {
      if (!isFinalizationPendingField(key)) {
        throw new Error(
          `pending schema declares ${key}, which the finalization report order does not rank`,
        );
      }
      return key;
    })
    .sort(
      (left, right) =>
        FINALIZATION_PENDING_ORDER[left] - FINALIZATION_PENDING_ORDER[right],
    ),
);

const SeparationsKualiFinalizationArmSchema = z.strictObject({
  kind: SeparationsKualiFinalizationSubjectKindSchema,
  publicInput: SeparationsKualiFinalizationPublicTestInputSchema,
  pending: SeparationsKualiFinalizationPendingSchema.optional(),
});

const SeparationsChainSubjectDocumentSchema = z.discriminatedUnion(
  "state",
  [
    z.strictObject({
      state: z.literal("configured"),
      reference: TestDataDocumentNumberReferenceSchema,
    }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ],
);

const SeparationsChainArmSchema = z.strictObject({
  kind: SeparationsChainSubjectKindSchema,
  publicInput: z.strictObject({
    document: SeparationsChainSubjectDocumentSchema,
    reRead: SeparationsInput.pick({ reRead: true }).shape.reRead,
  }),
});

const PersonLookupSubjectKindSchema = z.enum(["search-by-eid"]);

const PersonLookupSubjectEidSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("configured"),
    reference: TestDataEidReferenceSchema,
  }),
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
]);

const PersonLookupArmSchema = z.strictObject({
  kind: PersonLookupSubjectKindSchema,
  publicInput: z.strictObject({ subject: PersonLookupSubjectEidSchema }),
});

function startInputArm<Kind extends string, Shape extends z.ZodRawShape>(kind: Kind, shape: Shape) {
  return z.strictObject({ kind: z.literal(kind), publicInput: z.strictObject(shape) }).optional();
}

function inputReference<Name extends TestDataInputName>(name: Name) {
  return z.strictObject({ name: z.literal(name) });
}

const workflowCanaryArms = {
  [String(emergencyContactWorkflow.id)]: startInputArm("scanned-form", {
    documentPath: inputReference("emergencyContactCanaryPdf"),
  }),
  [String(onboardingWorkflow.id)]: startInputArm("saved-roster-row", {
    rosterRow: inputReference("onboardingCanaryRosterRow"),
  }),
  [String(workStudyWorkflow.id)]: startInputArm("paypath-employee", {
    subject: inputReference("workStudyCanaryEid"),
  }),
  [String(crmDocDownloadWorkflow.id)]: startInputArm("document-search-by-eid", {
    people: inputReference("crmDocDownloadCanaryEid"),
  }),
  [String(i9CheckStartWorkflow.id)]: startInputArm("packet-and-action-history", {
    documentPath: inputReference("i9CheckCanaryPdf"),
    referenceWorkbookPath: inputReference("i9CheckCanaryActionHistory"),
  }),
};

export function isWorkflowDryRunCanary(workflow: string): boolean {
  return Object.hasOwn(workflowCanaryArms, workflow);
}

export const TestTargetWorkflowArmsSchema = z.strictObject({
  [SEPARATIONS_WORKFLOW]: SeparationsChainArmSchema.optional(),
  [FINALIZATION_WORKFLOW]: SeparationsKualiFinalizationArmSchema.optional(),
  [PERSON_LOOKUP_WORKFLOW]: PersonLookupArmSchema.optional(),
  ...workflowCanaryArms,
});

const TestTargetRegistryEntrySchema = z.strictObject({
  label: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  availability: TestTargetAvailabilitySchema,
  provenance: TestTargetProvenanceSchema,
  usagePolicy: z.enum(["read-only", "write-allowed-if-restored"]),
  cleanupObligation: z.string().min(1),
  owner: z.string().min(1),
  purpose: z.string().min(1),
  workflows: TestTargetWorkflowArmsSchema,
});

export const TestTargetRegistrySchema = z.strictObject({
  schemaVersion: z.literal(2),
  targets: z.array(TestTargetRegistryEntrySchema),
});

export type TestTargetRegistryInput = z.input<typeof TestTargetRegistrySchema>;
export type TestTargetRegistry = z.output<typeof TestTargetRegistrySchema>;
export type TestTargetRegistryEntry = TestTargetRegistry["targets"][number];

export class TestTargetRegistryDefectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TestTargetRegistryDefectError";
  }
}

export function parseCanaryArm(target: TestTargetRegistryEntry, workflow: string) {
  return isWorkflowDryRunCanary(workflow)
    ? workflowCanaryArms[workflow].parse(workflowArm(target, workflow))
    : undefined;
}

export function declaredWorkflows(target: TestTargetRegistryEntry): readonly string[] {
  return MODELLED_WORKFLOWS.filter(
    (workflow) => workflowArm(target, workflow) !== undefined,
  );
}

export const MODELLED_WORKFLOWS = Object.freeze([
  SEPARATIONS_WORKFLOW,
  FINALIZATION_WORKFLOW,
  PERSON_LOOKUP_WORKFLOW,
  ...Object.keys(workflowCanaryArms),
]);

export function workflowArm(
  target: TestTargetRegistryEntry,
  workflow: string,
): Readonly<{ kind: string }> | undefined {
  const arms: Readonly<Record<string, { readonly kind: string } | undefined>> = target.workflows;
  return Object.hasOwn(arms, workflow) ? arms[workflow] : undefined;
}

export function missingArmMessage(
  target: TestTargetRegistryEntry,
  workflow: string,
): string {
  return `test target ${target.label} declares no ${workflow} arm; it declares ${declaredWorkflows(target).join(", ")}`;
}
