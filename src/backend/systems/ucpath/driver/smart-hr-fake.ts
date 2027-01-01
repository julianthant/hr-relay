import { refuseHireOperations } from "./hire-fake.js";
import { refuseOathOperations } from "./oath-fake.js";
import { refusePayPathOperations } from "./paypath-fake.js";
import { UcpathTransactionFindingsSchema } from "../../../../models/ui/ucpath-transaction-findings.js";
import type { UcpathTransactionFindings } from "../../../../models/ui/ucpath-transaction-findings.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { deterministicContactOperations } from "./contact-fake.js";
import { IsoInstantSchema } from "../../../../rules/identity/ids.js";
import type { Eid } from "../../../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";
import { UiActionProofSchema, PageStateProofSchema } from "../../../../models/ui/driver.js";
import type { MutationCapability, UiActionProof } from "../../../../models/ui/driver.js";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import {
  UCPATH_SMART_HR_DETAILS_READY,
  UCPATH_SMART_HR_DETAILS_SCREEN,
  UCPATH_SMART_HR_DISPLAYED_PERSON_NAME,
  UCPATH_SMART_HR_DELETE_SELECTED_BUTTON,
  UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON,
  UCPATH_SMART_HR_TERMINATION_STAGED,
  UCPATH_SMART_HR_IN_PROGRESS_NAME,
  UCPATH_SS_SMART_HR_DISPLAYED_NAME,
  UcpathCommitRefusedError,
  UcpathEmplIdNotRecognizedError,
  UcpathPendingSweepStagingSchema,
  UcpathTerminationStagingSchema,
  UcpathTransactionScanSchema,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import type {
  UcpathPendingSweepStaging,
  UcpathSsSmartHrSettlementDiagnostic,
  UcpathTerminationEmploymentRecordObservation,
  UcpathTerminationStaging,
  UcpathTerminationTarget,
  UcpathTransactionRow,
  UcpathTransactionScan,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import { worldCommit, worldSweep } from "./smart-hr-world-writes.js";

function refuse(half: string, operation: string): never {
  throw new Error(
    `${half} does not implement \`${operation}\`. The \`ucpath\` store has ONE driver declaration `
    + "covering two unrelated screen families; a fixture answers only the half it was built for, "
    + "because a fabricated answer from the other half would be invented HR data.",
  );
}

export function refuseUnimplementedSmartHrHalf(half: string): Pick<
  UcpathStoreDriver,
  "readTransactionEmployee" | "readExactTransaction" | "readTransactionFindings" | "scanTerminationTransactions" | "stageTermination" | "stagePendingTerminationSweep" | "commit"
> {
  return {
    readTransactionEmployee: () => refuse(half, "readTransactionEmployee"),
    readExactTransaction: () => refuse(half, "readExactTransaction"),
    readTransactionFindings: () => refuse(half, "readTransactionFindings"),
    scanTerminationTransactions: () => refuse(half, "scanTerminationTransactions"),
    stageTermination: () => refuse(half, "stageTermination"),
    stagePendingTerminationSweep: () => refuse(half, "stagePendingTerminationSweep"),
    commit: () => refuse(half, "commit"),
  };
}

function refuseUnimplementedPersonOrgHalf(half: string): Pick<
  UcpathStoreDriver,
  "searchPersonOrg" | "searchPersonMatch" | "readJobSummary" | "readEmergencyContacts" | "readContactsWithOtherPhones" | "stageEmergencyContact" | "saveEmergencyContact"
> {
  return {
    ...deterministicContactOperations(),
    searchPersonMatch: () => refuse(half, "searchPersonMatch"),
    searchPersonOrg: () => refuse(half, "searchPersonOrg"),
    readJobSummary: () => refuse(half, "readJobSummary"),
  };
}

export interface DeterministicSmartHrOptions {
  readonly findings?: UcpathTransactionFindings;

  readonly scan: UcpathTransactionScan;

  readonly staging?: UcpathTerminationStaging;

  readonly sweepStaging?: UcpathPendingSweepStaging;

  readonly displayedName?: string;

  readonly commitPerformed?: boolean;
  readonly emplIdNotRecognized?: true;

  readonly scanThrows?: string;
}

function fixtureBase(half: string, fixture: { readonly findings?: UcpathTransactionFindings }) {
  return {
    ...refuseHireOperations(),
    ...refusePayPathOperations(),
    ...refuseOathOperations(),
    ...refuseUnimplementedPersonOrgHalf(half),
    system: "ucpath",
    readTransactionEmployee: () => refuse(half, "readTransactionEmployee"),
    readExactTransaction: () => refuse(half, "readExactTransaction"),
    async readTransactionFindings(input: Readonly<{ emplId: Eid }>) {
      if (fixture.findings === undefined) refuse(half, "readTransactionFindings without explicit findings evidence");
      const result = UcpathTransactionFindingsSchema.parse(fixture.findings);
      if (result.emplId !== input.emplId) throw new Error("the findings fixture belongs to another subject");
      return result;
    },
    async waitFor(stateId) {
      return PageStateProofSchema.parse({ system: "ucpath", stateId, matched: true });
    },
    async fill(id): Promise<UiActionProof> {
      throw new Error(`${half} has no fillable element ${String(id)}`);
    },
    async click(id): Promise<UiActionProof> {
      throw new Error(`${half} has no registered non-commit click ${String(id)}`);
    },
  } satisfies Partial<UcpathStoreDriver>;
}

function fixtureReads(options: DeterministicSmartHrOptions, half: string):
  Pick<UcpathStoreDriver, "scanTerminationTransactions" | "stageTermination" | "stagePendingTerminationSweep"> {
  return {
    async scanTerminationTransactions(input: Readonly<{ emplId: Eid; transactionId?: string }>) {
      if (options.scanThrows !== undefined) throw new Error(options.scanThrows);
      const parsed = UcpathTransactionScanSchema.parse(options.scan);
      if (parsed.emplId !== input.emplId) {
        throw new Error(
          `${half} holds a scan for ${directIdentifierDisplay(parsed.emplId)}, not ${directIdentifierDisplay(input.emplId)}; a scan read off the wrong `
          + "person is not evidence about this one",
        );
      }
      if (parsed.state === "unreadable" || input.transactionId === undefined) return parsed;
      const rows = parsed.rows.filter(row => row.transactionId === input.transactionId);
      return UcpathTransactionScanSchema.parse({ ...parsed, rows, scannedRowCount: rows.length });
    },
    async stageTermination(input) {
      if (options.emplIdNotRecognized === true) {
        throw new UcpathEmplIdNotRecognizedError({
          emplId: input.emplId,
          detail: "the fixture renders no Page-B name anchor for this Empl ID",
        });
      }
      if (options.staging === undefined) refuse(half, "stageTermination");
      const parsed = UcpathTerminationStagingSchema.parse(options.staging);
      if (parsed.emplId !== input.emplId) {
        throw new Error(`${half} holds staging for ${directIdentifierDisplay(parsed.emplId)}, not ${directIdentifierDisplay(input.emplId)}`);
      }
      return parsed;
    },
    async stagePendingTerminationSweep(input) {
      if (options.sweepStaging === undefined) refuse(half, "stagePendingTerminationSweep");
      const parsed = UcpathPendingSweepStagingSchema.parse(options.sweepStaging);
      if (parsed.emplId !== input.emplId) {
        throw new Error(`${half} holds a sweep staging for ${directIdentifierDisplay(parsed.emplId)}, not ${directIdentifierDisplay(input.emplId)}`);
      }
      return parsed;
    },
  };
}

function fixtureCommit(options: DeterministicSmartHrOptions, half: string):
  Pick<UcpathStoreDriver, "commit"> {
  return {
    async commit(id, capability: MutationCapability): Promise<UiActionProof> {
      assertMintedMutationCapability(capability);
      if (id !== UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON
        && id !== UCPATH_SMART_HR_DELETE_SELECTED_BUTTON) {
        throw new Error(`${half} has no commit element ${String(id)}`);
      }
      if (options.commitPerformed === false) {
        throw new UcpathCommitRefusedError({
          elementId: id,
          refusal: "the fixture models UCPath rendering a refusal after the click",
        });
      }
      return UiActionProofSchema.parse({ elementId: id, effect: "external-commit", performed: true });
    },
  };
}

export function createDeterministicUcpathSmartHrDriver(
  options: DeterministicSmartHrOptions,
): UcpathStoreDriver {
  const half = "the Smart HR termination fixture";
  let screen = UCPATH_SMART_HR_DETAILS_SCREEN;
  return {
    ...fixtureBase(half, options),
    ...fixtureReads(options, half),
    ...fixtureCommit(options, half),
    async goto(next) {
      screen = next as typeof UCPATH_SMART_HR_DETAILS_SCREEN;
      return PageStateProofSchema.parse({
        system: "ucpath",
        stateId: UCPATH_SMART_HR_DETAILS_READY,
        matched: true,
      });
    },
    async read(id) {
      if (id !== UCPATH_SMART_HR_DISPLAYED_PERSON_NAME) {
        throw new Error(`${half} cannot read ${String(id)}`);
      }
      if (options.emplIdNotRecognized === true) {
        throw new Error(
          `${half} renders no Page-B name anchor: UCPath resolved no person for this Empl ID`,
        );
      }
      const name = options.displayedName ?? options.staging?.observedName;
      if (name === undefined) {
        throw new Error(
          `${half} was not given a displayed name, and the beat-③ subject observation is the one `
          + "answer a fixture may never invent",
        );
      }
      if (screen !== UCPATH_SMART_HR_DETAILS_SCREEN) {
        throw new Error(`${half} renders the displayed name on Page B only`);
      }
      return name;
    },
  };
}

export interface UcpathSmartHrFakeWorld {
  findings?: UcpathTransactionFindings;
  readonly emplId: Eid;

  displayedName: string;

  displayedNameAfterStage?: string;
  effectivePosition: string;

  rows: UcpathTransactionRow[];
  employmentRecords: UcpathTerminationEmploymentRecordObservation[];
  employmentRecordsReadable: boolean;

  unreadable?: Readonly<{
    reason: string;
    diagnostic: UcpathSsSmartHrSettlementDiagnostic;
  }>;

  readonly events: string[];

  lastCapability?: MutationCapability;

  commitPerformed: boolean;

  nextTransactionId: string;

  staged?: UcpathTerminationTarget;

  hypotheticalPendingGridIds?: readonly string[];
  stagedSweepTransactionIds?: string[];
}

const DEFAULT_FIXTURE_RECEIPT = "T009000001";

export function createUcpathSmartHrFakeWorld(input: Readonly<{
  emplId: Eid;
  displayedName: string;
  rows?: readonly UcpathTransactionRow[];
  employmentRecords?: readonly UcpathTerminationEmploymentRecordObservation[];
  findings?: UcpathTransactionFindings;
  nextTransactionId?: string;
}>): UcpathSmartHrFakeWorld {
  return {
    emplId: input.emplId,
    displayedName: input.displayedName,
    ...(input.findings === undefined ? {} : { findings: input.findings }),

    rows: input.rows === undefined ? [] : [...input.rows],
    employmentRecords: input.employmentRecords === undefined ? [] : [...input.employmentRecords],
    employmentRecordsReadable: true,
    effectivePosition: "40012345",
    events: [],
    commitPerformed: true,
    nextTransactionId: input.nextTransactionId === undefined
      ? DEFAULT_FIXTURE_RECEIPT
      : input.nextTransactionId,
  };
}

function scanWorld(world: UcpathSmartHrFakeWorld, observedAt: () => string): UcpathTransactionScan {
  world.events.push("scan");
  if (world.unreadable !== undefined) {
    return UcpathTransactionScanSchema.parse({
      state: "unreadable",
      emplId: world.emplId,
      reason: world.unreadable.reason,
      diagnostic: world.unreadable.diagnostic,
      observedAt: observedAt(),
    });
  }
  return UcpathTransactionScanSchema.parse({
    state: "read",
    emplId: world.emplId,
    rows: world.rows,
    ...(world.hypotheticalPendingGridIds === undefined ? {} : { pendingGridIds: world.hypotheticalPendingGridIds }),
    ...(world.employmentRecordsReadable ? { employmentRecords: world.employmentRecords } : {}),
    scannedRowCount: world.rows.length,
    observedAt: observedAt(),
  });
}

function worldNavigation(world: UcpathSmartHrFakeWorld, half: string):
  Pick<UcpathStoreDriver, "goto" | "read"> {
  return {
    async goto(next) {
      world.events.push(`goto:${String(next)}`);
      return PageStateProofSchema.parse({
        system: "ucpath",
        stateId: UCPATH_SMART_HR_DETAILS_READY,
        matched: true,
      });
    },
    async read(id) {
      world.events.push(`read:${String(id)}`);
      if (id === UCPATH_SMART_HR_DISPLAYED_PERSON_NAME) {
        return world.displayedNameAfterStage ?? world.displayedName;
      }

      if (id === UCPATH_SMART_HR_IN_PROGRESS_NAME) {
        return world.displayedNameAfterStage ?? world.displayedName;
      }
      if (id === UCPATH_SS_SMART_HR_DISPLAYED_NAME) return world.displayedName;
      throw new Error(`${half} cannot read ${String(id)}`);
    },
  };
}

export function createDeterministicUcpathSmartHrWorldDriver(
  world: UcpathSmartHrFakeWorld,
  now: () => Date,
): UcpathStoreDriver {
  const half = "the Smart HR termination world";
  const observedAt = (): string => IsoInstantSchema.parse(now().toISOString());
  return {
    ...fixtureBase(half, world),
    async scanTerminationTransactions(input: Readonly<{ emplId: Eid; transactionId?: string }>) {
      if (input.emplId !== world.emplId) {
        throw new Error(`${half} holds transactions for ${directIdentifierDisplay(world.emplId)}, not ${directIdentifierDisplay(input.emplId)}`);
      }
      const result = scanWorld(world, observedAt);
      if (result.state === "unreadable" || input.transactionId === undefined) return result;
      const rows = result.rows.filter(row => row.transactionId === input.transactionId);
      return UcpathTransactionScanSchema.parse({ ...result, rows, scannedRowCount: rows.length });
    },
    async stageTermination(input) {
      world.events.push(`stage:${input.effectiveDate}`);
      world.staged = input;
      return UcpathTerminationStagingSchema.parse({
        stagedPageState: UCPATH_SMART_HR_TERMINATION_STAGED,
        emplId: input.emplId,
        observedName: world.displayedName,
        observedEmplRecord: input.emplRecord,
        template: input.template,
        transactionDate: input.effectiveDate,
        effectiveDate: input.effectiveDate,
        resolvedReasonOption: input.reasonCode,
        observedReasonOptions: [input.reasonCode],
        lastDateWorked: input.lastDateWorked,
        lastDateWorkedOverridden: true,
        transactionIdDisplay: "NEW",
        observedAt: observedAt(),
      });
    },
    ...worldSweep(world, half, observedAt),
    ...worldCommit(world, half),
    ...worldNavigation(world, half),
  };
}
