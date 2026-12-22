import type { Locator, Page } from "playwright";

type FixtureNode = Readonly<{
  text: string | null;
  attributes?: Readonly<Record<string, string>>;
  children?: Readonly<Record<string, readonly FixtureNode[]>>;
}>;

class FixtureLocator {
  readonly #nodes: readonly FixtureNode[];

  constructor(nodes: readonly FixtureNode[]) {
    this.#nodes = nodes;
  }

  async count(): Promise<number> {
    return this.#nodes.length;
  }

  nth(index: number): Locator {
    const node = this.#nodes[index];
    return new FixtureLocator(node === undefined ? [] : [node]) as unknown as Locator;
  }

  first(): Locator {
    return this.nth(0);
  }

  async waitFor(): Promise<void> {
    if (this.#nodes.length === 0) throw new Error("fixture locator did not resolve");
  }

  async textContent(): Promise<string | null> {
    const node = this.#nodes[0];
    if (node === undefined) throw new Error("fixture locator did not resolve");
    return node.text;
  }
  async isVisible(): Promise<boolean> {
    return this.#nodes.length === 1;
  }

  async allInnerTexts(): Promise<string[]> {
    return this.allTextContents();
  }

  async allTextContents(): Promise<string[]> {
    return this.#nodes.map(node => node.text ?? "");
  }

  async getAttribute(name: string): Promise<string | null> {
    const node = this.#nodes[0];
    if (node === undefined) throw new Error("fixture locator did not resolve");
    const value = node.attributes?.[name];
    return value === undefined ? null : value;
  }

  locator(selector: string): Locator {
    return new FixtureLocator(this.#nodes.flatMap((node) => node.children?.[selector] ?? [])) as unknown as Locator;
  }

  filter(options: Readonly<{ hasText?: string | RegExp }>): Locator {
    const expected = options.hasText;
    return new FixtureLocator(this.#nodes.filter((node) => {
      if (expected === undefined || node.text === null) return false;
      return typeof expected === "string" ? node.text.includes(expected) : expected.test(node.text);
    })) as unknown as Locator;
  }
}

type SearchFixtureRow = Readonly<{
  fullName: string;
  rawStage: string;
  recordId: string;
  cellCount?: number;
  linkCount?: number;
}>;

type RecordFixture = Readonly<{
  eid: string;
  firstName: string;
  lastName: string;
  firstDayOfService: string;
  dateSigned?: string;
  departmentHrRepName?: string;
}>;

type HistoryFixtureRow = readonly string[];

function textNode(text: string): FixtureNode {
  return { text };
}

function searchRowNode(row: SearchFixtureRow): FixtureNode {
  const values = [row.fullName, "6/1/2026", "", "", row.rawStage];
  const cellCount = row.cellCount ?? values.length;
  const cells = values.slice(0, cellCount).map(textNode);
  const href = `/hr/ONB_ViewOnboarding?id=${row.recordId}`;
  const links = Array.from({ length: row.linkCount ?? 1 }, () => ({
    text: row.fullName,
    attributes: { href },
  }));
  return {
    text: row.fullName,
    children: {
      ":scope > td": cells,
      ":scope > td:first-child a": links,
    },
  };
}

function recordFieldNodes(record: RecordFixture): readonly FixtureNode[] {
  const fields = new Map<string, string>([
    ["UCPath Employee ID", record.eid],
    ["Employee First Name", record.firstName],
    ["Employee Last Name", record.lastName],
    ["First Day of Service (Effective Date)", record.firstDayOfService],
    ["Department", "Housing"],
    ["Date Signed", record.dateSigned ?? "6/25/2026"],
  ]);
  if (record.departmentHrRepName !== undefined) fields.set("Department HR Rep Name", record.departmentHrRepName);
  return [...fields].map(([label, value]) => ({
    text: label,
    children: { "xpath=following-sibling::td[1]": [textNode(value)] },
  }));
}

function historyNodes(rows: readonly HistoryFixtureRow[], header: readonly string[] = ["Date", "Created By", "Field", "Old Value", "New Value"]): readonly FixtureNode[] {
  return [
    { text: "wrapper", children: { ":scope > td": [textNode("wrapper")], ":scope > th": [], ":scope > td table.detailList": [textNode("nested table")] } },
    {
      text: "header",
      children: {
        ":scope > td": [],
        ":scope > th": header.map(textNode),
        ":scope > td, :scope > th": header.map(textNode),
      },
    },
    ...rows.map((row) => ({
      text: row.join(" "),
      children: { ":scope > td": row.map(textNode), ":scope > th": [], ":scope > td, :scope > th": row.map(textNode) },
    })),
  ];
}

type PageInput = Readonly<{
  searches: Readonly<Record<string, readonly SearchFixtureRow[]>>;
  records: Readonly<Record<string, RecordFixture>>;
  histories?: Readonly<Record<string, readonly HistoryFixtureRow[]>>;
  historyHeader?: readonly string[];
  outerHistoryRows?: readonly HistoryFixtureRow[];
}>;

function pageLocator(input: PageInput, mode: string, key: string, selector: string) {
  if (mode === "search" && selector === "table tbody tr") {
    const rows = input.searches[key];
    if (rows === undefined) throw new Error(`fixture has no search response for ${key}`);
    const auxiliary: FixtureNode = {
      text: "search controls",
      children: {
        ":scope > td": [textNode("query"), textNode("controls")],
        ":scope > td:first-child a": [],
      },
    };
    return new FixtureLocator(rows.length === 0 ? [] : [auxiliary, ...rows.map(searchRowNode)]);
  }
  if (mode === "record" && selector === "th") {
    const record = input.records[key];
    if (record === undefined) throw new Error(`fixture has no record ${key}`);
    return new FixtureLocator(recordFieldNodes(record));
  }
  if (mode === "history" && (selector === "table.detailList tr" || selector === "table.detailList:not(:has(table.detailList))")) {
    const rows = input.histories?.[key];
    if (rows === undefined) throw new Error(`fixture has no history ${key}`);
    const nodes = historyNodes(rows, input.historyHeader);
    if (selector === "table.detailList tr") return new FixtureLocator([...nodes, ...historyNodes(input.outerHistoryRows ?? []).slice(2)]);
    return new FixtureLocator([{ text: "history", children: { ":scope > :is(tbody, thead, tfoot) > tr, :scope > tr": nodes.slice(1) } }]);
  }
  return new FixtureLocator([]);
}

export function fixturePage(input: PageInput): Page {
  let currentUrl = "https://act-crm.my.site.com/hr/ONB_HomePage";
  let mode: "home" | "search" | "record" | "history" = "home";
  let query = "";
  let recordId = "";
  const page = {
    async goto(rawUrl: string) {
      const url = new URL(rawUrl);
      currentUrl = url.href;
      if (url.pathname === "/hr/ONB_SearchOnboardings") {
        mode = "search";
        query = url.searchParams.get("q") ?? "";
      } else if (url.pathname === "/hr/ONB_ViewOnboarding") {
        mode = "record";
        recordId = url.searchParams.get("id") ?? "";
      } else if (url.pathname === "/hr/ONB_ShowOnboardingHistory") {
        mode = "history";
        recordId = url.searchParams.get("id") ?? "";
      }
      return null;
    },
    url() {
      return currentUrl;
    },
    getByRole(role: string, options: Readonly<{ name?: string }>) {
      if (role !== "heading" || mode !== "search") return new FixtureLocator([]);
      if (options.name === "Search Results") return new FixtureLocator([textNode("Search Results")]);
      const rows = input.searches[query];
      if (options.name === "No search results were found." && rows !== undefined && rows.length === 0) {
        return new FixtureLocator([textNode("No search results were found.")]);
      }
      return new FixtureLocator([]);
    },
    locator(selector: string) {
      return pageLocator(input, mode, mode === "search" ? query : recordId, selector);
    },
  };
  return page as unknown as Page;
}
