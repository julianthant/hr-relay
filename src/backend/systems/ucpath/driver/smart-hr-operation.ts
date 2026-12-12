import { readTransactionFindingsOnPage, scanTerminationTransactionsOnPage } from "./transaction-findings-operation.js";
import type { Locator, Page } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { IsoInstantSchema } from "../../../../rules/identity/ids.js";
import type { ElementId } from "../../../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";
import { clickWithMutationCapability } from "../../browser-shared/mutation-click.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { UiActionProofSchema } from "../../../../models/ui/driver.js";
import type { MutationCapability, UiActionProof } from "../../../../models/ui/driver.js";
import {
  UCPATH_SMART_HR_DELETE_SELECTED_BUTTON,
  UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON,
  UCPATH_SMART_HR_SETUP_READY,
  UCPATH_SMART_HR_TERMINATION_STAGED,
  UcpathCommitRefusedError,
  UcpathPendingSweepStagingSchema,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import type {
  UcpathInProgressRow,
  UcpathPendingSweepStaging,
  UcpathPendingSweepTarget,
  UcpathTerminationStaging,
  UcpathTerminationTarget,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import { resolveUcpathElement, waitForUcpathState } from "./registry-locators.js";
import { ucpathPendingSweepVerdict } from "../termination-verdict.js";

export { readTransactionFindingsOnPage, scanTerminationTransactionsOnPage } from "./transaction-findings-operation.js";
import { completeTerminationWizard, STEP_BOUND_MS } from "./smart-hr-wizard.js";
export { readStagedWizardSubjectOnPage } from "./smart-hr-wizard.js";
import {
  PENDING_GRID, authorizePendingSweepSelection, observePendingSweepGridOnPage, pendingSweepGridQuery,
  readInProgressSubjectOnPage, readPendingSweepSelection,
} from "./smart-hr-pending-grid.js";
import type { PendingSweepDispatch } from "./smart-hr-pending-grid.js";
export { joinPendingSweepGridRows, readInProgressSubjectOnPage } from "./smart-hr-pending-grid.js";

export type PendingSweepGridJoin = Readonly<{
  candidateIndex: number;
  selected: UcpathInProgressRow;
}>;

const DRIVER_ANCHOR = Object.freeze({
  errorBanner: ".PSERROR, #ALERTMSG, .ps_alert-error",
});

const HRMS = "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/EMPLOYEE/HRMS";
const WIZARD_URL = `${HRMS}/c/ADMINISTER_WORKFORCE_(GBL).HR_TBH_JOB.GBL`;

const stagedPendingSweeps = new WeakMap<Page, {
  readonly target: UcpathPendingSweepTarget;
  readonly selected: readonly UcpathInProgressRow[];
}>();

async function openWizard(assertCurrent: () => void, page: Page) {
  assertCurrent();
  await page.goto(WIZARD_URL, { waitUntil: "domcontentloaded", timeout: STEP_BOUND_MS });
  assertCurrent();
  recordBrowserAction("opened", "ucpath.smart-hr.wizard");
  assertCurrent();
  await waitForUcpathState(assertCurrent, page, UCPATH_SMART_HR_SETUP_READY);
}

async function stageTerminationOnPage(
  assertCurrent: () => void,
  page: Page,
  input: UcpathTerminationTarget,
  observedAt: string,
): Promise<UcpathTerminationStaging> {
  stagedPendingSweeps.delete(page);
  await openWizard(assertCurrent, page);
  return completeTerminationWizard(assertCurrent, page, input, observedAt);
}

async function stagePendingTerminationSweepOnPage(
  assertCurrent: () => void,
  page: Page,
  input: UcpathPendingSweepTarget,
  observedAt: string,
): Promise<UcpathPendingSweepStaging> {
  stagedPendingSweeps.delete(page);
  assertCurrent();
  const current = await scanTerminationTransactionsOnPage(assertCurrent,
    page,
    { emplId: input.emplId },
    observedAt,
  );
  const verdict = ucpathPendingSweepVerdict(input, current);
  if (verdict.state !== "absent") {
    throw new Error(
      `the pre-selection UCPath transaction set for ${directIdentifierDisplay(input.emplId)} answered ${verdict.state}; `
      + "the exact machine-observed pending set changed or is already gone, so no checkbox may be selected",
    );
  }
  await openWizard(assertCurrent, page);
  const beforeSelection = await readPendingSweepSelection(assertCurrent, page, input, false);
  const gridRows = page.locator(PENDING_GRID.pendingRow);
  for (const { index } of beforeSelection) {
    assertCurrent();
    await gridRows.nth(index).locator(PENDING_GRID.pendingSelect).check();
    assertCurrent();
    recordBrowserAction("checked", "ucpath.smart-hr.pending-transaction");
  }
  const observedName = await readInProgressSubjectOnPage(assertCurrent, page, input.emplId);
  const checked = await readPendingSweepSelection(assertCurrent, page, input, true);
  const selected = checked.map((row) => row.selected);
  if (JSON.stringify(selected) !== JSON.stringify(beforeSelection.map((row) => row.selected))) {
    throw new Error("the authorized Transactions in Progress rows changed during selection");
  }
  const staging = UcpathPendingSweepStagingSchema.parse({
    stagedPageState: UCPATH_SMART_HR_TERMINATION_STAGED,
    emplId: input.emplId,
    observedName,
    selected,
    observedAt,
  });
  stagedPendingSweeps.set(page, { target: input, selected });
  return staging;
}

function confirmDispatch(dispatch: PendingSweepDispatch | undefined, click: PromiseSettledResult<void>) {
  if (dispatch === "refused") {
    throw new Error("the checked set changed at Delete Selected dispatch");
  }
  if (click.status === "rejected") throw click.reason;
  if (dispatch !== "accepted") {
    throw new Error("Delete Selected dispatch was not observed by the checked-set guard");
  }
}

async function clickGuardedPendingSweepDelete(assertCurrent: () => void, page: Page, locator: Locator, capability: MutationCapability): Promise<void> {
  const staging = stagedPendingSweeps.get(page);
  stagedPendingSweeps.delete(page);
  if (staging === undefined) {
    throw new Error("Delete Selected has no authorized staged pending sweep on this page");
  }
  assertCurrent();
  const button = await locator.elementHandle({ timeout: STEP_BOUND_MS });
  try {
    assertCurrent();
    const observation = await page.evaluateHandle(
      observePendingSweepGridOnPage,
      { ...pendingSweepGridQuery(staging.target.emplId), button },
    );
    let dispatch: PendingSweepDispatch | undefined;
    let click: PromiseSettledResult<void>;
    try {
      assertCurrent();
      const grid = await observation.evaluate(({ grid }) => grid);
      const checked = authorizePendingSweepSelection(grid, staging.target, true);
      if (JSON.stringify(checked.map((row) => row.selected)) !== JSON.stringify(staging.selected)) {
        throw new Error("the authorized Transactions in Progress rows changed before Delete Selected");
      }
      assertCurrent();
      await observation.evaluate(({ guard }) => {
        if (guard?.dispatch !== "pending") throw new Error("Delete Selected dispatch guard could not be armed");
        guard.armed = true;
      });
      assertCurrent();
      [click] = await Promise.allSettled([clickWithMutationCapability(capability, button)]);
    } finally {
      try {
        dispatch = await observation.evaluate(({ guard }) => {
          guard?.stop();
          return guard?.dispatch;
        });
      } finally {
        await observation.dispose();
      }
    }
    assertCurrent();
    confirmDispatch(dispatch, click);
  } finally {
    await button.dispose();
  }
}

const COMMIT_REFUSAL_OBSERVE_MS = 10_000;

type CommitRefusalObservation =
  | Readonly<{ state: "refused"; message: string }>
  | Readonly<{ state: "no-refusal-rendered" }>;

async function observeCommitRefusal(assertCurrent: () => void, page: Page): Promise<CommitRefusalObservation> {
  const banner = page.locator(DRIVER_ANCHOR.errorBanner).filter({ hasText: /\S/u }).first();
  try {
    assertCurrent();
    await banner.waitFor({ state: "visible", timeout: COMMIT_REFUSAL_OBSERVE_MS });
  } catch (error) {
    assertCurrent();
    if (error instanceof Error && error.name === "TimeoutError") {
      assertCurrent();
      return { state: "no-refusal-rendered" };
    }
    throw error;
  }
  assertCurrent();
  const message = (await banner.innerText()).trim();
  if (message.length === 0) {
    throw new Error(
      "UCPath rendered a non-empty error region after the commit click and then emptied it before "
      + "it could be read; the submit's outcome is unobserved",
    );
  }
  assertCurrent();
  return { state: "refused", message };
}

async function commitOnPage(
  assertCurrent: () => void,
  page: Page,
  id: ElementId,
  capability: MutationCapability,
): Promise<UiActionProof> {
  assertMintedMutationCapability(capability);
  if (id !== UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON && id !== UCPATH_SMART_HR_DELETE_SELECTED_BUTTON) {
    throw new Error(`the UCPath driver refuses to commit through ${String(id)}`);
  }
  const locator = resolveUcpathElement(page, id);
  assertCurrent();
  await locator.waitFor({ state: "visible", timeout: STEP_BOUND_MS });
  assertCurrent();
  if (id === UCPATH_SMART_HR_DELETE_SELECTED_BUTTON) {
    await clickGuardedPendingSweepDelete(assertCurrent, page, locator, capability);
  } else {
    await clickWithMutationCapability(capability, locator);
  }
  assertCurrent();
  recordBrowserAction("clicked", id);

  assertCurrent();
  const refusal = await observeCommitRefusal(assertCurrent, page);
  if (refusal.state === "refused") {
    throw new UcpathCommitRefusedError({ elementId: id, refusal: refusal.message });
  }
  assertCurrent();
  return UiActionProofSchema.parse({ elementId: id, effect: "external-commit", performed: true });
}

export interface UcpathSmartHrOperations {
  readonly readTransactionFindings: typeof readTransactionFindingsOnPage;
  readonly scanTerminationTransactions: typeof scanTerminationTransactionsOnPage;
  readonly stageTermination: typeof stageTerminationOnPage;
  readonly stagePendingTerminationSweep: typeof stagePendingTerminationSweepOnPage;
  readonly commit: typeof commitOnPage;
}

export const ucpathSmartHrOperations: UcpathSmartHrOperations = Object.freeze({
  readTransactionFindings: readTransactionFindingsOnPage,
  scanTerminationTransactions: scanTerminationTransactionsOnPage,
  stageTermination: stageTerminationOnPage,
  stagePendingTerminationSweep: stagePendingTerminationSweepOnPage,
  commit: commitOnPage,
});

export function nowIso(clock: Clock): string {
  return IsoInstantSchema.parse(clock.now().toISOString());
}
