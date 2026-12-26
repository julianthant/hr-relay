import { createCompensationOperations } from "./compensation-operation.js";
import { createSctOperations } from "./salary-cost-transfer-operation.js";
import { createUcpathHireOperations } from "./hire-operation.js";
import { createUcpathOathOperations } from "./oath-operation.js";
import { createUcpathPayPathOperations } from "./paypath-operation.js";
import { searchPersonMatchOnPage } from "./person-match-operation.js";
import { createUcpathContactOperations } from "./contact-page.js";
import type { Page } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { EidSchema, IsoInstantSchema } from "../../../../rules/identity/ids.js";
import { UiActionProofSchema } from "../../../../models/ui/driver.js";
import type { UiActionProof } from "../../../../models/ui/driver.js";
import { UCPATH_PERSON_ORG_EID_INPUT } from "../../../../models/ui/ucpath-person-org.js";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import {
  nowIso,
  ucpathSmartHrOperations,
} from "./smart-hr-operation.js";
import type { UcpathSmartHrOperations } from "./smart-hr-operation.js";
import type {
  SearchPersonOrgInputSchema,
  SearchPersonOrgOutput,
} from "../../../../models/systems/ucpath/search-person-org.js";
import type { z } from "zod";
import type { Eid, LocalDate } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { systemClock } from "../../../../rules/time/clock.js";
import type { UcpathJobSummaryRead } from "../../../../models/ui/ucpath-job-summary.js";
import { searchPersonOrgOnPage } from "./person-org-operation.js";
import { readTransactionEmployeeOnPage } from "./transaction-employee-operation.js";
import { readExactTransactionOnPage } from "./transaction-findings-operation.js";
import { readWorkforceJobSummaryOnPage } from "./workforce-job-summary-operation.js";
import {
  resolveUcpathElement,
  ucpathElementById,
  waitForUcpathElementStates,
  waitForUcpathState,
} from "./registry-locators.js";

import { subjectReader } from "./subject-reader.js";

export interface UcpathPersonOrgOperations {
  readonly searchPersonOrg: (
    assertCurrent: () => void,
    page: Page,
    input: z.output<typeof SearchPersonOrgInputSchema>,
    retainAssignments?: true | "work-study",
  ) => Promise<SearchPersonOrgOutput>;
  readonly readJobSummary: (
    assertCurrent: () => void,
    page: Page,
    input: Readonly<{ emplId: Eid; asOf?: LocalDate }>,
    observedAt: string,
  ) => Promise<UcpathJobSummaryRead>;
}

const ucpathPersonOrgOperations: UcpathPersonOrgOperations = Object.freeze({
  searchPersonOrg: searchPersonOrgOnPage,
  readJobSummary: readWorkforceJobSummaryOnPage,
});

function transactionOperations(assertCurrent: () => void, page: Page, clock: Clock,
  { smartHr, sweep }: { smartHr: UcpathSmartHrOperations; sweep: { emplId?: Eid } }):
  Pick<UcpathStoreDriver, "readTransactionEmployee" | "readTransactionFindings" | "readExactTransaction"
    | "scanTerminationTransactions" | "stageTermination" | "stagePendingTerminationSweep" | "commit"> {
  return {
    readTransactionEmployee: input => readTransactionEmployeeOnPage(assertCurrent, page, input),
    async readTransactionFindings(input) {
      assertCurrent();
      const result = await smartHr.readTransactionFindings(assertCurrent, page, input, nowIso(clock));
      assertCurrent();
      return result;
    },
    async readExactTransaction(input) {
      assertCurrent();
      const result = await readExactTransactionOnPage(assertCurrent, page, input);
      assertCurrent();
      return result;
    },
    async scanTerminationTransactions(input) {
      assertCurrent();
      const result = await smartHr.scanTerminationTransactions(assertCurrent, page, input, nowIso(clock));
      assertCurrent();
      return result;
    },
    async stageTermination(input) {
      assertCurrent();
      const result = await smartHr.stageTermination(assertCurrent, page, input, nowIso(clock));
      assertCurrent();
      return result;
    },
    async stagePendingTerminationSweep(input) {
      sweep.emplId = input.emplId;
      assertCurrent();
      const result = await smartHr.stagePendingTerminationSweep(assertCurrent, page, input, nowIso(clock));
      assertCurrent();
      return result;
    },
    async commit(id, capability) {
      assertMintedMutationCapability(capability);
      assertCurrent();
      const result = await smartHr.commit(assertCurrent, page, id, capability);
      assertCurrent();
      return result;
    },
  };
}

function navigation(assertCurrent: () => void, page: Page, read: UcpathStoreDriver["read"]):
  Pick<UcpathStoreDriver, "goto" | "waitFor" | "fill" | "read" | "click"> {
  return {
    async goto(screen) {
      throw new Error(
        `UCPath standalone navigation for ${String(screen)} is unsupported; every screen in this `
        + "store is reached through a subject-bound semantic operation",
      );
    },
    async waitFor(stateId) {
      const result = await waitForUcpathState(assertCurrent, page, stateId);
      assertCurrent();
      return result;
    },
    async fill(id, value) {
      if (id !== UCPATH_PERSON_ORG_EID_INPUT) throw new Error(`UCPath Person Org cannot fill ${id}`);
      const eid = EidSchema.parse(value);
      const element = ucpathElementById(id);
      if (element.effect !== "prepare") throw new Error(`${id} is not a prepare-class field`);
      assertCurrent();
      await waitForUcpathElementStates(assertCurrent, page, element);
      assertCurrent();
      await resolveUcpathElement(page, id).fill(eid);
      assertCurrent();
      recordBrowserAction("typed", id, eid);
      assertCurrent();
      return UiActionProofSchema.parse({ elementId: id, effect: "prepare", performed: true });
    },
    read,
    async click(id: never): Promise<UiActionProof> {
      throw new Error(`UCPath Person Org has no registered non-commit click ${String(id)}`);
    },
  };
}

export function createUcpathPersonOrgDriver(
  assertCurrent: () => void,
  page: Page,
  clock: Clock = systemClock,
  operations: UcpathPersonOrgOperations = ucpathPersonOrgOperations,
): UcpathStoreDriver {
  const sweep: { emplId?: Eid } = {};
  const hire = createUcpathHireOperations(assertCurrent, page, clock);
  const sct = createSctOperations(assertCurrent, page, clock);
  const paypath = createUcpathPayPathOperations(assertCurrent, page, clock);
  return {
    ...hire,
    ...createUcpathOathOperations({ assertCurrent, page, clock }),
    ...paypath,
    ...createCompensationOperations(assertCurrent, page, clock),
    ...sct,
    ...createUcpathContactOperations(assertCurrent, page, clock),
    system: "ucpath",
    searchPersonMatch: async (input) => {
      assertCurrent();
      const result = await searchPersonMatchOnPage(assertCurrent, page, input);
      assertCurrent();
      return result;
    },
    ...transactionOperations(assertCurrent, page, clock, { smartHr: ucpathSmartHrOperations, sweep }),
    async searchPersonOrg(input, retainAssignments) {
      assertCurrent();
      const result = await operations.searchPersonOrg(assertCurrent, page, input, retainAssignments);
      assertCurrent();
      return result;
    },
    async readJobSummary(input) {
      assertCurrent();
      const result = await operations.readJobSummary(
        assertCurrent, page, input,
        IsoInstantSchema.parse(clock.now().toISOString()),
      );
      assertCurrent();
      return result;
    },
    ...navigation(assertCurrent, page, subjectReader(assertCurrent, page, { hire, paypath, sweep, sct })),
  };
}
