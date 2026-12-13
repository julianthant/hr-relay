import assert from "node:assert/strict";
import {
  type PersonOrgViewTogglePort,
  classifyPersonOrgSearchOutcome,
  ensurePersonOrgViewAllExpanded,
  parsePersonOrgGridRows,
  searchPersonOrgWithPagePort,
  selectPreferredAssignmentDetails,
} from "../../../../../src/backend/systems/ucpath/driver/person-org-operation.js";
import { EID_A, EID_B, assignment, detail, pageHarness } from "./person-org-harness.js";

function viewToggleHarness(input: Readonly<{
  count?: number;
  text: string;
  href: string | null;
  afterText?: string;
  clickError?: Error;
  waitError?: Error;
}>): Readonly<{ port: PersonOrgViewTogglePort; clicks: readonly string[] }> {
  let text = input.text;
  const clicks: string[] = [];
  return {
    clicks,
    port: {
      count: async () => input.count ?? 1,
      readText: async () => text,
      readHref: async () => input.href,
      async click() {
        clicks.push("click");
        if (input.clickError !== undefined) throw input.clickError;
        if (input.afterText !== undefined) text = input.afterText;
      },
      async waitForExpanded() {
        if (input.waitError !== undefined) throw input.waitError;
      },
    },
  };
}

export async function expandViewAll() {
  const enabled = viewToggleHarness({
    text: "View All",
    href: "javascript:submitAction_win0(document.win0,'grid');",
    afterText: "View 100",
  });
  await ensurePersonOrgViewAllExpanded(enabled.port, "results");
  assert.deepEqual(enabled.clicks, ["click"]);

  const disabledComplete = viewToggleHarness({ text: "View All", href: null });
  await ensurePersonOrgViewAllExpanded(disabledComplete.port, "results");
  assert.deepEqual(disabledComplete.clicks, []);

  const toggledComplete = viewToggleHarness({
    text: "View 10",
    href: "javascript:submitAction_win0(document.win0,'grid');",
  });
  await ensurePersonOrgViewAllExpanded(toggledComplete.port, "employment");
  assert.deepEqual(toggledComplete.clicks, []);
}

export async function rejectInvalidPagination() {
  await assert.rejects(
    ensurePersonOrgViewAllExpanded(viewToggleHarness({ count: 0, text: "View All", href: null }).port, "results"),
    /exactly one View All state control; found 0/,
  );
  await assert.rejects(
    ensurePersonOrgViewAllExpanded(viewToggleHarness({ count: 2, text: "View All", href: null }).port, "results"),
    /found 2/,
  );
  await assert.rejects(
    ensurePersonOrgViewAllExpanded(viewToggleHarness({ text: "Unknown", href: null }).port, "results"),
    /unknown View All state/,
  );
  await assert.rejects(
    ensurePersonOrgViewAllExpanded(viewToggleHarness({ text: "View All", href: "https://example.invalid/not-peoplesoft" }).port, "results"),
    /unexpected href/,
  );
  await assert.rejects(
    ensurePersonOrgViewAllExpanded(viewToggleHarness({ text: "View 100", href: null }).port, "results"),
    /unexpected href/,
  );
  await assert.rejects(
    ensurePersonOrgViewAllExpanded(viewToggleHarness({
      text: "View All",
      href: "javascript:submitAction_win0(document.win0,'grid');",
    }).port, "results"),
    /did not transition/,
  );
  await assert.rejects(
    ensurePersonOrgViewAllExpanded(viewToggleHarness({
      text: "View All",
      href: "javascript:submitAction_win0(document.win0,'grid');",
      clickError: new Error("expansion failed"),
    }).port, "results"),
    /expansion failed/,
  );
}

export async function expandEmploymentInstances() {
  let assignments = [assignment({ emplRecord: "0", department: "CHEMISTRY" })];
  const toggle = viewToggleHarness({
    text: "View All",
    href: "javascript:submitAction_win0(document.win0,'employment');",
    afterText: "View 1",
  });
  const port: PersonOrgViewTogglePort = {
    ...toggle.port,
    async click() {
      await toggle.port.click();
      assignments = [...assignments, assignment({ emplRecord: "9" })];
    },
  };
  await ensurePersonOrgViewAllExpanded(port, "employment");
  assert.equal(selectPreferredAssignmentDetails(assignments).emplRecord, "9");
}

export async function expandSearchResults() {
  let rows = parsePersonOrgGridRows([
    [EID_A, "0", "Active", "SDCMP", "004921", "Dining Assistant", "Smith", "John Smith"],
  ]);
  const toggle = viewToggleHarness({
    text: "View All",
    href: "javascript:submitAction_win0(document.win0,'results');",
    afterText: "View 100",
  });
  const port: PersonOrgViewTogglePort = {
    ...toggle.port,
    async click() {
      await toggle.port.click();
      rows = parsePersonOrgGridRows([
        [EID_A, "0", "Active", "SDCMP", "004921", "Dining Assistant", "Smith", "John Smith"],
        [EID_B, "0", "Active", "SDCMP", "004921", "Dining Assistant", "Smith", "John Smith"],
      ]);
    },
  };
  await ensurePersonOrgViewAllExpanded(port, "results");
  const harness = pageHarness({
    outcomes: [{ kind: "grid", rows }],
    details: {
      0: detail(EID_A, "John Smith"),
      1: detail(EID_B, "John Smith"),
    },
  });
  const output = await searchPersonOrgWithPagePort(() => undefined, harness.port, {
    kind: "by-name",
    name: "Smith, John",
    keepNonHdh: true,
  });
  assert.equal(output.selection.status, "ambiguous");
}

export function classifyCriteriaBanner() {
  assert.deepEqual(
    classifyPersonOrgSearchOutcome({
      bannerVisible: true,
      detailVisible: false,
      gridVisible: true,
      bannerText: "4 results   -   Last Name \"Ezeunala\"   Name \"Chim\"",
    }),
    { kind: "grid" },
  );
  assert.deepEqual(
    classifyPersonOrgSearchOutcome({
      bannerVisible: false, detailVisible: false, gridVisible: true, bannerText: undefined,
    }),
    { kind: "grid" },
  );
  assert.deepEqual(
    classifyPersonOrgSearchOutcome({
      bannerVisible: true,
      detailVisible: false,
      gridVisible: false,
      bannerText: "No matching values were found",
    }),
    { kind: "not-found", marker: "No matching values were found" },
  );
  assert.deepEqual(
    classifyPersonOrgSearchOutcome({
      bannerVisible: false, detailVisible: true, gridVisible: false, bannerText: undefined,
    }),
    { kind: "detail" },
  );
}

export function rejectUnknownPageShapes() {
  assert.throws(
    () => classifyPersonOrgSearchOutcome({
      bannerVisible: true, detailVisible: false, gridVisible: false, bannerText: "4 results",
    }),
    /only "No matching values were found" means nobody matched/,
  );
  assert.throws(
    () => classifyPersonOrgSearchOutcome({
      bannerVisible: false, detailVisible: true, gridVisible: true, bannerText: undefined,
    }),
    /cannot be both/,
  );
  assert.throws(
    () => classifyPersonOrgSearchOutcome({
      bannerVisible: false, detailVisible: false, gridVisible: false, bannerText: undefined,
    }),
    /cannot say what the page is/,
  );
  assert.throws(
    () => classifyPersonOrgSearchOutcome({
      bannerVisible: true, detailVisible: false, gridVisible: false, bannerText: undefined,
    }),
    /rendered no text/,
  );
}
