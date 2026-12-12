import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { TEST_DATA_CONFIG_PATH } from "../../../models/config/test-data.js";
import {
  declaredWorkflows,
  FINALIZATION_PENDING_FIELDS,
  FINALIZATION_WORKFLOW,
  isWorkflowDryRunCanary,
  missingArmMessage,
  MODELLED_WORKFLOWS,
  TestTargetRegistryDefectError,
  TestTargetRegistrySchema,
  workflowArm,
  type TestTargetRegistry,
  type TestTargetRegistryEntry,
} from "./test-target-schema.js";

export {
  FINALIZATION_WORKFLOW,
  isWorkflowDryRunCanary,
  PERSON_LOOKUP_WORKFLOW,
  SEPARATIONS_WORKFLOW,
  SeparationsKualiFinalizationPendingSchema,
  TestTargetRegistryDefectError,
  TestTargetRegistrySchema,
  TestTargetWorkflowArmsSchema,
  type TestTargetRegistry,
  type TestTargetRegistryEntry,
  type TestTargetRegistryInput,
} from "./test-target-schema.js";
export {
  FINALIZATION_PERSON_FACTS_DERIVED_REASON,
  resolvePersonLookupTestTarget,
  resolveSeparationsKualiFinalizationTestTarget,
  resolveSeparationsTestTarget,
  resolveWorkflowDryRunCanary,
  type PersonLookupTestTargetResolution,
  type SeparationsKualiFinalizationTestTargetResolution,
  type SeparationsTestTargetResolution,
} from "./test-target-resolution.js";

const TEST_TARGET_REGISTRY_MEMBER = "subjects";

export type TestTargetManifestView = Readonly<{
  workflow: string;
  cases: readonly Readonly<{ subjectLabel: string; subjectKind: string }>[];
}>;

function assertManifestCompatibility(
  registry: TestTargetRegistry,
  manifests: readonly TestTargetManifestView[],
): void {
  for (const manifest of manifests) {

    if (!MODELLED_WORKFLOWS.includes(manifest.workflow)) {
      throw new Error(
        `no resolver models workflow ${manifest.workflow}; modelled: ${MODELLED_WORKFLOWS.join(", ")}`,
      );
    }
    for (const scenario of manifest.cases) {
      const target = registry.targets.find(
        ({ label }) => label === scenario.subjectLabel,
      );
      if (target === undefined) {
        throw new Error(
          `dry-run manifest ${manifest.workflow} label ${scenario.subjectLabel} has no test target registry entry`,
        );
      }
      const arm = workflowArm(target, manifest.workflow);
      if (arm === undefined)
        throw new Error(missingArmMessage(target, manifest.workflow));
      if (arm.kind !== scenario.subjectKind) {
        throw new Error(
          `test target ${target.label} arm ${manifest.workflow} kind ${arm.kind} does not match manifest kind ${scenario.subjectKind}`,
        );
      }
    }
  }
}

function assertPendingFieldsAreAbsent(target: TestTargetRegistryEntry): void {
  const arm = target.workflows[FINALIZATION_WORKFLOW];
  if (arm?.pending === undefined) return;
  for (const field of FINALIZATION_PENDING_FIELDS) {
    if (
      arm.pending[field] !== undefined &&
      arm.publicInput[field] !== undefined
    ) {
      throw new Error(
        `test target ${target.label} declares ${field} both observed and pending for ${FINALIZATION_WORKFLOW}`,
      );
    }
  }
}

export function parseTestTargetRegistry(
  input: unknown,
  manifests: readonly TestTargetManifestView[] = [],
): TestTargetRegistry {
  const registry = TestTargetRegistrySchema.parse(input);
  const labels = registry.targets.map(({ label }) => label);
  const duplicate = labels.find(
    (label, index) => labels.indexOf(label) !== index,
  );
  if (duplicate !== undefined)
    throw new Error(`test target registry repeats label ${duplicate}`);
  for (const target of registry.targets) {
    const workflows = declaredWorkflows(target);
    if (workflows.length === 0) {
      throw new Error(
        `test target ${target.label} declares no workflow arm; at least one is required`,
      );
    }
    if (target.usagePolicy !== "read-only" && workflows.some(isWorkflowDryRunCanary)) {
      throw new TestTargetRegistryDefectError(`test target ${target.label} must be read-only for Start input admission`);
    }
    assertPendingFieldsAreAbsent(target);
  }
  assertManifestCompatibility(registry, manifests);
  return deepFreeze(registry);
}

function testTargetRegistryMember(document: unknown): unknown {
  if (
    document === null ||
    typeof document !== "object" ||
    Array.isArray(document) ||
    !Object.hasOwn(document, TEST_TARGET_REGISTRY_MEMBER)
  ) {
    throw new TestTargetRegistryDefectError(
      `${TEST_DATA_CONFIG_PATH} has no ${TEST_TARGET_REGISTRY_MEMBER} member`,
    );
  }
  return Reflect.get(document, TEST_TARGET_REGISTRY_MEMBER);
}

const committedRegistryInput: unknown = testTargetRegistryMember(
  JSON.parse(
    readFileSync(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        "../../../../",
        TEST_DATA_CONFIG_PATH,
      ),
      "utf8",
    ),
  ),
);

export const TEST_TARGET_REGISTRY: TestTargetRegistry = parseTestTargetRegistry(
  committedRegistryInput,
);
