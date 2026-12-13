import { clickWithMutationCapability } from "../../browser-shared/mutation-click.js";
import { assertContactSubject } from "../../../../rules/ucpath/emergency-contact.js";
import type { Locator, Page } from "playwright";
import type { Clock } from "../../../../rules/time/clock.js";
import { IsoInstantSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { UcpathContactAddressFieldsSchema, UcpathContactRefusedError } from "../../../../models/systems/ucpath/emergency-contacts.js";
import type { UcpathEmergencyContactInput } from "../../../../models/systems/ucpath/emergency-contacts.js";
import { UcpathContactPageSnapshotSchema } from "../../../../models/ui/ucpath-emergency-contact.js";
import type { UcpathContactPageSnapshot } from "../../../../models/ui/ucpath-emergency-contact.js";
import { createContactOperations, interpretContactPage, readContactSetWithPort } from "./contact-operation.js";
import { readContactOtherPhones } from "./contact-other-phones.js";
import type { UcpathContactPagePort } from "./contact-operation.js";
import { UCPATH_PENDING_CONTACT_RECIPES as recipes } from "./ui-registry.js";
import type { UcpathEmergencyContactDriver } from "../../../../models/ui/ucpath-emergency-contact.js";

function contactPageAccess(assertCurrent: () => void, page: Page) {
  async function current<T>(action: () => Promise<T>): Promise<T> {
    assertCurrent();
    try {
      const result = await action();
      assertCurrent();
      return result;
    } catch (cause) {
      assertCurrent();
      throw new UcpathContactRefusedError("unexpected-contact-page", { cause });
    }
  }
  async function press(action: () => Promise<void>): Promise<void> {
    await current(() => page.bringToFront());
    await current(action);
  }
  async function settle(): Promise<void> {
    await current(() => page.locator(recipes.busy).waitFor({ state: "hidden", timeout: 10_000 }));
    await current(() => page.waitForLoadState("networkidle", { timeout: 10_000 }));
  }

  return { current, press, settle };
}

function readContactGrid(r: typeof recipes) {
  const read = { text(selector: string): string {
    const elements = document.querySelectorAll(selector);
    if (elements.length !== 1) throw new Error("contact display is missing or ambiguous");
    return elements[0]?.textContent?.trim() ?? "";
  },
  field(key: keyof typeof r.rowFields, index: number): HTMLInputElement | HTMLSelectElement {
    const checkbox = key === "primary" || key === "sameAddressAsEmployee";
    const nodes = document.querySelectorAll(`[id="${r.rowFields[key]}$${String(index)}"]${checkbox ? '[type="checkbox"]' : ""}`);
    const element = nodes[0];
    if (nodes.length !== 1 || !(element instanceof HTMLInputElement || element instanceof HTMLSelectElement)) {
      throw new Error("contact row field is missing or ambiguous");
    }
    return element;
  },
  checked(key: "primary" | "sameAddressAsEmployee", index: number): boolean {
    const element = read.field(key, index);
    if (!(element instanceof HTMLInputElement) || element.type !== "checkbox") throw new Error("contact checkbox is unreadable");
    return element.checked;
  } };
  const counter = read.text(r.counter).match(/^(?:\d+\s*-\s*)?\d+\s+of\s+(\d+)$/iu);
  if (counter?.[1] === undefined) throw new Error("contact row count is unreadable");
  const toggles = [...document.querySelectorAll(r.viewToggle)].filter(node => /^View\s/iu.test(node.textContent?.trim() ?? ""));
  if (toggles.length > 1) throw new Error("contact view state is ambiguous");
  const toggle = toggles[0];
  const toggleText = toggle?.textContent?.trim();
  if (toggleText !== undefined && !/^View (?:All|\d+)$/iu.test(toggleText)) throw new Error("contact view state is unreadable");
  const canExpand = toggle instanceof HTMLAnchorElement && toggle.hasAttribute("href")
    && toggle.getAttribute("aria-disabled") !== "true" && toggleText?.toLowerCase() === "view all";
  return {
    displayedEid: read.text(r.displayedEid), displayedName: read.text(r.displayedName),
    view: canExpand ? "paged" as const : "all" as const,
    totalRows: Number(counter[1]),
    rows: [...document.querySelectorAll(r.names)].map((node) => {
      const index = Number(node.id.slice(node.id.lastIndexOf("$") + 1));
      if (!Number.isSafeInteger(index) || index < 0) throw new Error("contact index is unreadable");
      const relation = read.field("relationship", index);
      if (!(relation instanceof HTMLSelectElement) || relation.selectedOptions.length !== 1) throw new Error("contact relationship is unreadable");
      const name = read.field("name", index).value;
      const phone = read.field("phone", index).value;
      const label = relation.selectedOptions[0]?.label.trim() ?? "";
      return {
        rowIndex: index, name, phone,
        relationship: name.trim() === "" && phone.trim() === "" && label === "(Invalid Value)" ? "" : label,
        primary: read.checked("primary", index), sameAddressAsEmployee: read.checked("sameAddressAsEmployee", index),
      };
    }),
  };
}

function contactEditor(assertCurrent: () => void, page: Page, clock: Clock) {
  const access = contactPageAccess(assertCurrent, page);
  const { current } = access;
  const rowField = (key: keyof typeof recipes.rowFields, index: number): Locator =>
    page.locator(`[id="${recipes.rowFields[key]}$${String(index)}"]${key === "primary" || key === "sameAddressAsEmployee" ? '[type="checkbox"]' : ""}`);
  const addressField = (label: string): Locator => page.getByRole("textbox", { name: label, exact: true });
  const core = () => current(() => page.evaluate(readContactGrid, recipes));
  return { ...access, page, clock, core, rowField, addressField };
}

type Editor = ReturnType<typeof contactEditor>;
type ContactSubject = Pick<UcpathEmergencyContactInput, "emplId" | "expectedName">;

async function readAddress(editor: Editor, index: number) {
  const { page, rowField, addressField, current, press, settle } = editor;
  await press(() => rowField("editAddress", index).click());
  await current(() => addressField(recipes.addressFields[0][1]).waitFor({ state: "visible", timeout: 10_000 }));
  const values = await current(() => Promise.all(recipes.addressFields.map(async ([key, label]) => {
    return [key, (await addressField(label).inputValue()).trim() || null] as const;
  })));
  const country = await current(() => page.locator(recipes.countryDisplay).innerText());
  await press(() => page.getByRole("button", { name: "Cancel", exact: true }).click());
  await current(() => addressField(recipes.addressFields[0][1]).waitFor({ state: "hidden", timeout: 10_000 }));
  await settle();
  if (values.every(([, value]) => value === null) && country.trim() === "") return null;
  const address = UcpathContactAddressFieldsSchema.safeParse({ ...Object.fromEntries(values), country: country.trim() || null });
  if (!address.success) throw new UcpathContactRefusedError("unreadable-contact-row", { cause: address.error });
  return address.data;
}

function contactFields(editor: Editor, assertTarget: (index: number) => Promise<void>, stage: () => void):
  Pick<UcpathContactPagePort, "fillFields" | "fillName"> {
  const { page, rowField, addressField, current, press, settle } = editor;
  return {
    async fillFields(index, effect) {
      stage();
      await assertTarget(index);
      await press(() => rowField("primary", index).setChecked(effect.primary));
      await settle();
      await assertTarget(index);
      await current(() => rowField("relationship", index).selectOption({ label: effect.relationship }));
      await settle();
      await assertTarget(index);
      await press(() => rowField("sameAddressAsEmployee", index).setChecked(effect.address.kind === "same-as-employee"));
      await settle();
      await assertTarget(index);
      if (effect.address.kind === "explicit") {
        await press(() => rowField("editAddress", index).click());
        await current(() => addressField(recipes.addressFields[0][1]).waitFor({ state: "visible", timeout: 10_000 }));
        const country = await current(() => page.locator(recipes.countryDisplay).innerText());
        if ((country.trim() || null) !== effect.address.fields.country) {
          await press(() => page.getByRole("button", { name: "Cancel", exact: true }).click());
          await settle();
          throw new UcpathContactRefusedError("staged-effect-mismatch");
        }
        for (const [key, label] of recipes.addressFields) {
          const value = effect.address.fields[key];
          await current(() => addressField(label).fill(value ?? ""));
        }
        await press(() => page.getByRole("button", { name: "OK", exact: true }).click());
        await current(() => addressField(recipes.addressFields[0][1]).waitFor({ state: "hidden", timeout: 10_000 }));
        await settle();
      }
      await assertTarget(index);
      await current(() => rowField("phone", index).fill(effect.phone ?? ""));
    },
    async fillName(index, name) {
      await assertTarget(index);
      stage();
      await current(() => rowField("name", index).fill(name));
    },
  };
}

function contactRows(editor: Editor, subject: ContactSubject, snapshot: UcpathContactPagePort["snapshot"], stage: () => void):
  Pick<UcpathContactPagePort, "demotePrimary" | "viewAll" | "addBlankRow"> {
  const { page, rowField, core, press, settle } = editor;
  return {
    async demotePrimary(index, expected) {
      const before = interpretContactPage(await snapshot(), subject);
      const matches = before.rows.filter(row => row.kind === "contact" && canonicalJsonStringify(row.effect) === canonicalJsonStringify(expected));
      if (!expected.primary || matches.length !== 1 || matches[0]?.rowIndex !== index) throw new UcpathContactRefusedError("contact-set-changed");
      stage();
      await press(() => rowField("primary", index).setChecked(false));
      await settle();
    },
    async viewAll() {
      await press(() => page.locator(recipes.grid).getByRole("link", { name: "View All", exact: true }).click());
      await settle();
    },
    async addBlankRow() {
      stage();
      await press(() => page.getByRole("button", { name: /add a new row/iu }).click());
      await settle();
      if ((await core()).view === "paged") {
        await press(() => page.locator(recipes.grid).getByRole("link", { name: "View All", exact: true }).click());
        await settle();
      }
    },
  };
}

function contactPort(editor: Editor, subject: ContactSubject): UcpathContactPagePort {
  const { core, clock } = editor;
  let observation: UcpathContactPageSnapshot["observation"] = "persisted";
  let baseline: Awaited<ReturnType<typeof core>> | undefined;

  async function assertTarget(index: number): Promise<void> {
    const raw = await core();
    assertContactSubject({ ...raw, pageStateId: "ucpath.emergency-contact.editor-ready" }, subject);
    if (baseline === undefined || raw.view !== "all"
      || raw.rows.length !== raw.totalRows || raw.rows.some((row, i) => row.rowIndex !== i)
      || raw.rows[index]?.name.trim() !== ""
      || canonicalJsonStringify(raw.rows.filter(row => row.rowIndex !== index))
        !== canonicalJsonStringify(baseline.rows.filter(row => row.rowIndex !== index))) throw new UcpathContactRefusedError("contact-set-changed");
  }

  async function snapshot() {
    const before = await core();
    assertContactSubject({ ...before, pageStateId: "ucpath.emergency-contact.editor-ready" }, subject);
    const rows = [];
    for (const row of before.rows) {
      const address = await readAddress(editor, row.rowIndex);
      rows.push({ ...row, address });
    }
    if (canonicalJsonStringify(before) !== canonicalJsonStringify(await core())) {
      throw new UcpathContactRefusedError("contact-set-changed");
    }
    const parsed = UcpathContactPageSnapshotSchema.safeParse({
      ...before, rows, pageStateId: "ucpath.emergency-contact.editor-ready", observation, observedAt: clock.now().toISOString(),
    });
    if (!parsed.success) throw new UcpathContactRefusedError("unreadable-contact-row", { cause: parsed.error });
    baseline = before;
    return parsed.data;
  }
  const stage = () => { observation = "staged"; };
  return { snapshot, ...contactRows(editor, subject, snapshot, stage), ...contactFields(editor, assertTarget, stage) };
}

function openContactPage(assertCurrent: () => void, access: Editor) {
  const { page, current, press } = access;
  return async (input: ContactSubject) => {
    assertCurrent();
    const url = new URL(page.url());
    if (url.protocol !== "https:" || url.hostname !== "ucphrprdpub.universityofcalifornia.edu") {
      throw new UcpathContactRefusedError("unexpected-contact-page");
    }
    await current(() => page.goto(new URL(recipes.path, url.origin).href, { waitUntil: "domcontentloaded" }));
    await current(() => page.locator(recipes.searchEid).fill(input.emplId));
    await press(() => page.getByRole("button", { name: "Search", exact: true }).click());
    await current(() => page.locator(recipes.displayedEid).waitFor({ state: "visible", timeout: 10_000 }));
    return contactPort(access, input);
  };
}

export function createUcpathContactOperations(assertCurrent: () => void, page: Page, clock: Clock): UcpathEmergencyContactDriver {
  const access = contactEditor(assertCurrent, page, clock);
  const { current } = access;
  const open = openContactPage(assertCurrent, access);
  const operations = createContactOperations(open, {
    async save(capability) {
      const save = page.locator(recipes.save).filter({ visible: true });
      if (await current(() => save.count()) !== 1) throw new UcpathContactRefusedError("unexpected-contact-page");
      const editor = new URL(page.url());
      const answered = page.waitForEvent("requestfinished", {
        timeout: 10_000,
        predicate: (request) => {
          if (request.method() !== "POST") return false;
          const url = new URL(request.url());
          if (url.origin !== editor.origin || url.pathname !== editor.pathname) return false;
          const postData = request.postData();
          if (postData === null) return false;
          const actions = new URLSearchParams(postData).getAll("ICAction");
          return actions.length === 1 && actions[0] === "#ICSave"
            && request.serviceWorker() === null && request.frame() === page.mainFrame();
        },
      }).then(request => ({ request }), (error: unknown) => ({ error }));
      await current(() => clickWithMutationCapability(capability, save));
      await current(async () => {
        const answer = await answered;
        if ("error" in answer) throw answer.error;
        const response = await answer.request.response();
        if (response === null) throw new Error("UCPath contact Save response is missing");
        if (!response.ok()) throw new Error(`UCPath contact Save returned HTTP ${String(response.status())}`);
      });
      await current(() => page.locator(recipes.busy).waitFor({ state: "hidden", timeout: 10_000 }));
    },
    async readPersisted(subject) {
      return readContactSetWithPort(await open(subject), subject);
    },
  });
  return {
    ...operations,
    async readContactsWithOtherPhones(input) {
      const contacts = await operations.readEmergencyContacts(input);
      const result = await readContactOtherPhones(page, access, input, contacts);
      return { ...result, observedAt: IsoInstantSchema.parse(clock.now().toISOString()) };
    },
  };
}
