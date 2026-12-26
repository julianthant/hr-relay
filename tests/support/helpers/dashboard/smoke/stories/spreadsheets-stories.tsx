import { createServedClock } from "../../../../../../src/dashboard/state/served-clock.js";
import type { Page } from "@playwright/test";
import { sheetsStoryServer, type SheetsStoryServerOptions } from "../../../../fixtures/dashboard/spreadsheets-story-fixtures.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { peopleRecordsFixture } from "../../../../fixtures/dashboard/daily-records-people-fixture.js";
import { dailyRecordsFixture, longNameRecordsFixture, RECORDS_FUTURE, RECORDS_STALE, RECORDS_UNREADABLE } from "../../../../fixtures/dashboard/daily-records-fixture.js";
import { SpreadsheetsHost } from "./spreadsheets-story-host.js";

interface Scene {
  readonly sample?: boolean;
  readonly narrow?: boolean;
  readonly server?: SheetsStoryServerOptions;
  readonly play?: (page: Page) => Promise<void>;
  readonly story?: Partial<Story>;
}

function scene(title: string, input: Scene = {}): Story {
  return { title, render: () => <SpreadsheetsHost server={sheetsStoryServer(input.server)} sample={input.sample} narrow={input.narrow} />, ready: 'ul[aria-label="Spreadsheets"]',
    ...(input.play === undefined ? {} : { play: input.play }), ...input.story };
}

const LINK = "https://relay-audit-fixture-two-1.sharepoint.com/sites/people/Roster.xlsx";
const SHEET = "Onboarding list.xlsx";
const TAGLESS = "Imported contacts.xlsx";
const click = (name: string | RegExp, role: "button" | "menuitem" | "menuitemradio" | "link" = "button") => async (page: Page): Promise<void> => {
  await page.getByRole(role, { name, exact: typeof name === "string" }).first().click();
};
const then = (...steps: readonly ((page: Page) => Promise<void>)[]) => async (page: Page): Promise<void> => { for (const step of steps) await step(page); };
const fill = (label: string, value: string) => async (page: Page): Promise<void> => { await page.getByLabel(label, { exact: true }).fill(value); };
const openRow = (name: string) => async (page: Page): Promise<void> => { await page.locator(`li[aria-label="${name}"]`).getByText(name, { exact: true }).first().click(); };
const backToLibrary = async (page: Page): Promise<void> => { await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button").first().click(); };
const still = async (page: Page): Promise<void> => {
  await page.mouse.move(1, 1);
  await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => undefined))));
};
const loaded = async (page: Page): Promise<void> => { await page.locator('ul[aria-label="Spreadsheets"]').waitFor(); };
const menu = (item: string, sheet = SHEET) => then(loaded, click(`Actions for ${sheet}`), click(item, "menuitem"));
const act = (item: string, ready: string, server: SheetsStoryServerOptions = {}, ...more: readonly ((page: Page) => Promise<void>)[]): Story =>
  scene(`${item} chosen from a row's menu`, { server, play: then(menu(item), ...more), story: { ready } });

type Catalog = "sample" | "loaded" | "loading" | "error" | "empty" | "no-match" | "tag-filter";
const CATALOG = {
  sample: scene("A read-only sample library", { sample: true }),
  loaded: scene("The library with spreadsheets"),
  loading: scene("The library being read", { server: { catalog: "never" }, story: { ready: 'text="Spreadsheets"', slowFetch: { region: '[aria-label="Loading spreadsheets"]' } } }),
  error: scene("The library could not be read", { server: { catalog: "fail" }, story: { ready: 'text="Could not load spreadsheets"' } }),
  empty: scene("A library with nothing in it", { server: { seed: "none" }, story: { ready: 'text="No spreadsheets yet"' } }),
  "no-match": scene("A search that matches nothing", { play: then(loaded, fill("Search spreadsheets", "zzz")), story: { ready: 'text="No spreadsheets match"' } }),
  "tag-filter": scene("The All tags filter open with its search", { play: then(loaded, click("Filter by tag")), story: { ready: 'input[aria-label="Find a tag"]' } }),
} satisfies Record<Catalog, Story>;

type Table = "Pinned" | "Spreadsheets";
const TABLE = {
  Pinned: scene("Pinned spreadsheets", { story: { ready: 'ul[aria-label="Pinned"]' } }),
  Spreadsheets: scene("Spreadsheets added here", { story: { ready: 'ul[aria-label="Spreadsheets"]' } }),
} satisfies Record<Table, Story>;

const pin = (sheet = SHEET) => then(loaded, click(`Pin ${sheet}`));
const tagMenu = (sheet = SHEET) => then(loaded, click(`Add a tag to ${sheet}`));
type Row = "pin" | "sync" | "link" | "clone" | "rename" | "tags" | "delete";
const ROW = {
  pin: scene("A spreadsheet pinned with its row pin", { play: pin(), story: { ready: 'ul[aria-label="Pinned"] >> text="Onboarding list.xlsx"' } }),
  sync: scene("Sync now chosen from a row's menu", { play: menu("Sync now", "Department roster.xlsx"), story: { ready: 'text=/Spreadsheet synced/' } }),
  link: act("Link to SharePoint…", 'role=dialog'),
  clone: act("Clone", 'role=dialog'),
  rename: act("Rename", 'role=dialog'),
  tags: scene("A row's tag menu", { play: tagMenu(), story: { ready: 'role=menu' } }),
  delete: act("Delete", 'role=dialog'),
} satisfies Record<Row, Story>;

type Outcome = "cloned" | "clone-refused" | "renamed" | "tagged" | "linked" | "deleted" | "refused" | "pending" | "sync-failed" | "synced";
const done = (...steps: readonly ((page: Page) => Promise<void>)[]) => then(...steps);
const OUTCOME = {
  cloned: scene("A clone added", { play: done(menu("Clone"), click("Clone", "button")), story: { ready: 'text="Spreadsheet cloned"' } }),
  "clone-refused": scene("A clone the library refused", { server: { add: "refused" }, play: done(menu("Clone"), click("Clone", "button"), still),
    story: { ready: 'text="The saved workbook was not found"' } }),
  renamed: scene("A spreadsheet renamed", { play: done(menu("Rename"), fill("Name", "Onboarding 2026.xlsx"), click("Rename")), story: { ready: 'text="Onboarding 2026.xlsx"' } }),
  tagged: scene("A tag created from a row's tag menu", { play: done(tagMenu(TAGLESS), fill("Find or create a tag", "Priority"), async page => { await page.getByLabel("Find or create a tag", { exact: true }).press("Enter"); }),
    story: { ready: `li[aria-label="${TAGLESS}"] >> text="Priority" >> visible=true` } }),
  linked: scene("A SharePoint link added", { play: done(menu("Link to SharePoint…"), fill("Workbook link", LINK), click("Link")), story: { ready: 'text="Spreadsheet linked"' } }),
  deleted: scene("A spreadsheet deleted", { play: done(menu("Delete"), click("Delete spreadsheet")), story: { ready: 'ul[aria-label="Spreadsheets"]' } }),
  refused: scene("A change the library refused", { server: { action: "refused" }, play: done(pin()), story: { ready: 'text=/Could not save the change/' } }),
  pending: scene("A change whose result is not yet known", { server: { action: "lost" }, play: done(pin()), story: { ready: 'text=/Save not confirmed/' } }),
  "sync-failed": scene("A sync the library could not finish", { server: { sync: "fail" }, play: done(menu("Retry sync", "Hiring tracker.xlsx")),
    story: { ready: "text=/Choose a supported workbook/" } }),
  synced: scene("A linked spreadsheet synced", { play: done(menu("Retry sync", "Hiring tracker.xlsx")), story: { ready: 'text=/Spreadsheet synced/' } }),
} satisfies Record<Outcome, Story>;

const openMenu = (name: string | RegExp) => async (page: Page): Promise<void> => {
  await page.getByRole("button", { name, exact: typeof name === "string" }).press("Enter");
};
const openWorksheets = async (page: Page): Promise<void> => page.getByRole("button", { name: "Worksheet", exact: true }).press("Enter");
const OPEN = (play = then(loaded, openRow(SHEET))): Pick<Scene, "play"> => ({ play });
type Detail = "keyboard" | "grid" | "sample" | "formulas" | "columns" | "opening" | "open-failed" | "mapping-menu"
  | "mapping-saved" | "mapping-failed" | "worksheets" | "worksheets-many" | "worksheets-narrow" | "copied" | "back";
const pickColumn = async (page: Page): Promise<void> => {
  await page.getByRole("button", { name: /column, not mapped/ }).first().click();
  await page.getByRole("menuitemradio").first().click();
};
const mapped = '[aria-label="Columns"] >> text="1 of 1"';
const DETAIL = {
  keyboard: scene("A range selected with the keyboard", { ...OPEN(then(loaded, openRow(SHEET), async page => {
    await page.getByRole("region", { name: "Worksheet cells" }).press("ArrowDown");
    await page.keyboard.press("Shift+ArrowRight");
  })), story: { ready: 'td[data-selected]:focus' } }),
  grid: scene("A spreadsheet opened", { ...OPEN(), story: { ready: '[aria-label="Preview"]' } }),
  sample: scene("A spreadsheet opened in a read-only sample", { sample: true, ...OPEN(), story: { ready: '[aria-label="Preview"]' } }),
  formulas: scene("A spreadsheet with formulas, open for reading", { server: { seed: "formulas" }, ...OPEN(), story: { ready: '[aria-label="Preview"]' } }),
  columns: scene("The columns of a read-only spreadsheet open over the sheet", { sample: true,
    ...OPEN(then(loaded, openRow(SHEET), click(/^Columns/))), story: { ready: '[role="dialog"][aria-label="Columns"] >> text="Employee ID"' } }),
  opening: scene("A spreadsheet being opened", { server: { open: "never" }, ...OPEN(), story: { ready: '[aria-label="Opening Onboarding list.xlsx"]', slowFetch: { region: '[aria-label="Opening Onboarding list.xlsx"]' } } }),
  "open-failed": scene("A spreadsheet that could not be opened", { server: { open: "fail" }, ...OPEN(), story: { ready: `text="Could not open this spreadsheet"` } }),
  "mapping-menu": scene("A field's column list open beside the grid", { ...OPEN(then(loaded, openRow("Imported contacts.xlsx"), click(/column, not mapped/))), story: { ready: 'role=menu' } }),
  "mapping-saved": scene("A column mapping saved", { ...OPEN(then(loaded, openRow("Imported contacts.xlsx"), pickColumn)), story: { ready: mapped } }),
  "mapping-failed": scene("A column mapping that did not save", { server: { save: "refused" }, ...OPEN(then(loaded, openRow("Imported contacts.xlsx"), pickColumn)), story: { ready: 'text="Columns not saved, go back to discard them"' } }),
  worksheets: scene("The worksheet list with matched counts", { ...OPEN(then(loaded, openRow(SHEET), openWorksheets)), story: { ready: "role=menu" } }),
  "worksheets-many": scene("A read-only spreadsheet with 20 worksheets", { sample: true, server: { seed: "many" },
    ...OPEN(), story: { ready: 'button[aria-label="Worksheet"]' } }),
  "worksheets-narrow": scene("The worksheet list of a read-only spreadsheet open over a narrow page", { sample: true, narrow: true,
    ...OPEN(then(loaded, openRow(SHEET), openWorksheets)), story: { ready: "role=menu" } }),
  copied: scene("One worksheet's columns used for all", { ...OPEN(then(loaded, openRow(SHEET), click("Use for all 3 worksheets"))), story: { ready: 'text="Columns copied"' } }),
  back: scene("Back to the library", { ...OPEN(then(loaded, openRow(SHEET), backToLibrary)), story: { ready: 'ul[aria-label="Spreadsheets"]' } }),
} satisfies Record<Detail, Story>;

type Import = "menu" | "draft" | "draft-without-ids" | "draft-discard" | "draft-tags" | "added" | "duplicate" | "pending" | "sharepoint-pending" | "sharepoint" | "sharepoint-refused";
const CSV = "Employee ID,Name\n10000001,\"Sample, Person 1\"\n10000002,\"Sample, Person 2\"\n";
const pickCsv = (csv: string) => then(loaded, async page => {
  await page.locator('input[type="file"]').first().setInputFiles({ name: "New hires.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
});
const pickFile = pickCsv(CSV);
const importSharePoint = (link: string) => then(loaded, click("Import"), click(/SharePoint link/, "menuitem"), fill("Workbook link", link), fill("Name", "Roster.xlsx"), click("Add"));
const addFile = then(pickFile, async page => { await page.locator('[aria-label="Preview"]').waitFor(); }, click("Add to library"), still);
const IMPORT = {
  menu: scene("The Import menu", { play: then(loaded, click("Import")), story: { ready: 'role=menu' } }),
  draft: scene("A picked file as a draft page", { play: pickFile, story: { ready: '[aria-label="Preview"]' } }),
  "draft-without-ids": scene("A picked file with rows that hold no usable employee ID", { play: pickCsv(CSV.replaceAll("1000000", "S")),
    story: { ready: 'text="2 rows without a usable employee ID"' } }),
  "draft-discard": scene("The question before an edited draft is discarded", { play: then(pickFile, fill("Name", "December hires"), click("Discard")), story: { ready: 'role=dialog' } }),
  "draft-tags": scene("A draft's tag menu", { play: then(pickFile, click("Add a tag to New hires")), story: { ready: 'role=menu' } }),
  added: scene("A draft added to the library", { play: addFile,
    story: { ready: 'text=/Spreadsheet imported/' } }),
  duplicate: scene("A name already in use", { server: { add: "duplicate" }, play: addFile, story: { ready: 'text="That name is already in use"' } }),
  pending: scene("A local import with no reply", { server: { add: "lost" }, play: addFile, story: { ready: 'text="Choose Add to library to check the save"' } }),
  "sharepoint-pending": scene("A SharePoint import with no reply", { server: { add: "lost" }, play: importSharePoint(LINK), story: { ready: 'text="Check the list before adding again"' } }),
  sharepoint: scene("A SharePoint workbook added", { play: importSharePoint(LINK), story: { ready: 'text=/Spreadsheet imported/' } }),
  "sharepoint-refused": scene("A SharePoint workbook the library refused", { server: { add: "refused" }, play: then(importSharePoint(LINK), still),
    story: { ready: "text=/Choose a supported workbook/" } }),
} satisfies Record<Import, Story>;

type RecordsState = "exporting" | "export-stale" | "export-unreadable" | "today-empty" | "period-empty"
  | "retrying" | "loading" | "loaded" | "light" | "empty" | "no-match" | "failed" | "unreadable" | "paged"
  | "stale" | "export-failed" | "future-date" | "long-names" | "people" | "row-open" | "search" | "search-none";

const PEOPLE_STATES: ReadonlySet<RecordsState> = new Set(["people", "row-open", "search", "search-none"]);

const searchRecords = (text: string) => async (page: Page): Promise<void> => {
  await page.getByRole("searchbox", { name: "Search records" }).fill(text);
};

const showRecords = async (page: Page): Promise<void> => {
  await page.getByRole("region", { name: "Daily records" }).waitFor();
};

const chooseFailed = async (page: Page): Promise<void> => {
  await click("All results Result")(page);
  await page.getByRole("menuitemradio", { name: "Failed" }).press("Enter");
};

const chooseWorkbook = async (page: Page): Promise<void> => {
  await page.getByText(/\d+ records? ·|Could not load records/).first().waitFor();
  await page.getByRole("button", { name: "All workflows Workflow" }).press("Enter");
  await page.getByRole("menuitemradio", { name: "Person Lookup" }).press("Enter");
};

function recordsResult(state: RecordsState, query: Parameters<typeof dailyRecordsFixture>[0]) {
  if (state === "long-names") return longNameRecordsFixture(query);
  if (PEOPLE_STATES.has(state)) return peopleRecordsFixture(query);
  if (state === "today-empty" || state === "period-empty") return dailyRecordsFixture(query, "no-match");
  const population = state === "empty" || (state === "no-match" && query.outcome === "failed") ? state : "records";
  const records = dailyRecordsFixture(query, population);
  return state === "future-date" ? { ...records, today: "2026-12-22" } : records;
}

function recordsScene(state: RecordsState, ready: string, advance?: (page: Page) => Promise<void>): Story {
  return {
    title: `Daily records · ${state}`,
    render: () => {
      const server = sheetsStoryServer();
      let reads = 0;
      return <SpreadsheetsHost records clock={createServedClock("2026-12-21T20:00:00Z")} theme={state === "light" ? "light" : undefined}
        server={{ ...server, client: { ...server.client, dailyRecords: async query => {
        reads += 1;
        if (state === "failed" || (state === "retrying" && reads === 2)) throw new Error("Synthetic records read refusal");
        if (state === "loading" || (state === "retrying" && reads > 2)) return new Promise<never>(() => {});
        if (state === "unreadable" && query.workflow !== undefined) throw RECORDS_UNREADABLE;
        if (state === "stale" && query.offset === 100) throw RECORDS_STALE;
        if (query.to > "2026-12-21") throw RECORDS_FUTURE;
        return recordsResult(state, query);
      }, exportDailyRecords: async () => {
        if (state === "exporting") return new Promise<never>(() => {});
        if (state === "export-stale") throw RECORDS_STALE;
        if (state === "export-unreadable") throw RECORDS_UNREADABLE;
        throw new Error("Synthetic download refusal");
      } } }} />;
    },
    play: advance === undefined ? showRecords : then(showRecords, advance, still),
    ready,
  };
}
const downloadRecords = then(chooseWorkbook, click("Export"), click("Excel (.xlsx)", "menuitem"));
const customDates = then(click(/ Dates$/u), click("Custom date", "menuitemradio"));
const RECORDS = {
  "today-empty": recordsScene("today-empty", 'text="No records today"'),
  "period-empty": recordsScene("period-empty", 'text="No records in this period"', then(click(/ Dates$/u), click("Last 7 days", "menuitemradio"))),
  retrying: { ...recordsScene("retrying", '[aria-label="Loading records"]', then(async page => {
    await page.locator('[aria-label="Daily record worksheet"]').waitFor();
  }, click(/ Dates$/u), click("Today", "menuitemradio"), click("Retry"))), slowFetch: { region: '[aria-label="Daily records"]' } },
  loading: { ...recordsScene("loading", '[aria-label="Loading records"]'), slowFetch: { region: '[aria-label="Daily records"]' } },
  loaded: recordsScene("loaded", '[aria-label="Daily record worksheet"]'),
  "long-names": recordsScene("long-names", '[aria-label="Daily record worksheet"]'),
  people: recordsScene("people", 'text="8 records · 6 people"'),
  "row-open": recordsScene("row-open", 'text="Employment record 0"', async page => {
    await page.getByRole("button", { name: /^Show evidence for Sample Avery Lin/u }).first().click();
  }),
  search: recordsScene("search", 'text="3 records · 2 people"', searchRecords("avery")),
  "search-none": recordsScene("search-none", 'text="No records found"', searchRecords("nobody")),
  light: recordsScene("light", '[aria-label="Daily record worksheet"]'),
  empty: recordsScene("empty", 'text="No records yet"'),
  "no-match": recordsScene("no-match", 'text="No records match these filters"', then(chooseWorkbook, chooseFailed)),
  "future-date": recordsScene("future-date", 'text="Choose dates through today (Pacific)"', async page => {
    await page.getByRole("button", { name: / Dates$/u }).click();
    await page.getByRole("menuitemradio", { name: "Custom date", exact: true }).click();
    await page.getByRole("button", { name: /^Choose end date/u }).click();
    await page.getByRole("button", { name: /December 22, 2026/ }).click();
  }),
  failed: recordsScene("failed", "text=/Could not load records/"),
  unreadable: recordsScene("unreadable", 'text="Could not read a run in Person Lookup"', chooseWorkbook),
  paged: recordsScene("paged", "text=/101–101 of 101/", click("Next")),
  stale: recordsScene("stale", 'text="Records changed"', click("Next")),
  exporting: recordsScene("exporting", 'text="Preparing download…"', downloadRecords),
  "export-stale": recordsScene("export-stale", 'text="Records changed"', downloadRecords),
  "export-unreadable": recordsScene("export-unreadable", 'text="Could not read a run in Person Lookup"', downloadRecords),
  "export-failed": recordsScene("export-failed", 'text="Could not download records"', downloadRecords),
} satisfies Record<RecordsState, Story>;

const lastRow = (page: Page) => page.locator("li[data-sheet]").last();
const setup = then(loaded, openRow(SHEET), click("Set up columns"));
const newer = then(loaded, openRow(SHEET), click("Employee ID column, Employee ID"), click(/^Notes/u, "menuitemradio"),
  click("Legal name column, Name"), click("None", "menuitemradio"), async page => {
    await page.evaluate(() => { window.dispatchEvent(new Event("later-edit")); });
  }, click("Reload columns"));
const interactions = {
  adding: scene("Adding a local spreadsheet", { server: { add: "running" }, play: addFile, story: { ready: 'input[aria-label="Name"][readonly]' } }),
  setup: scene("Set up missing columns", { play: then(loaded, openRow(SHEET)), server: { seed: "few", recovery: "setup" }, story: { ready: 'text="Set up columns"' } }),
  "setup-pending": scene("Setup with a missing reply", { play: setup, server: { seed: "few", recovery: "setup" }, story: { ready: 'text="Reload columns"' } }),
  "setup-recovery": scene("Setup after reloading a newer copy", { play: then(setup, click("Reload columns")),
    server: { seed: "few", recovery: "setup" }, story: { ready: 'text="Earlier column save not confirmed"' } }),
  retained: scene("Later edits after confirming the first save", { play: newer, server: { seed: "few", recovery: "retained" }, story: { ready: 'text="Unsaved column changes"' } }),
  newer: scene("A newer spreadsheet after a later edit", { play: newer, server: { seed: "few", recovery: "newer" }, story: { ready: 'text="Newer version available"' } }),
  "discard-newer": scene("Discard later edits", { play: then(newer, click("Open it")), server: { seed: "few", recovery: "newer" }, story: { ready: "role=dialog" } }),
  unavailable: scene("Library without an available connection", {
    story: { render: () => <SpreadsheetsHost server={sheetsStoryServer()} unavailable /> },
  }),
  single: scene("One workbook", { server: { seed: "few" } }),
  folded: scene("Long names and more workbooks", { server: { seed: "large" } }),
  expanded: scene("All workbooks", { server: { seed: "large" }, play: then(loaded, click("Show 3 more")) }),
  large: scene("A large worksheet", { server: { seed: "large" }, play: then(loaded, click("Show 3 more"), openRow(SHEET)), story: { ready: '[aria-label="Preview"]' } }),
  syncing: scene("Sync states and disabled Sync", { server: { seed: "sync" }, play: then(loaded, openMenu("Actions for New hires.xlsx")), story: { ready: "role=menu" } }),
  "sharepoint-empty": scene("Add disabled until a link and name are entered", {
    play: then(loaded, click("Import"), click(/SharePoint link/, "menuitem")), story: { ready: "role=dialog" },
  }),
  "mapping-pending": scene("A mapping save with no reply", {
    server: { beforeRequest: url => {
      if (url.pathname.endsWith("/save")) throw new TypeError("Save reply lost");
    } },
    play: then(loaded, openRow(TAGLESS), pickColumn), story: { ready: 'text="Reload columns"' },
  }),
  "last-focus": scene("Keyboard focus on the last workbook", { play: then(loaded, async page => {
    await page.keyboard.press("Tab");
    await lastRow(page).focus();
  }), story: { ready: "li[data-sheet]:focus" } }),
  hover: scene("Last workbook hovered", { play: then(loaded, async page => lastRow(page).hover()) }),
  actions: scene("Workbook actions", { play: then(loaded, openMenu(`Actions for ${SHEET}`)), story: { ready: "role=menu" } }),
  "pin-label": scene("Pin label", { play: then(loaded, async page => page.getByRole("button", { name: `Pin ${SHEET}` }).hover()), story: { ready: "role=tooltip" } }),
  "empty-search": scene("No worksheet rows match", { ...OPEN(then(loaded, openRow(SHEET), fill("Search this sheet", "nomatch"))), story: { ready: 'text="No rows match"' } }),
  "worksheet-filter": scene("Filtered worksheet list", { sample: true, server: { seed: "many" },
    ...OPEN(then(loaded, openRow(SHEET), openWorksheets, async page => {
      await page.getByRole("searchbox", { name: "Find a worksheet" }).press("2");
    })), story: { ready: 'role=menu >> text="Sheet20"' } }),
  "back-unsaved": scene("Back with unsaved column changes", { server: { save: "refused" },
    ...OPEN(then(loaded, openRow(TAGLESS), pickColumn, async page => {
      await page.locator("[data-column-save]").waitFor();
      await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button").press("Enter");
    })), story: { ready: "role=dialog" } }),
  "disabled-export": { ...RECORDS.empty, title: "Disabled Export label", ready: "role=tooltip",
    play: async (page: Page) => page.getByRole("group", { name: "No records yet" }).hover() },
  "record-focus": recordsScene("loaded", "tbody button:focus-visible", async page => {
    await page.keyboard.press("Tab");
    await page.locator("tbody button").first().focus();
  }),
  "record-hover": { ...RECORDS.people, play: async (page: Page) => page.locator("tbody tr").first().hover() },
  "record-identities": recordsScene("loaded", 'text="Identity restricted"', click(/not fully identified/u)),
  "record-month": recordsScene("loaded", 'text="November 2026"', then(customDates, click(/^Choose start date/u), click("Previous month"))),
  "record-formats": recordsScene("loaded", 'role=menuitem[name="Excel (.xlsx)"]', then(chooseWorkbook, click("Export"))),
  dates: recordsScene("loaded", "role=menu", openMenu(/ Dates$/u)),
  custom: recordsScene("loaded", 'button[aria-label^="Choose end date"]', customDates),
  workflows: recordsScene("loaded", "role=menu", openMenu("All workflows Workflow")),
  results: recordsScene("loaded", "role=menu", openMenu("All results Result")),
  export: recordsScene("loaded", "role=menu", openMenu("Export")),
} satisfies Record<string, Story>;

export const SPREADSHEETS_STORIES = defineSurface("spreadsheets", {
  interactions, catalog: CATALOG, table: TABLE, row: ROW, outcome: OUTCOME, detail: DETAIL, import: IMPORT, records: RECORDS,
});
