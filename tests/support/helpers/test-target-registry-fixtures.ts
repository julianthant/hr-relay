import { testDataInputSource } from "./test-data/test-data-source.js";
import type { TestDataInputSource } from "../../../src/models/config/test-data.js";



import { type TestTargetRegistryInput } from "../../../src/backend/app/registries/test-target-registry.js";
type TestTargetEntryInput = TestTargetRegistryInput["targets"][number];
type FinalizationArmInput = NonNullable<TestTargetEntryInput["workflows"]["separations-kuali-finalization"]>;
type ChainArmInput = NonNullable<TestTargetEntryInput["workflows"]["separations"]>;
function finalizationInputs() {
  const SUBJECT = {
    label: "fixture-target",
    availability: {
      state: "unknown",
      lastObserved: "2026-08-20",
      reason: "No live fixture exists.",
    },
    provenance: {
      document: "docs/reference/guards-and-tests.md",
      section: "§10.5",
    },
    usagePolicy: "read-only",
    cleanupObligation: "None; this fixture must not write.",
    owner: "test operator",
    purpose: "The registry fixture every parse/resolve case in this file starts from.",
  } as const;

  const OBSERVED_PUBLIC_INPUT: FinalizationArmInput["publicInput"] = {
    actionId: "0123456789abcdef01234567",
    documentNumber: "4444",
    emplIdSource: "document-eid",
    ucpathDeptId: { state: "present", value: "000412" },
    ucpathDepartment: { state: "present", value: "HOUSING/DINING/HOSPITALITY" },
    observedDepartmentOptions: ["- - -", "000412 - Housing/Dining/Hospitality"],
    payrollTitleCode: "004921",
    payrollTitle: "STDT 2",
    lastDayWorked: "06/09/2026",
    separationDate: "06/10/2026",
    terminationEffectiveDate: "06/11/2026",
    observedExistingComments: "",
  };

  const COMPLETE_PUBLIC_INPUT: FinalizationArmInput["publicInput"] = {
    ...OBSERVED_PUBLIC_INPUT,
    transactionNumber: "T009000001",
    timekeeperComments: "Synthetic finalization comment.",
  };

  const FINALIZATION_ARM: FinalizationArmInput = {
    kind: "ordinary",
    publicInput: COMPLETE_PUBLIC_INPUT,
  };
  return { SUBJECT, OBSERVED_PUBLIC_INPUT, COMPLETE_PUBLIC_INPUT, FINALIZATION_ARM };
}

export function createTestTargetRegistryFixtures(DOCUMENT_NUMBER_SECRET: Readonly<{ name: "separationsKualiFinalizationCanaryDocumentNumber" }>) {
  const { SUBJECT, OBSERVED_PUBLIC_INPUT, COMPLETE_PUBLIC_INPUT, FINALIZATION_ARM } = finalizationInputs();
  const CHAIN_ARM: ChainArmInput = {
    kind: "full-chain-dry-run",
    publicInput: { document: { state: "configured", reference: DOCUMENT_NUMBER_SECRET } },
  };

  function registry(targets: TestTargetRegistryInput["targets"]): TestTargetRegistryInput {
    return { schemaVersion: 2, targets };
  }

  function rawRegistry(targets: readonly unknown[]): unknown {
    return { schemaVersion: 2, targets };
  }

  function finalizationSubject(
    overrides: Partial<TestTargetEntryInput> = {},
  ): TestTargetEntryInput {
    return { ...SUBJECT, workflows: { "separations-kuali-finalization": FINALIZATION_ARM }, ...overrides };
  }

  function chainSubject(
    overrides: Partial<TestTargetEntryInput> = {},
  ): TestTargetEntryInput {
    return { ...SUBJECT, workflows: { separations: CHAIN_ARM }, ...overrides };
  }
  return { SUBJECT, OBSERVED_PUBLIC_INPUT, COMPLETE_PUBLIC_INPUT, FINALIZATION_ARM, CHAIN_ARM, registry, rawRegistry, finalizationSubject, chainSubject };
}

export function recordingInputSource(values: Parameters<typeof testDataInputSource>[0]): {
  readonly source: TestDataInputSource;
  readonly read: readonly string[];
} {
  const read: string[] = [];
  const delegate = testDataInputSource(values);
  const source: TestDataInputSource = { has: delegate.has, read: (name) => {
    read.push(name);
    return delegate.read(name);
  } };
  return { source, read };
}
