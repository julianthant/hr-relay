import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { readTransactionFindingsOnPage, scanTerminationTransactionsOnPage } from "./transaction-findings-operation.js";
import type { Page } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { IsoInstantSchema } from "../../../../rules/identity/ids.js";
import type { ElementId } from "../../../../rules/identity/ids.js";
import { clickWithMutationCapability } from "../../browser-shared/mutation-click.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { UiActionProofSchema } from "../../../../models/ui/driver.js";
import type { MutationCapability, UiActionProof } from "../../../../models/ui/driver.js";
import {
  UCPATH_SMART_HR_DELETE_SELECTED_BUTTON,
  UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON,
  UCPATH_SMART_HR_SETUP_READY,
  UcpathCommitRefusedError,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import type {
  UcpathPendingSweepStaging,
  UcpathPendingSweepTarget,
  UcpathTerminationStaging,
  UcpathTerminationTarget,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import { resolveUcpathElement, waitForUcpathState } from "./registry-locators.js";

export { readTransactionFindingsOnPage, scanTerminationTransactionsOnPage } from "./transaction-findings-operation.js";
import { completeTerminationWizard, STEP_BOUND_MS, wizardOwner } from "./smart-hr-wizard.js";
export { readStagedWizardSubjectOnPage } from "./smart-hr-wizard.js";
export { readInProgressSubjectOnPage } from "./smart-hr-pending-grid.js";

const REVIEW_PENDING = ERROR_CATALOG.PENDING_TERMINATIONS.text;

const DRIVER_ANCHOR = Object.freeze({
  errorBanner: ".PSERROR, #ALERTMSG, .ps_alert-error",
});

const HRMS = "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/EMPLOYEE/HRMS";
const WIZARD_URL = `${HRMS}/c/ADMINISTER_WORKFORCE_(GBL).HR_TBH_JOB.GBL`;

async function openWizard(assertCurrent: () => void, page: Page) {
  assertCurrent();
  await page.goto(WIZARD_URL, { waitUntil: "domcontentloaded", timeout: STEP_BOUND_MS });
  assertCurrent();
  recordBrowserAction("opened", "ucpath.smart-hr.wizard");
  assertCurrent();
  await waitForUcpathState(assertCurrent, page, UCPATH_SMART_HR_SETUP_READY);
}

const stagedJobs = new WeakMap<Page, UcpathTerminationStaging>();

async function stageTerminationOnPage(
  assertCurrent: () => void,
  page: Page,
  input: UcpathTerminationTarget,
  observedAt: string,
): Promise<UcpathTerminationStaging> {
  stagedJobs.delete(page);
  await openWizard(assertCurrent, page);
  const staged = await completeTerminationWizard(assertCurrent, page, input, observedAt);
  stagedJobs.set(page, staged);
  return staged;
}

async function stagePendingTerminationSweepOnPage(
  assertCurrent: () => void,
  _page: Page,
  _input: UcpathPendingSweepTarget,
  _observedAt: string,
): Promise<UcpathPendingSweepStaging> {
  assertCurrent();
  throw new Error(REVIEW_PENDING);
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
  if (id === UCPATH_SMART_HR_DELETE_SELECTED_BUTTON) throw new Error(REVIEW_PENDING);
  if (id !== UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON) {
    throw new Error(`the UCPath driver refuses to commit through ${String(id)}`);
  }
  const locator = resolveUcpathElement(page, id);
  assertCurrent();
  await locator.waitFor({ state: "visible", timeout: STEP_BOUND_MS });
  assertCurrent();
  const staged = stagedJobs.get(page);
  stagedJobs.delete(page);
  if (staged === undefined) throw new Error("Smart HR has no staged employee and job to verify.");
  const owner = await wizardOwner(page, staged);
  try {
    assertCurrent();
    await clickWithMutationCapability(capability, locator, undefined, owner);
  } finally {
    await owner.dispose();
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
