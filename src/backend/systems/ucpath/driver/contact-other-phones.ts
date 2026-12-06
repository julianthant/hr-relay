import type { Page } from "playwright";
import { UcpathContactsWithOtherPhonesSchema, UcpathContactRefusedError } from "../../../../models/systems/ucpath/emergency-contacts.js";
import type { UcpathContactSet, UcpathEmergencyContactInput } from "../../../../models/systems/ucpath/emergency-contacts.js";
import { assertContactSubject } from "../../../../rules/ucpath/emergency-contact.js";
import { UCPATH_PENDING_CONTACT_RECIPES as contactRecipes } from "./ui-registry.js";

const recipes = Object.freeze({
  status: "pending-live-verification",
  tab: "Other Phone Numbers",
  panel: "#EMERGENCY_CONTACT2",
  contact: "EMERGENCY_CONTACT2_CONTACT$",
  counter: ".PSGRIDCOUNTER",
  row: '[id^="EMERGENCY_PHONE_ROW$"]',
  type: 'select[name="Phone Type"]',
  number: 'input[name="Phone"]',
  extension: 'input[name="Extension"]',
  displayedEid: contactRecipes.displayedEid,
  displayedName: contactRecipes.displayedName,
  name: contactRecipes.rowFields.name,
  relationship: contactRecipes.rowFields.relationship,
});

export async function readContactOtherPhones(
  page: Page,
  access: Readonly<{
    current: <T>(action: () => Promise<T>) => Promise<T>;
    press: (action: () => Promise<void>) => Promise<void>;
    settle: () => Promise<void>;
  }>,
  subject: Pick<UcpathEmergencyContactInput, "emplId" | "expectedName">,
  contacts: UcpathContactSet,
) {
  const { current, press, settle } = access;
  const saved = contacts.rows.filter(row => row.kind === "contact");
  if (contacts.observation !== "persisted") throw new UcpathContactRefusedError("contact-plan-refused");
  if (saved.length === 0) return UcpathContactsWithOtherPhonesSchema.parse(contacts);

  const panel = page.locator(recipes.panel).filter({ visible: true });
  await press(() => page.getByRole("link", { name: recipes.tab, exact: true }).click());
  await current(() => panel.waitFor({ state: "visible", timeout: 10_000 }));
  await settle();

  async function snapshot() {
    const section = await current(() => panel.evaluate((root, selectors) => {
      // Object methods keep tsx's name helper out of the browser callback.
      const read = {
        visible(this: void, element: Element): boolean {
          return element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
        },
        text(parent: Element, selector: string): string {
          const elements = [...parent.querySelectorAll(selector)].filter(read.visible);
          if (elements.length !== 1) throw new Error("Other Phone Numbers display is missing or ambiguous");
          return elements[0]?.textContent?.trim() ?? "";
        },
        input(row: Element, selector: string): string {
          const elements = [...row.querySelectorAll(selector)].filter(read.visible);
          const element = elements[0];
          if (elements.length !== 1 || !(element instanceof HTMLInputElement)) {
            throw new Error("Other Phone Numbers input is missing or ambiguous");
          }
          return element.value.trim();
        },
      };
      return {
        displayedEid: read.text(root, selectors.displayedEid), displayedName: read.text(root, selectors.displayedName),
        groups: [...root.querySelectorAll(`[id^="${selectors.contact}"]`)].filter(read.visible).map(group => {
          const suffix = group.id.slice(selectors.contact.length);
          const count = read.text(group, selectors.counter).match(/^(?:\d+\s*-\s*)?\d+\s+of\s+(\d+)$/iu);
          if (count?.[1] === undefined) throw new Error("Other Phone Numbers count is unreadable");
          const phoneRows = [...group.querySelectorAll(selectors.row)].filter(read.visible);
          if (new Set(phoneRows.map(row => row.id)).size !== phoneRows.length) {
            throw new Error("Other Phone Numbers rows are ambiguous");
          }
          return {
            id: group.id, suffix,
            name: read.text(group, `[id="${selectors.name}$${suffix}"]`),
            relationship: read.text(group, `[id="${selectors.relationship}$${suffix}"]`),
            total: Number(count[1]),
            phones: phoneRows.map(row => {
              const types = [...row.querySelectorAll(selectors.type)].filter(read.visible);
              const type = types[0];
              if (types.length !== 1 || !(type instanceof HTMLSelectElement) || type.selectedOptions.length !== 1) {
                throw new Error("Other Phone Numbers type is missing or ambiguous");
              }
              return { type: type.selectedOptions[0]?.label.trim() ?? "", number: read.input(row, selectors.number),
                extension: read.input(row, selectors.extension) || null };
            }),
          };
        }),
      };
    }, recipes));
    assertContactSubject({ ...section, pageStateId: contacts.pageStateId }, subject);
    if (section.groups.length !== saved.length) throw new UcpathContactRefusedError("contact-set-incomplete");
    for (const [index, group] of section.groups.entries()) {
      const row = saved[index];
      if (row === undefined || group.suffix !== String(row.rowIndex)
        || group.name !== row.effect.name || group.relationship !== row.effect.relationship) {
        throw new UcpathContactRefusedError("contact-set-changed");
      }
    }
    return section.groups;
  }

  let groups = await snapshot();
  const totals = groups.map(group => group.total);
  for (const index of groups.keys()) {
    const group = groups[index];
    if (group === undefined || group.phones.length >= group.total) continue;
    const scope = panel.locator(`[id="${group.id}"]`);
    const expand = scope.getByRole("link", { name: "View All", exact: true });
    if (await current(() => expand.count()) !== 1) throw new UcpathContactRefusedError("contact-set-incomplete");
    await press(() => expand.click());
    await settle();
    groups = await snapshot();
    if (groups.some((updated, row) => updated.total !== totals[row])) throw new UcpathContactRefusedError("contact-set-changed");
  }
  if (groups.some(group => group.phones.length !== group.total)) throw new UcpathContactRefusedError("contact-set-incomplete");

  const phonesByRow = new Map(groups.map(group => [Number(group.suffix), group.phones]));
  const parsed = UcpathContactsWithOtherPhonesSchema.safeParse({
    ...contacts,
    rows: contacts.rows.map(row => row.kind === "blank" ? row : {
      ...row, effect: { ...row.effect, otherPhones: phonesByRow.get(row.rowIndex) },
    }),
  });
  if (!parsed.success) throw new UcpathContactRefusedError("unreadable-contact-row", { cause: parsed.error });
  return parsed.data;
}
