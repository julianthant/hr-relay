import type { Locator, Page } from "playwright";
import { z } from "zod";
import { EidSchema, type ElementId } from "../../../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { PersonOrgDetailSchema, readPersonOrgEmploymentInstances, type PersonOrgDetail } from "./person-org-detail.js";
import type { classifyPersonOrgSearchOutcome as ClassifySearchOutcome, PersonOrgPagePort } from "./person-org-operation.js";
import { UCPATH_PERSON_ORG_DETAIL_RECIPE } from "./ui-registry.js";
import {
  UCPATH_PERSON_ORG_ASSIGNMENTS_GRID,
  UCPATH_PERSON_ORG_EID_DISPLAY,
  UCPATH_PERSON_ORG_EID_INPUT,
  UCPATH_PERSON_ORG_EMPLOYMENT_VIEW_TOGGLE,
  UCPATH_PERSON_ORG_GIVEN_NAME_INPUT,
  UCPATH_PERSON_ORG_LAST_NAME_INPUT,
  UCPATH_PERSON_ORG_NAME_DISPLAY,
  UCPATH_PERSON_ORG_NAVIGATION_LINK,
  UCPATH_PERSON_ORG_NO_RESULTS_STATUS,
  UCPATH_PERSON_ORG_RESULTS_GRID,
  UCPATH_PERSON_ORG_RESULTS_VIEW_TOGGLE,
  UCPATH_PERSON_ORG_RESULT_DRILL_IN,
  UCPATH_PERSON_ORG_RETURN_TO_SEARCH,
  UCPATH_PERSON_ORG_SEARCH_BUTTON,
  UCPATH_PERSON_ORG_SEARCH_READY,
} from "../../../../models/ui/ucpath-person-org.js";
import {
  resolveUcpathElement,
  resolveUcpathIndexedElement,
  waitForUcpathContentFrameDocument,
  waitForUcpathState,
} from "./registry-locators.js";

const PERSON_ORG_SUMMARY_URL =
  "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/EMPLOYEE/HRMS/c/NUI_FRAMEWORK.PT_AGSTARTPAGE_NUI.GBL?CONTEXTIDPARAMS=TEMPLATE_ID%3aPTPPNAVCOL&scname=ADMN_UC_ADMIN_LOC_HIRE_NAVCOLL&PanelCollapsible=Y&PTPPB_GROUPLET_ID=UC_HIRE_TASKS_TILE_FL&CRefName=UC_HIRE_TASKS_TILE_FL&AJAXTRANSFER=Y";
const OUTCOME_TIMEOUT_MS = 30_000;

const ResultGridRowSchema = z.strictObject({
  emplId: EidSchema,
  emplRecord: z.string(),
  hrStatus: z.string().min(1),
  businessUnit: z.string().min(1),
  jobCode: z.string(),
  jobCodeDescription: z.string().min(1),
  lastName: z.string().min(1),
  name: z.string().min(1),
  rowIndex: z.number().int().nonnegative(),
});
export type PersonOrgResultGridRow = z.infer<typeof ResultGridRowSchema>;

export interface PersonOrgViewTogglePort {
  readonly count: () => Promise<number>;
  readonly readText: () => Promise<string>;
  readonly readHref: () => Promise<string | null>;
  readonly click: () => Promise<void>;
  readonly waitForExpanded: () => Promise<void>;
}

function assertEnabledViewToggleHref(href: string | null, label: string): void {
  if (href === null || !href.startsWith("javascript:submitAction_win0(")) {
    throw new Error(`${label} enabled View All control has an unexpected href`);
  }
}

// View All completeness requires the enabled control to become View N; row presence alone is insufficient.
export async function ensurePersonOrgViewAllExpanded(
  port: PersonOrgViewTogglePort,
  label: string,
): Promise<"already-complete" | "expanded"> {
  const count = await port.count();
  if (count !== 1) throw new Error(`${label} requires exactly one View All state control; found ${String(count)}`);
  const text = (await port.readText()).trim();
  const href = await port.readHref();
  if (/^View [1-9]\d*$/u.test(text)) {
    assertEnabledViewToggleHref(href, label);
    return "already-complete";
  }
  if (text !== "View All") throw new Error(`${label} has unknown View All state ${JSON.stringify(text)}`);
  if (href === null) return "already-complete";
  assertEnabledViewToggleHref(href, label);
  await port.click();
  await port.waitForExpanded();
  const afterCount = await port.count();
  if (afterCount !== 1) {
    throw new Error(`${label} View All transition produced ${String(afterCount)} state controls`);
  }
  const afterText = (await port.readText()).trim();
  if (!/^View [1-9]\d*$/u.test(afterText)) {
    throw new Error(`${label} View All did not transition to a complete View N state`);
  }
  assertEnabledViewToggleHref(await port.readHref(), label);
  return "expanded";
}

export function parsePersonOrgGridRows(
  cellsByRow: readonly (readonly string[])[],
): readonly PersonOrgResultGridRow[] {
  if (cellsByRow.length === 0) {
    throw new Error("Person Org results grid rendered without rows; refusing to report not-found");
  }
  return cellsByRow.map((cells, rowIndex) => {
    if (cells.length < 8) {
      throw new Error(`Person Org results row ${String(rowIndex)} has ${String(cells.length)} cells; expected at least 8`);
    }
    return ResultGridRowSchema.parse({
      emplId: cells[0]?.trim(),
      emplRecord: cells[1]?.trim(),
      hrStatus: cells[2]?.trim(),
      businessUnit: cells[3]?.trim(),
      jobCode: cells[4]?.trim(),
      jobCodeDescription: cells[5]?.trim(),
      lastName: cells[6]?.trim(),
      name: cells[7]?.trim(),
      rowIndex,
    });
  });
}

async function readRequiredText(assertCurrent: () => void, locator: Locator, label: string): Promise<string> {
  assertCurrent();
  const text = await locator.textContent();
  if (text === null || text.trim().length === 0) throw new Error(`Person Org ${label} rendered without text`);
  assertCurrent();
  return text.trim();
}

function playwrightViewTogglePort(assertCurrent: () => void, page: Page, id: ElementId, label: string): PersonOrgViewTogglePort {
  const toggle = (): Locator => resolveUcpathElement(page, id);
  return {
    count: async () => {
      assertCurrent();
      const result = await toggle().count();
      assertCurrent();
      return result;
    },
    readText: async () => {
      assertCurrent();
      const result = await readRequiredText(assertCurrent, toggle(), `${label} View All state`);
      assertCurrent();
      return result;
    },
    readHref: async () => {
      assertCurrent();
      const result = await toggle().getAttribute("href");
      assertCurrent();
      return result;
    },
    click: async () => {
      assertCurrent();
      await toggle().click();
      assertCurrent();
      recordBrowserAction("clicked", id);
      assertCurrent();
    },
    waitForExpanded: async () => {
      assertCurrent();
      const result = await toggle().filter({ hasText: /^View [1-9]\d*$/u }).waitFor({
        state: "visible",
        timeout: OUTCOME_TIMEOUT_MS,
      });
      assertCurrent();
      return result;
    },
  };
}

async function ensureResultsExpanded(assertCurrent: () => void, page: Page): Promise<void> {
  assertCurrent();
  await ensurePersonOrgViewAllExpanded(
    playwrightViewTogglePort(assertCurrent, page, UCPATH_PERSON_ORG_RESULTS_VIEW_TOGGLE, "Person Org search results"),
    "Person Org search results",
  );
  assertCurrent();
}


async function ensureEmploymentInstancesExpanded(
  assertCurrent: () => void,
  page: Page,
): Promise<"already-complete" | "expanded"> {
  const result = await ensurePersonOrgViewAllExpanded(
    playwrightViewTogglePort(assertCurrent,
      page,
      UCPATH_PERSON_ORG_EMPLOYMENT_VIEW_TOGGLE,
      "Person Org Employment Instances",
    ),
    "Person Org Employment Instances",
  );
  assertCurrent();
  return result;
}

async function extractDetail(assertCurrent: () => void, page: Page): Promise<PersonOrgDetail> {
  assertCurrent();
  const eid = EidSchema.parse(await readRequiredText(assertCurrent,
    resolveUcpathElement(page, UCPATH_PERSON_ORG_EID_DISPLAY),
    "displayed EID",
  ));
  assertCurrent();
  const displayedName = await readRequiredText(assertCurrent,
    resolveUcpathElement(page, UCPATH_PERSON_ORG_NAME_DISPLAY),
    `displayed name for EID ${directIdentifierDisplay(eid)}`,
  );
  assertCurrent();
  const employmentInstances = await ensureEmploymentInstancesExpanded(assertCurrent, page);
  assertCurrent();
  const instances = await readPersonOrgEmploymentInstances(assertCurrent, resolveUcpathElement(page, UCPATH_PERSON_ORG_ASSIGNMENTS_GRID),
    UCPATH_PERSON_ORG_DETAIL_RECIPE);
  const result = PersonOrgDetailSchema.parse({
    observedEid: eid,
    displayedName,
    instances,
    employmentInstances,
  });
  assertCurrent();
  return result;
}

async function visible(assertCurrent: () => void, locator: Locator): Promise<boolean> {
  assertCurrent();
  const result = await locator.isVisible();
  assertCurrent();
  return result;
}

export function createPlaywrightPersonOrgPage(
  assertCurrent: () => void,
  page: Page,
  classifyPersonOrgSearchOutcome: typeof ClassifySearchOutcome,
): PersonOrgPagePort {
  const navigateToSearch = async (): Promise<void> => {
    assertCurrent();
    await page.goto(PERSON_ORG_SUMMARY_URL, {
      waitUntil: "domcontentloaded",
      timeout: OUTCOME_TIMEOUT_MS,
    });
    assertCurrent();
    recordBrowserAction("opened", "ucpath.person-org.summary");
    const navigation = resolveUcpathElement(page, UCPATH_PERSON_ORG_NAVIGATION_LINK);
    assertCurrent();
    await navigation.waitFor({ state: "visible", timeout: OUTCOME_TIMEOUT_MS });
    // The step control routes through the nav collection's content frame, so
    // clicking before that frame holds a document is silently dropped.
    assertCurrent();
    await waitForUcpathContentFrameDocument(assertCurrent, page, OUTCOME_TIMEOUT_MS);
    assertCurrent();
    await navigation.click();
    assertCurrent();
    recordBrowserAction("clicked", UCPATH_PERSON_ORG_NAVIGATION_LINK);
    assertCurrent();
    await waitForUcpathState(assertCurrent, page, UCPATH_PERSON_ORG_SEARCH_READY);
    assertCurrent();
  };

  return {
    async search(query) {
      assertCurrent();
      await navigateToSearch();
      const eidInput = resolveUcpathElement(page, UCPATH_PERSON_ORG_EID_INPUT);
      const lastNameInput = resolveUcpathElement(page, UCPATH_PERSON_ORG_LAST_NAME_INPUT);
      const givenNameInput = resolveUcpathElement(page, UCPATH_PERSON_ORG_GIVEN_NAME_INPUT);
      assertCurrent();
      await eidInput.fill("");
      assertCurrent();
      recordBrowserAction("cleared", UCPATH_PERSON_ORG_EID_INPUT);
      assertCurrent();
      await lastNameInput.fill("");
      assertCurrent();
      recordBrowserAction("cleared", UCPATH_PERSON_ORG_LAST_NAME_INPUT);
      assertCurrent();
      await givenNameInput.fill("");
      assertCurrent();
      recordBrowserAction("cleared", UCPATH_PERSON_ORG_GIVEN_NAME_INPUT);
      if (query.kind === "by-eid") {
        assertCurrent();
        await eidInput.fill(query.eid);
        assertCurrent();
        recordBrowserAction("typed", UCPATH_PERSON_ORG_EID_INPUT, query.eid);
      }
      else {
        assertCurrent();
        await lastNameInput.fill(query.lastName);
        assertCurrent();
        recordBrowserAction("typed", UCPATH_PERSON_ORG_LAST_NAME_INPUT, query.lastName);
        assertCurrent();
        await givenNameInput.fill(query.givenName);
        assertCurrent();
        recordBrowserAction("typed", UCPATH_PERSON_ORG_GIVEN_NAME_INPUT, query.givenName);
      }
      assertCurrent();
      await resolveUcpathElement(page, UCPATH_PERSON_ORG_SEARCH_BUTTON).click();
      assertCurrent();
      recordBrowserAction("clicked", UCPATH_PERSON_ORG_SEARCH_BUTTON);

      const criteriaBanner = resolveUcpathElement(page, UCPATH_PERSON_ORG_NO_RESULTS_STATUS);
      const displayedEid = resolveUcpathElement(page, UCPATH_PERSON_ORG_EID_DISPLAY);
      const resultsGrid = resolveUcpathElement(page, UCPATH_PERSON_ORG_RESULTS_GRID);
      // Playwright or locators form a union; first permits waiting when several readiness signals coexist.
      assertCurrent();
      await criteriaBanner.or(displayedEid).or(resultsGrid).first().waitFor({
        state: "visible",
        timeout: OUTCOME_TIMEOUT_MS,
      });
      assertCurrent();
      const [bannerVisible, detailVisible, gridVisible] = await Promise.all([
        visible(assertCurrent, criteriaBanner),
        visible(assertCurrent, displayedEid),
        visible(assertCurrent, resultsGrid),
      ]);
      assertCurrent();
      const outcome = classifyPersonOrgSearchOutcome({
        bannerVisible,
        detailVisible,
        gridVisible,
        bannerText: bannerVisible ? await readRequiredText(assertCurrent, criteriaBanner, "search criteria banner") : undefined,
      });
      if (outcome.kind === "not-found") {
        assertCurrent();
        return { kind: "not-found", marker: outcome.marker };
      }
      if (outcome.kind === "detail") {
        assertCurrent();
        const detail = await extractDetail(assertCurrent, page);
        assertCurrent();
        return { kind: "detail", detail };
      }
      assertCurrent();
      await ensureResultsExpanded(assertCurrent, page);
      assertCurrent();
      const cellsByRow = await resultsGrid.locator("tr").evaluateAll((elements) => elements.map((row) =>
        Array.from((row as HTMLTableRowElement).cells).map((cell) => cell.textContent?.trim() ?? "")
      ));
      assertCurrent();
      return { kind: "grid", rows: parsePersonOrgGridRows(cellsByRow) };
    },
    async drill(rowIndex) {
      assertCurrent();
      await resolveUcpathIndexedElement(page, UCPATH_PERSON_ORG_RESULT_DRILL_IN, rowIndex).click();
      assertCurrent();
      recordBrowserAction("clicked", UCPATH_PERSON_ORG_RESULT_DRILL_IN);
      const result = await extractDetail(assertCurrent, page);
      assertCurrent();
      return result;
    },
    async returnToResults() {
      assertCurrent();
      await resolveUcpathElement(page, UCPATH_PERSON_ORG_RETURN_TO_SEARCH).click();
      assertCurrent();
      recordBrowserAction("clicked", UCPATH_PERSON_ORG_RETURN_TO_SEARCH);
      assertCurrent();
      await resolveUcpathElement(page, UCPATH_PERSON_ORG_RESULTS_GRID).waitFor({
        state: "visible",
        timeout: OUTCOME_TIMEOUT_MS,
      });
      assertCurrent();
      await ensureResultsExpanded(assertCurrent, page);
      assertCurrent();
      const cellsByRow = await resolveUcpathElement(page, UCPATH_PERSON_ORG_RESULTS_GRID).locator("tr").evaluateAll((elements) => elements.map((row) =>
        Array.from((row as HTMLTableRowElement).cells).map((cell) => cell.textContent?.trim() ?? "")
      ));
      assertCurrent();
      return parsePersonOrgGridRows(cellsByRow);
    },
  };
}
