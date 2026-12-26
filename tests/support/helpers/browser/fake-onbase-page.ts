import { fakeCommitHandle, waitForFixturePageClose } from "./fake-commit-handle.js";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import type { Page } from "playwright";
import { ONBASE_DOCUMENT_NAME, ONBASE_DOCUMENT_TYPE } from "../../../../src/models/systems/onbase/import-document.js";

interface SavedOnbaseFixture { id: string; eid: string; bytes: Uint8Array; href?: string; name?: string }

type OnbaseOptions = { eid?: string; noMatch?: boolean; stalled?: boolean; blankDepartment?: boolean;
  saved?: SavedOnbaseFixture[]; incomplete?: boolean; lostClick?: boolean; queue?: number; foreignRoute?: boolean;
  filterSavedByEid?: boolean; ignoredFilter?: string; staleResults?: boolean; changeDuringDownload?: boolean; unreadablePdf?: boolean;
  partialPdf?: boolean; shortPdf?: boolean; truncatedPdf?: boolean; omitContentLength?: boolean; encodedPdf?: boolean };

function onbaseState(options: OnbaseOptions, getPage: () => Page) {
  const actions: string[] = [], fields = new Map<string, string>(), queued: { name: string; buffer: Buffer }[] = [];
  const saved = [...options.saved ?? []];
  for (let index = 0; index < (options.queue ?? 0); index++) queued.push({ name: `leftover-${index}.pdf`, buffer: Buffer.from("old page") });
  let mode = "retrieval", modal = false, searched = false, found = false;
  const headers = ["Document ID", "Document Type", "UCPath ID", "Document Name", "File"];
  function selectEmployee() {
    modal = false;
    for (const [name, value] of Object.entries({ "UCPath ID": options.eid ?? fields.get("lookup:UCPath ID"), "Last Name": "Example", "First Name": "Person",
      "Department Name": options.blankDepartment ? "" : "Example Department", "Department Code": "000001", "Vice Chancellor": "Example Division", "Vice Chancellor Code": "EX" })) fields.set(`form:${name}`, value ?? "");
  }
  function importDocument() {
    assert.equal(queued.length, 1);
    saved.push({ id: String(900001 + saved.length), eid: fields.get("form:UCPath ID") ?? "", bytes: queued[0]?.buffer ?? Buffer.alloc(0) });
    queued.length = 0;
    if (options.lostClick) throw new Error("import acknowledgement lost");
  }
  const visibleSaved = () => {
    const name = fields.get("form:Document Name")?.trim() ?? "";
    return saved.filter(row => (name === "" || (row.name ?? ONBASE_DOCUMENT_NAME) === name)
      && (!options.filterSavedByEid || row.eid === fields.get("form:UCPath ID")));
  };
  return { getPage, options, actions, fields, queued, saved, headers, visibleSaved,
    get mode() { return mode; },
    visible({ name, index, text }: LocatorQuery) {
      if (name === "Employee Lookup") return modal;
      if (name === "No matching records were found") return modal && found && options.noMatch === true;
      if (name === "Select Employee") return modal && found && !options.noMatch && !options.stalled;
      if (name === "status") return searched;
      if (name === "Remove") return index < queued.length;
      if (name === "row" && mode === "import") return queued.some(row => text.every(text => `Pending Import ${row.name}`.includes(text)));
      return true;
    },
    click({ name, scope, index }: LocatorQuery) {
      actions.push(`click:${name}`);
      if (name === "Import Document" || name === "Document Retrieval") {
        mode = name === "Import Document" ? "import" : "retrieval";
        searched = options.staleResults === true;
      }
      if (name === "Remove") queued.splice(index, 1);
      if (name === "Clear Keywords") for (const name of ["UCPath ID", "Last Name", "First Name", "Document Name", "Department Name", "Department Code", "Vice Chancellor", "Vice Chancellor Code"]) fields.delete(`form:${name}`);
      if (name === "Keyset Lookup") modal = true;
      if (name === "Find") { if (scope === "lookup") found = true; else searched = true; }
      if (name === "Select Employee") selectEmployee();
      if (name === "Import") importDocument();
    },
  };
}

class FixtureInput { constructor(readonly value: string) {} }

type OnbaseState = ReturnType<typeof onbaseState>;
type Location = { index?: number; text?: readonly string[]; enabledOnly?: boolean; alternative?: Locator | undefined };

class LocatorQuery {
  readonly index: number;
  readonly text: readonly string[];
  readonly enabledOnly: boolean;
  readonly alternative: Locator | undefined;

  constructor(readonly state: OnbaseState, readonly name: string, readonly scope = "page", location: Location = {}) {
    this.index = location.index ?? 0;
    this.text = location.text ?? [];
    this.enabledOnly = location.enabledOnly ?? false;
    this.alternative = location.alternative;
  }
  getByRole(role: string, input: { name?: string | RegExp } = {}) {
    return new Locator(this.state, input.name === undefined ? role : String(input.name), this.name === "row" ? `row:${this.index}` : this.scope, { index: this.index });
  }
  locator(selector: string) { return new Locator(this.state, selector === "option:checked" ? `selected:${this.name}` : selector, this.scope); }
  filter(input: { hasText?: string; has?: unknown }) {
    return new Locator(this.state, this.name, this.scope, { index: this.index, text: input.hasText === undefined ? this.text : [...this.text, input.hasText] });
  }
  nth(index: number): Locator {
    const { text, enabledOnly, alternative } = this;
    return new Locator(this.state, this.name, this.scope, { index, text, enabledOnly, alternative });
  }
  first() { return this.nth(0); }
  and(_other: Locator) { return new Locator(this.state, this.name, this.scope, { index: this.index, text: this.text, enabledOnly: true }); }
  or(other: Locator) { return new Locator(this.state, this.name, this.scope, { index: this.index, text: this.text, enabledOnly: this.enabledOnly, alternative: other }); }
  visible(): boolean {
    if (this.alternative !== undefined) return this.singleVisible() || this.alternative.visible();
    return this.singleVisible();
  }
  singleVisible() { return this.state.visible(this); }
  async waitFor(input: { state: string }) { assert.equal(this.visible(), input.state !== "hidden", `${this.name} did not become ${input.state}`); }
  async count() {
    const { queued, mode } = this.state;
    if (this.name === "Remove") return queued.length;
    if (this.name === "row") return mode === "import" ? queued.filter(row => this.text.every(text => `Pending Import ${row.name}`.includes(text))).length : this.state.visibleSaved().length;
    return this.visible() ? 1 : 0;
  }
  async isVisible() { return this.visible(); }
  async isEnabled() { return this.visible(); }
}

class Locator extends LocatorQuery {
  async inputValue() { return this.state.fields.get(`${this.scope}:${this.name}`) ?? ""; }
  async fill(value: string) {
    if (this.name !== this.state.options.ignoredFilter) this.state.fields.set(`${this.scope}:${this.name}`, value);
    this.state.actions.push(`fill:${this.scope}:${this.name}`);
  }
  async selectOption(input: { label: string }) {
    this.state.fields.set(`${this.scope}:${this.name}`, input.label);
    this.state.actions.push(`select:${input.label}`);
    return [input.label];
  }
  async click() { this.state.click(this); }
  async setInputFiles(file: { name: string; buffer: Buffer }) {
    this.state.queued.push(file);
    this.state.actions.push("upload");
  }
  page() { return this.state.getPage(); }
  async elementHandle() {
    if (this.name === "Import") return fakeCommitHandle(() => this.click());
    return Object.assign(new FixtureInput(await this.inputValue()), {
      ownerFrame: async () => ({
        waitForFunction: async (callback: (element: { value: string }) => boolean, element: { value: string }) => {
          this.state.actions.push(`wait:${this.scope}:${this.name}`);
          assert.equal(runInNewContext(`(${callback.toString()})(element)`, { HTMLInputElement: FixtureInput, element }), true);
        },
      }),
      dispose: async () => { this.state.actions.push(`dispose:${this.scope}:${this.name}`); },
    });
  }
  async innerText() { return `${this.state.visibleSaved().length + (this.state.options.incomplete ? 1 : 0)} documents found`; }
  async allTextContents() {
    if (this.name.startsWith("selected:")) {
      const selected = this.state.fields.get(`${this.scope}:${this.name.slice(9)}`);
      return selected === undefined ? [] : [selected];
    }
    if (this.name === "columnheader") return this.state.headers;
    const row = this.state.visibleSaved()[this.index];
    assert.ok(row);
    return [row.id, ONBASE_DOCUMENT_TYPE, row.eid, row.name ?? ONBASE_DOCUMENT_NAME, "Download"];
  }
  async getAttribute(name: string) {
    assert.equal(name, "href");
    const row = this.state.visibleSaved()[this.index];
    assert.ok(row);
    return row.href ?? `/251ids/download.pdf?id=${row.id}`;
  }
}

export function fakeOnbasePage(options: OnbaseOptions = {}) {
  const state = onbaseState(options, () => page);
  const { actions, fields, queued, saved } = state;
  const page: Page = {
    waitForEvent: waitForFixturePageClose,
    on() {},
    url: () => options.foreignRoute ? "https://example.test/NavPanel.aspx" : "https://ucsd.hylandcloud.com/251ids/NavPanel.aspx",
    getByRole: (_role: string, input: { name: string }) => new Locator(state, input.name),
    getByText: (text: string) => new Locator(state, text),
    locator: (text: string) => new Locator(state, text),
    frameLocator: (selector: string) => ({
      getByRole: (role: string, input?: { name: string }) => new Locator(state, input?.name ?? role, selector.includes("ReverseKeyset") ? "lookup" : selector.includes("frmViewer") ? "viewer" : "form"),
      locator: (text: string) => new Locator(state, text, "form"),
    }),
    async waitForFunction(callback: (element: { value: string }) => boolean, element: { value: string }) { assert.equal(runInNewContext(`(${callback.toString()})(element)`, { HTMLInputElement: class ParentInput {}, element }), true); },
    context: () => ({ request: { async get(href: string) {
      const id = new URL(href).searchParams.get("id"), row = saved.find(value => value.id === id); assert.ok(row); actions.push(`download:${id}`);
      if (options.changeDuringDownload) fields.set("form:UCPath ID", "10800001");
      const bytes = Buffer.from(row.bytes);
      const body = options.truncatedPdf ? bytes.subarray(0, Math.max(0, bytes.length - 6))
        : options.shortPdf ? bytes.subarray(0, Math.max(0, bytes.length - 4)) : bytes;
      const status = options.unreadablePdf ? 500 : options.partialPdf ? 206 : 200;
      const headers = { "content-type": "application/pdf",
        ...(options.omitContentLength || options.truncatedPdf ? {} : { "content-length": String(options.encodedPdf ? 12 : options.shortPdf ? bytes.length : body.length) }),
        ...(options.encodedPdf ? { "content-encoding": "gzip" } : {}) };
      return { ok: () => status >= 200 && status < 300, status: () => status, headers: () => headers,
        body: async () => body, dispose: async () => undefined };
    } } }),
  } as unknown as Page;
  return { page, actions, fields, queued, saved };
}
