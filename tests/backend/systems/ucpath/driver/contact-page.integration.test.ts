import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
import { FingerprintSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { planEmergencyContact, contactEffect } from "../../../../../src/rules/ucpath/emergency-contact.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import type { Page } from "playwright";
import { describe, it } from "vitest";
import fixture from "../../../../support/fixtures/ui/ucpath/emergency-contact.fixture.json";
import { createUcpathPersonOrgDriver } from "../../../../../src/backend/systems/ucpath/driver/interpreter.js";
import { UcpathEmergencyContactInputSchema, UcpathContactRefusedError } from "../../../../../src/models/systems/ucpath/emergency-contacts.js";
import { UCPATH_CONTACT_DISPLAYED_NAME, UcpathContactPageSnapshotSchema } from "../../../../../src/models/ui/ucpath-emergency-contact.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { UCPATH_PENDING_CONTACT_RECIPES as recipes } from "../../../../../src/backend/systems/ucpath/driver/ui-registry.js";

const input = UcpathEmergencyContactInputSchema.parse(fixture.input);
assert.ok(input.contact.address.kind === "explicit");
input.contact.address.fields.country = "United States";
const backgroundStyle = `<style id="fixture-background">
  @keyframes fixture-background { to { transform: translateX(600px); } }
  button, a, input[type=checkbox] { animation: fixture-background 10s linear infinite; }
</style>`;
const template = readFileSync(new URL("../../../../support/fixtures/ui/ucpath/emergency-contact.html", import.meta.url), "utf8");

async function browserFixture(options: {
  foreign?: boolean; changeProtected?: boolean; loseName?: boolean; insert?: boolean;
  address?: boolean; disabledViewAll?: boolean; totalRows?: number; saveResponse?: "persist" | "ignore";
  backgroundOnSave?: boolean; savePost?: "different-action" | "http-error";
  otherPhones?: readonly (readonly { type: string; number: string; extension: string | null }[])[];
  incompletePhones?: boolean; otherPhoneEid?: string; backgroundTab?: boolean; backgroundOnSearchFill?: boolean;
} = {}) {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const tab = backgroundTab(page, options.backgroundTab === true);
  const data = { ...structuredClone(fixture), page: UcpathContactPageSnapshotSchema.parse(fixture.page) };
  if (options.foreign) data.page.displayedEid = "10000002";
  if (options.insert) data.page.rows = data.page.rows.slice(0, 1);
  if (options.address) data.page.rows[0].address = structuredClone(data.savedRow.address);
  if ((options.otherPhones?.length ?? 0) > 1) data.page.rows[1] = UcpathContactPageSnapshotSchema.shape.rows.element.parse(data.savedRow);
  const body = template.replace("__FIXTURE__", JSON.stringify({ ...data, ...options }));
  const backgrounded = body.replace("<body>", `<body>${backgroundStyle}`);
  const hiddenOnFill = body.replace("<body>", `<body><script>
    document.addEventListener("input", (event) => {
      if (event.target instanceof HTMLElement && event.target.matches(${JSON.stringify(recipes.searchEid)})) {
        document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(backgroundStyle)});
      }
    });
  </script>`);
  const navigations: string[] = [];
  const backgroundRequests: string[] = [];
  await page.route("**/*", route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === "/fixture-save-background") {
      backgroundRequests.push(pathname);
      return;
    }
    if (request.method() === "POST") {
      const reply = options.backgroundOnSave
        ? body.replace("</body>", '<script>void fetch("/fixture-save-background");</script></body>')
        : body;
      return route.fulfill({ contentType: "text/html", body: reply, status: options.savePost === "http-error" ? 503 : 200 });
    }
    navigations.push(pathname);
    const served = tab.isBackgrounded() ? backgrounded : options.backgroundOnSearchFill ? hiddenOnFill : body;
    return route.fulfill({ contentType: "text/html", body: served });
  });
  await page.goto("https://ucphrprdpub.universityofcalifornia.edu/");
  let active = true;
  const clock = manualClock(new Date("2026-11-02T12:00:00.000Z"));
  const driver = createUcpathPersonOrgDriver(() => { if (!active) throw new Error("owner-revoked"); }, page,
    { ...clock, now: () => { clock.advanceWall(1); return clock.now(); } });
  return { browser, page, driver, navigations, backgroundRequests, clock, tab, revoke: () => { active = false; } };
}

function backgroundTab(page: Page, hidden: boolean) {
  let backgrounded = hidden;
  const bringToFront = page.bringToFront.bind(page);
  Reflect.set(page, "bringToFront", async () => {
    await bringToFront();
    backgrounded = false;
    await page.evaluate(() => { document.getElementById("fixture-background")?.remove(); });
  });
  return {
    isBackgrounded: () => backgrounded,
    sendToBack: () => { backgrounded = true; },
  };
}

describe("Check in UCPath contact phone read on a synthetic browser page", () => {
  const mobile = { type: "Mobile", number: "202-555-0101", extension: null };
  const work = { type: "Work", number: "+44 20 7946 0958", extension: "12" };
  const home = { type: "Home", number: "202-555-0102", extension: null };

  it.each([
    { otherPhones: [[], [home]], expanded: [] },
    { otherPhones: [[mobile], [work, home]], expanded: ["other-phones-view-all:1"] },
  ])("reads all additional numbers against the correct persisted contact", async ({ otherPhones, expanded }) => {
    const h = await browserFixture({ otherPhones });
    try {
      const before = await h.driver.readEmergencyContacts(input);
      const result = await h.driver.readContactsWithOtherPhones(input);
      assert.deepEqual(result.rows.flatMap(row => row.kind === "contact" ? [row.effect.otherPhones] : []), otherPhones);
      assert.deepEqual(result.rows.map(row => {
        if (row.kind === "blank") return row;
        const { otherPhones: _, ...effect } = row.effect;
        return { ...row, effect };
      }), before.rows);
      const observed = await events(h.page);
      assert.equal(observed.saves, 0);
      assert.deepEqual(observed.actions.filter(action => action.startsWith("other-")), ["other-phone-numbers", ...expanded]);
    } finally { await h.browser.close(); }
  });

  it.each([
    { incompletePhones: true, code: "contact-set-incomplete" },
    { otherPhoneEid: "10000002", code: "contact-subject-mismatch" },
  ])("refuses additional phone data without a complete subject-bound read", async ({ code, ...options }) => {
    const h = await browserFixture({ otherPhones: [[mobile, work]], ...options });
    try {
      await assert.rejects(h.driver.readContactsWithOtherPhones(input), (error: unknown) =>
        error instanceof UcpathContactRefusedError && error.code === code);
      assert.equal((await events(h.page)).saves, 0);
    } finally { await h.browser.close(); }
  });
});

async function events(page: Awaited<ReturnType<typeof browserFixture>>["page"]) {
  return page.evaluate(() => {
    const state = Reflect.get(window, "contactFixtureState") as { saves: number; actions: string[] };
    return { saves: state.saves, actions: state.actions };
  });
}

describe("production UCPath contact driver on a synthetic browser page", () => {
  it("brings a background UCPath tab to the front before each contact read and staging", async () => {
    const h = await browserFixture({ backgroundTab: true });
    try {
      h.page.setDefaultTimeout(3_000);
      const before = await h.driver.readEmergencyContacts(input);
      assert.equal(before.observation, "persisted");
      h.tab.sendToBack();
      const staged = await h.driver.stageEmergencyContact(input, planEmergencyContact(before, contactEffect(input)));
      assert.equal(staged.observation, "staged");
      assert.equal((await events(h.page)).saves, 0);
    } finally { await h.browser.close(); }
  });

  it("reads contacts when another tab takes the foreground after entry and before Search", async () => {
    const h = await browserFixture({ backgroundOnSearchFill: true });
    try {
      h.page.setDefaultTimeout(3_000);
      const read = await h.driver.readEmergencyContacts(input);
      assert.equal(read.observation, "persisted");
      assert.equal(await h.page.locator("#fixture-background").count(), 0);
      assert.equal((await events(h.page)).saves, 0);
    } finally { await h.browser.close(); }
  });

  it("reads the captured one-row structure with a begins-with search label, ID-less counter and disabled View All", async () => {
    const h = await browserFixture({ insert: true, address: true });
    try {
      assert.equal(await h.page.getByRole("textbox", { name: "Empl ID", exact: true }).count(), 0);
      assert.equal(await h.page.getByRole("textbox", { name: "Empl ID begins with", exact: true }).count(), 1);
      const before = await h.driver.readEmergencyContacts(input);
      assert.equal(before.rowCount, 1);
      assert.equal(before.viewAll, "already-complete");
      const row = before.rows[0];
      assert.ok(row?.kind === "contact" && row.effect.address.kind === "explicit");
      assert.deepEqual(row.effect.address.fields, fixture.savedRow.address);
      assert.equal(await h.page.locator('[id="$ICField2$hrow$0"], [id="$ICField2$hviewall$0"]').count(), 0);
      assert.equal(await h.page.locator('[id="$ICField2$scrolli$0"] span.PSGRIDCOUNTER').innerText(), "1 of 1");
      assert.equal(await h.page.getByRole("link", { name: "View All", exact: true }).count(), 0);
      assert.equal(await h.page.locator(recipes.readOnlyControls.samePhoneAsEmployee).isChecked(), fixture.readOnlyControls.samePhoneAsEmployee);
      const observed = await events(h.page);
      assert.deepEqual(observed, { saves: 0, actions: ["address:0"] });
      await h.page.locator('[id="DERIVED_ADDR_UPDATE_ADDRESS$0"]').click();
      assert.equal(await h.page.getByRole("textbox", { name: "Country", exact: true }).count(), 0);
      assert.equal(await h.page.locator('span[id^="DERIVED_ADDRESS_COUNTRY$"]').innerText(), fixture.savedRow.address.country);
      assert.equal(await h.page.locator(recipes.readOnlyControls.address3).inputValue(), fixture.readOnlyControls.address3);
      assert.equal(await h.page.locator(recipes.readOnlyControls.county).inputValue(), fixture.readOnlyControls.county);
      await h.page.getByRole("button", { name: "Cancel", exact: true }).click();
    } finally { await h.browser.close(); }
  });

  it("refuses an incomplete set when View All is disabled", async () => {
    const h = await browserFixture({ insert: true, disabledViewAll: true, totalRows: 2 });
    try {
      await assert.rejects(h.driver.readEmergencyContacts(input), (error: unknown) =>
        error instanceof UcpathContactRefusedError && error.code === "contact-set-incomplete");
      assert.deepEqual(await events(h.page), { saves: 0, actions: ["address:0"] });
    } finally { await h.browser.close(); }
  });

  it("refuses a different requested Country without filling the display or accepting the address panel", async () => {
    const h = await browserFixture();
    try {
      const requested = UcpathEmergencyContactInputSchema.parse(fixture.input);
      const before = await h.driver.readEmergencyContacts(requested);
      await assert.rejects(h.driver.stageEmergencyContact(requested, planEmergencyContact(before, contactEffect(requested))),
        (error: unknown) => error instanceof UcpathContactRefusedError && error.code === "staged-effect-mismatch");
      const observed = await events(h.page);
      assert.equal(observed.saves, 0);
      assert.ok(!observed.actions.some(action => /^(address-ok|name|address3|county|same-phone):/u.test(action)));
      assert.equal(await h.page.getByRole("textbox", { name: "Address 1", exact: true }).count(), 0);
    } finally { await h.browser.close(); }
  });

  it("enters by employee search and reloads persisted contacts for two same-person primary previews", async () => {
    const h = await browserFixture(), primary = { ...input, contact: { ...input.contact, primary: true } };
    try {
      for (let preview = 0; preview < 2; preview++) {
        const before = await h.driver.readEmergencyContacts(primary);
        assert.equal(before.observation, "persisted");
        assert.equal(before.rows.filter(row => row.kind === "contact").length, 1);
        const plan = planEmergencyContact(before, contactEffect(primary));
        const staged = await h.driver.stageEmergencyContact(primary, plan);
        assert.equal(staged.observation, "staged");
        assert.deepEqual(staged.rows.map(row => row.kind === "contact" ? row.effect.primary : null), [false, true]);
        assert.equal((await events(h.page)).saves, 0);
        const searches = await h.page.evaluate(() => {
          const state: unknown = Reflect.get(window, "contactFixtureState");
          if (typeof state !== "object" || state === null) throw new Error("contact-fixture-state-missing");
          const searches: unknown = Reflect.get(state, "searches");
          return searches;
        });
        assert.deepEqual(searches, [input.emplId]);
      }
      assert.equal(h.navigations.length, 5);
      assert.ok(h.navigations.slice(1).every(path => path.includes("EMERGENCY_CONTACT")));
    } finally { await h.browser.close(); }
  });
  for (const insert of [false, true]) {
    it(`stages the exact complete contact effect with ${insert ? "inserted" : "reused blank"} row and no Save`, async () => {
      const h = await browserFixture({ insert });
      try {
        const before = await h.driver.readEmergencyContacts(input);
        assert.equal(before.viewAll, insert ? "already-complete" : "expanded");
        assert.equal(before.displayedName, input.expectedName);
        const staged = await h.driver.stageEmergencyContact(input, planEmergencyContact(before, contactEffect(input)));
        assert.equal(staged.observation, "staged");
        assert.equal(staged.rows.filter(row => row.kind === "contact").length, 2);
        assert.equal(await h.driver.read(UCPATH_CONTACT_DISPLAYED_NAME), input.expectedName);
        const observed = await events(h.page);
        assert.equal(observed.saves, 0);
        assert.ok(!observed.actions.some(action => /^(address3|county|same-phone|disabled-view-all):/u.test(action)));
        assert.equal(observed.actions.includes("add-row"), insert);
        const target = insert ? 0 : 1;
        const row = staged.rows[target];
        assert.ok(row?.kind === "contact");
        assert.equal(row.effect.name, input.contact.name);
        assert.deepEqual(row.effect.address, input.contact.address);
        const mutations = observed.actions.filter(action => /^(primary|relationship|sameAddressAsEmployee|phone|name|address-ok):/u.test(action));
        assert.equal(mutations.at(-1), `name:${target}`);
      } finally { await h.browser.close(); }
    });
  }

  it("refuses independently observed foreign identity before contact address reads or filling", async () => {
    const h = await browserFixture({ foreign: true });
    try {
      await assert.rejects(h.driver.readEmergencyContacts(input), (error: unknown) => error instanceof UcpathContactRefusedError && error.code === "contact-subject-mismatch");
      assert.deepEqual(await events(h.page), { saves: 0, actions: [] });
    } finally { await h.browser.close(); }
  });

  for (const options of [{ changeProtected: true }, { loseName: true }]) {
    it(`refuses a ${"loseName" in options ? "lost name" : "changed protected primary"} without saving`, async () => {
      const h = await browserFixture(options);
      try {
        const before = await h.driver.readEmergencyContacts(input);
        await assert.rejects(h.driver.stageEmergencyContact(input, planEmergencyContact(before, contactEffect(input))), UcpathContactRefusedError);
        assert.equal((await events(h.page)).saves, 0);
      } finally { await h.browser.close(); }
    });
  }

  it("checks current ownership before navigation", async () => {
    const h = await browserFixture();
    try {
      h.revoke();
      await assert.rejects(h.driver.readEmergencyContacts(input), /owner-revoked/u);
      assert.deepEqual(await events(h.page), { saves: 0, actions: [] });
    } finally { await h.browser.close(); }
  });

  it("dispatches no Search when ownership is revoked while the tab is being activated", async () => {
    const h = await browserFixture();
    try {
      const bringToFront = h.page.bringToFront.bind(h.page);
      Reflect.set(h.page, "bringToFront", async () => {
        h.revoke();
        await bringToFront();
      });
      await assert.rejects(h.driver.readEmergencyContacts(input), /owner-revoked/u);
      const searches = await h.page.evaluate(() => (Reflect.get(window, "contactFixtureState") as { searches: string[] }).searches);
      assert.deepEqual(searches, []);
      assert.deepEqual(await events(h.page), { saves: 0, actions: [] });
    } finally { await h.browser.close(); }
  });
});

const capability = () => mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => 30_000);

it("clicks the visible Save once and verifies persisted contacts while unrelated traffic is still pending", async () => {
  const h = await browserFixture({ saveResponse: "persist", backgroundOnSave: true });
  try {
    const before = await h.driver.readEmergencyContacts(input);
    const plan = planEmergencyContact(before, contactEffect(input));
    await h.driver.stageEmergencyContact(input, plan);
    await h.page.evaluate(() => {
      const duplicate = document.createElement("input");
      duplicate.id = "#ICSave"; duplicate.hidden = true;
      document.body.append(duplicate);
    });
    h.clock.advanceWall(1);
    const saved = await h.driver.saveEmergencyContact({ ...input, plan }, capability());
    assert.deepEqual(h.backgroundRequests, ["/fixture-save-background"]);
    assert.equal(saved.observation, "persisted");
    assert.deepEqual(saved.rows.filter(row => row.kind === "contact").map(row => row.effect.name), ["Taylor Sample", input.contact.name]);
    assert.equal((await events(h.page)).saves, 1);
    assert.equal(h.navigations.length, 4, "initial page, read, prepare, independent reopen");
    assert.deepEqual(await h.page.evaluate(() => {
      const state: unknown = Reflect.get(window, "contactFixtureState");
      if (typeof state !== "object" || state === null) throw new Error("contact-fixture-state-missing");
      const searches: unknown = Reflect.get(state, "searches");
      return searches;
    }), [input.emplId]);
    assert.ok((await events(h.page)).actions.includes("view-all"), "the persisted read expands the full set again");
    await assert.rejects(h.driver.saveEmergencyContact({ ...input, plan }, capability()), /contact-plan-refused/u);
    assert.equal((await events(h.page)).saves, 1);
  } finally { await h.browser.close(); }
});

for (const mutation of ["missing", "hidden", "duplicate", "foreign-eid", "foreign-name"] as const) {
  it(`refuses ${mutation} at Save with zero clicks`, async () => {
    const h = await browserFixture({ saveResponse: "persist" });
    try {
      const before = await h.driver.readEmergencyContacts(input);
      const plan = planEmergencyContact(before, contactEffect(input));
      await h.driver.stageEmergencyContact(input, plan);
      await h.page.evaluate(mode => {
        const save = document.querySelector('[id="#ICSave"]');
        if (!(save instanceof HTMLInputElement)) throw new Error("fixture-save-missing");
        if (mode === "missing") save.remove();
        if (mode === "hidden") save.hidden = true;
        if (mode === "duplicate") save.after(save.cloneNode());
        const identity = document.querySelector(mode === "foreign-eid" ? "#PERSON_NPC_VW_EMPLID" : "#PERSON_NAME_NAME");
        if (mode.startsWith("foreign")) {
          if (identity === null) throw new Error("fixture-person-missing");
          identity.textContent = mode === "foreign-eid" ? "10000002" : "Another Person";
        }
      }, mutation);
      await assert.rejects(h.driver.saveEmergencyContact({ ...input, plan }, capability()), UcpathContactRefusedError);
      assert.equal((await events(h.page)).saves, 0);
    } finally { await h.browser.close(); }
  });
}

it("rejects unchanged persisted contacts after a click instead of treating the staged DOM as saved", async () => {
  const h = await browserFixture({ saveResponse: "ignore" });
  try {
    const before = await h.driver.readEmergencyContacts(input);
    const plan = planEmergencyContact(before, contactEffect(input));
    await h.driver.stageEmergencyContact(input, plan);
    h.clock.advanceWall(1);
    await assert.rejects(h.driver.saveEmergencyContact({ ...input, plan }, capability()), /saved-effect-mismatch/u);
    assert.equal(h.navigations.length, 4);
    assert.equal((await events(h.page)).saves, 1);
    await assert.rejects(h.driver.saveEmergencyContact({ ...input, plan }, capability()), /contact-plan-refused/u);
    assert.equal((await events(h.page)).saves, 1);
  } finally { await h.browser.close(); }
});

for (const [savePost, diagnostic] of [["different-action", /Timeout/u], ["http-error", /HTTP 503/u]] as const) {
  it(`consumes the prepared attempt after a ${savePost} response with one click and no reopen or retry`, async () => {
    const h = await browserFixture({ saveResponse: "persist", savePost });
    try {
      const before = await h.driver.readEmergencyContacts(input);
      const plan = planEmergencyContact(before, contactEffect(input));
      await h.driver.stageEmergencyContact(input, plan);
      h.clock.advanceWall(1);
      await assert.rejects(h.driver.saveEmergencyContact({ ...input, plan }, capability()), (error: unknown) =>
        error instanceof UcpathContactRefusedError && error.cause instanceof Error && diagnostic.test(error.cause.message));
      assert.equal((await events(h.page)).saves, 1);
      assert.equal(h.navigations.length, 3);
      await assert.rejects(h.driver.saveEmergencyContact({ ...input, plan }, capability()), /contact-plan-refused/u);
      assert.equal((await events(h.page)).saves, 1);
    } finally { await h.browser.close(); }
  });
}
