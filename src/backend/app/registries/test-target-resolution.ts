import { ProtectedInputBindingsSchema } from "../../../models/write-safety/protected-input.js";
import { z } from "zod";
import {
  TEST_DATA_LOCAL_CONFIG_PATH,
  TestDataLocalConfigError,
  type TestDataInputName,
  type TestDataInputSource,
  type TestDataLocalInputEntry,
} from "../../../models/config/test-data.js";
import { CrmDocDownloadInput } from "../../../models/workflows/crm-doc-download/input.js";
import { WorkStudyInput } from "../../../models/workflows/work-study/input.js";
import {
  type InputParserSpec,
  parseInputRunText,
  toRawSubmission,
} from "../../../models/workflow/ingress.js";
import { compileWorkflow } from "../../../workflow-kit/workflow-definition.js";
import {
  PersonLookupCanonicalInput,
  PersonLookupInput,
  personLookupWorkflow,
} from "../../../workflows/person-lookup/workflow.js";
import {
  SeparationsInput,
  separationsWorkflow,
} from "../../../workflows/separations/workflow.js";
import {
  FINALIZATION_PENDING_FIELDS,
  FINALIZATION_WORKFLOW,
  isWorkflowDryRunCanary,
  missingArmMessage,
  PERSON_LOOKUP_WORKFLOW,
  SEPARATIONS_WORKFLOW,
  TestTargetRegistryDefectError,
  workflowArm,
  workflowCanaryArms,
  type TestTargetRegistry,
  type TestTargetRegistryEntry,
} from "./test-target-schema.js";

export const FINALIZATION_PERSON_FACTS_DERIVED_REASON =
  "employee name, EID and timekeeper name are derived live by the composed separations chain " +
  "and are never registry- or protected-settings-supplied; run the composed separations workflow";

const TestTargetBlockedResolutionSchema = z.strictObject({
  state: z.literal("blocked"),
  label: z.string().min(1),
  reason: z.string().min(1),
});

export const SeparationsKualiFinalizationTestTargetResolutionSchema =
  TestTargetBlockedResolutionSchema;
export type SeparationsKualiFinalizationTestTargetResolution = z.output<
  typeof SeparationsKualiFinalizationTestTargetResolutionSchema
>;

const SeparationsReadyTestTargetSchema = z.strictObject({
  state: z.literal("ready"),
  label: z.string().min(1),
  canonicalInput: SeparationsInput.pick({ documentNumber: true, reRead: true }),
  protectedBindings: ProtectedInputBindingsSchema,
});
const SeparationsTestTargetResolutionSchema = z.discriminatedUnion(
  "state",
  [TestTargetBlockedResolutionSchema, SeparationsReadyTestTargetSchema],
);
export type SeparationsTestTargetResolution = z.output<
  typeof SeparationsTestTargetResolutionSchema
>;

const PersonLookupReadyTestTargetSchema = z.strictObject({
  state: z.literal("ready"),
  label: z.string().min(1),
  canonicalInput: PersonLookupCanonicalInput,
  protectedBindings: ProtectedInputBindingsSchema,
});
const PersonLookupTestTargetResolutionSchema = z.discriminatedUnion(
  "state",
  [TestTargetBlockedResolutionSchema, PersonLookupReadyTestTargetSchema],
);
export type PersonLookupTestTargetResolution = z.output<
  typeof PersonLookupTestTargetResolutionSchema
>;

function registryDefect(
  target: TestTargetRegistryEntry,
  problem: string,
  detail?: string,
): never {
  const suffix = detail === undefined ? "" : ` (${detail})`;
  throw new TestTargetRegistryDefectError(
    `test target ${target.label} marked available, last observed ${target.availability.lastObserved}: ${problem}${suffix}`,
  );
}

function inputFailureDetail(error: unknown): string {
  if (error instanceof TestDataLocalConfigError)
    return `${error.name}: ${error.message}`;
  throw error;
}

function blocked(
  label: string,
  reason: string,
): z.output<typeof TestTargetBlockedResolutionSchema> {
  return TestTargetBlockedResolutionSchema.parse({ state: "blocked", label, reason });
}

function unavailableReason(target: TestTargetRegistryEntry): string {
  return `blocked: needs ${target.label}; registry says ${target.availability.state}, last observed ${target.availability.lastObserved}`;
}

function resolveConfiguredInput<Name extends TestDataInputName>(
  target: TestTargetRegistryEntry,
  reference: { name: Name },
  source: TestDataInputSource,
  field: string,
): TestDataLocalInputEntry<Name> | undefined {
  try {
    return source.read(reference.name);
  } catch (error) {
    registryDefect(
      target,
      `${field} reference ${reference.name} is invalid in ${TEST_DATA_LOCAL_CONFIG_PATH}`,
      inputFailureDetail(error),
    );
  }
}

export function resolveWorkflowDryRunCanary(
  registry: TestTargetRegistry,
  label: string,
  workflow: string,
  source: TestDataInputSource,
) {
  const target = registry.targets.find((candidate) => candidate.label === label);
  if (target === undefined) return blocked(label, `blocked: needs ${label}`);
  const arm = isWorkflowDryRunCanary(workflow)
    ? workflowCanaryArms[workflow].parse(workflowArm(target, workflow))
    : undefined;
  if (arm === undefined) throw new TestTargetRegistryDefectError(missingArmMessage(target, workflow));
  if (target.availability.state !== "available") {
    return blocked(label, unavailableReason(target));
  }

  const references = Object.values<{ name: TestDataInputName }>(arm.publicInput);
  let missing: TestDataInputName[];
  try {
    missing = references.map(({ name }) => name).filter((name) => !source.has(name));
  } catch (error) {
    registryDefect(target, `Start inputs are invalid in ${TEST_DATA_LOCAL_CONFIG_PATH}`, inputFailureDetail(error));
  }
  if (missing.length > 0) {
    return blocked(label, `blocked: needs ${label}; missing ${missing.join(", ")} in ${TEST_DATA_LOCAL_CONFIG_PATH}`);
  }
  return readyCanary(target, workflow, arm, source);
}

type CanaryArm = NonNullable<z.output<(typeof workflowCanaryArms)[string]>>;

function readyCanary(
  target: TestTargetRegistryEntry,
  workflow: string,
  arm: CanaryArm,
  source: TestDataInputSource,
) {
  const read = <Name extends TestDataInputName>(reference: { name: Name }) => {
    const input = resolveConfiguredInput(target, reference, source, "Start input");
    if (input === undefined) registryDefect(target, `Start input ${reference.name} disappeared after its presence check`);
    return input;
  };
  const ready = { state: "ready", label: target.label, workflow } as const;

  switch (arm.kind) {
    case "scanned-form": {
      const { value, valueId } = read(arm.publicInput.documentPath);
      return { ...ready, kind: arm.kind, sourceId: valueId, startInput: { documentPath: value } };
    }
    case "saved-roster-row": {
      const { value, valueId } = read(arm.publicInput.rosterRow);
      return { ...ready, kind: arm.kind, sourceId: valueId, startInput: { rosterRow: value } };
    }
    case "paypath-employee": {
      const { value, valueId } = read(arm.publicInput.subject);
      const input = WorkStudyInput.shape.emplId.safeParse(value);
      if (!input.success) registryDefect(target, "configured employee ID does not form a valid Work-Study submission");
      return { ...ready, kind: arm.kind, sourceId: valueId, startInput: { emplId: input.data } };
    }
    case "document-search-by-eid": {
      const { value: people, valueId } = read(arm.publicInput.people);
      if (!CrmDocDownloadInput.safeParse({ people }).success) {
        registryDefect(target, "configured employee ID does not form a valid CRM Document Download submission");
      }
      return { ...ready, kind: arm.kind, sourceId: valueId, startInput: { people } };
    }
    case "packet-and-action-history": {
      const input = arm.publicInput;
      const { value: documentPath, valueId } = read(input.documentPath);
      return { ...ready, kind: arm.kind, sourceId: valueId, startInput: {
        documentPath, referenceWorkbookPath: read(input.referenceWorkbookPath).value,
      } };
    }
  }
}

export function resolveSeparationsKualiFinalizationTestTarget(
  registry: TestTargetRegistry,
  label: string,
): SeparationsKualiFinalizationTestTargetResolution {
  const target = registry.targets.find((candidate) => candidate.label === label);
  if (target === undefined) return blocked(label, `blocked: needs ${label}`);

  const arm = target.workflows[FINALIZATION_WORKFLOW];
  if (arm === undefined) {
    throw new TestTargetRegistryDefectError(missingArmMessage(target, FINALIZATION_WORKFLOW));
  }
  if (target.availability.state !== "available")
    return blocked(label, unavailableReason(target));

  const pending = FINALIZATION_PENDING_FIELDS.flatMap((field) => {
    const reason = arm.pending?.[field];
    return reason === undefined ? [] : [`${field} ${reason}`];
  });
  if (pending.length > 0) {
    return blocked(
      label,
      `blocked: needs ${label} for ${FINALIZATION_WORKFLOW}; ${pending.join("; ")}, last observed ${target.availability.lastObserved}`,
    );
  }

  return blocked(
    label,
    `blocked: needs ${label} for ${FINALIZATION_WORKFLOW}; ${FINALIZATION_PERSON_FACTS_DERIVED_REASON}, last observed ${target.availability.lastObserved}`,
  );
}

function singleSubmission(
  target: TestTargetRegistryEntry,
  parser: InputParserSpec,
  value: string,
  field: string,
) {
  const entries = parseInputRunText(parser, value);
  const entry = entries[0];
  if (entries.length !== 1 || entry === undefined) {
    registryDefect(
      target,
      `${field} parsed into ${String(entries.length)} start-box entries; exactly one is required`,
    );
  }
  return toRawSubmission(entry);
}

function separationsSubmission(target: TestTargetRegistryEntry, value: string) {
  const surface =
    compileWorkflow(separationsWorkflow).descriptor.surfaces?.inputRun;
  if (surface === undefined) {
    registryDefect(
      target,
      "descriptor separations declares no inputRun start box to resolve through",
    );
  }
  return SeparationsReadyTestTargetSchema.shape.canonicalInput.parse(
    singleSubmission(target, surface.parser, value, "document number"),
  );
}

export function resolveSeparationsTestTarget(
  registry: TestTargetRegistry,
  label: string,
  source: TestDataInputSource,
): SeparationsTestTargetResolution {
  const target = registry.targets.find((candidate) => candidate.label === label);
  if (target === undefined) return blocked(label, `blocked: needs ${label}`);
  const arm = target.workflows[SEPARATIONS_WORKFLOW];
  if (arm === undefined) {
    throw new TestTargetRegistryDefectError(missingArmMessage(target, SEPARATIONS_WORKFLOW));
  }
  if (target.availability.state !== "available")
    return blocked(label, unavailableReason(target));
  if (arm.publicInput.document.state === "absent") {
    registryDefect(
      target,
      `no Kuali document exists to run: ${arm.publicInput.document.reason}`,
    );
  }
  const { reference } = arm.publicInput.document;
  const documentNumber = resolveConfiguredInput(target, reference, source, "document-number");
  if (documentNumber === undefined) {
    return blocked(
      label,
      `blocked: needs ${label}; its Kuali document number is not configured — set ${reference.name} in ${TEST_DATA_LOCAL_CONFIG_PATH}`,
    );
  }
  const submission = separationsSubmission(target, documentNumber.value);
  return SeparationsReadyTestTargetSchema.parse({
    state: "ready",
    label,
    canonicalInput: {
      ...submission,
      ...(arm.publicInput.reRead === undefined
        ? {}
        : { reRead: arm.publicInput.reRead }),
    },
    protectedBindings: [
      {
        kind: "test-data-local",
        inputPath: "documentNumber",
        name: reference.name,
        sourceId: documentNumber.valueId,
      },
    ],
  });
}

function personLookupSubmission(target: TestTargetRegistryEntry, value: string) {
  const surface =
    compileWorkflow(personLookupWorkflow).descriptor.surfaces?.inputRun;
  if (surface === undefined) {
    registryDefect(
      target,
      "descriptor person-lookup declares no inputRun start box to resolve through",
    );
  }
  const submission = PersonLookupInput.safeParse(singleSubmission(target, surface.parser, value, "employee id"));
  if (!submission.success) {
    registryDefect(
      target,
      "configured employee id does not form a valid person-lookup submission",
      z.prettifyError(submission.error),
    );
  }
  const canonical = PersonLookupCanonicalInput.safeParse(submission.data);
  if (!canonical.success) {
    registryDefect(
      target,
      "configured employee id does not form the complete canonical input",
      z.prettifyError(canonical.error),
    );
  }
  return canonical.data;
}

export function resolvePersonLookupTestTarget(
  registry: TestTargetRegistry,
  label: string,
  source: TestDataInputSource,
): PersonLookupTestTargetResolution {
  const target = registry.targets.find((candidate) => candidate.label === label);
  if (target === undefined) return blocked(label, `blocked: needs ${label}`);
  const arm = target.workflows[PERSON_LOOKUP_WORKFLOW];
  if (arm === undefined) {
    throw new TestTargetRegistryDefectError(missingArmMessage(target, PERSON_LOOKUP_WORKFLOW));
  }
  if (target.availability.state !== "available")
    return blocked(label, unavailableReason(target));
  if (arm.publicInput.subject.state === "absent") {
    registryDefect(
      target,
      `no person exists to search: ${arm.publicInput.subject.reason}`,
    );
  }
  const { reference } = arm.publicInput.subject;
  const emplId = resolveConfiguredInput(target, reference, source, "employee-id");
  if (emplId === undefined) {
    return blocked(
      label,
      `blocked: needs ${label}; its UCPath employee id is not configured — set ${reference.name} in ${TEST_DATA_LOCAL_CONFIG_PATH}`,
    );
  }
  const canonicalInput = personLookupSubmission(target, emplId.value);
  return PersonLookupReadyTestTargetSchema.parse({
    state: "ready",
    label,
    canonicalInput,
    protectedBindings: [
      {
        kind: "test-data-local",
        inputPath: "emplId",
        name: reference.name,
        sourceId: emplId.valueId,
      },
    ],
  });
}
