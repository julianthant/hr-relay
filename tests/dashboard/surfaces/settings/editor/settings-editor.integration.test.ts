// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach,describe,it,vi } from "vitest";
import { EditableSettingsWireSchema } from "../../../../../src/models/dashboard/settings-editor.js";
import { fixtureSettingsDocument } from "../../../../support/fixtures/dashboard/fixture-settings.js";
import { mountSettingsHarness,settingsAction,syntheticSettingsAuthority } from "../../../../support/helpers/dashboard/settings-harness.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function setup(section?: string) {
  const authority = await syntheticSettingsAuthority(); cleanups.push(authority.close);
  const mounted = await mountSettingsHarness(authority, section); cleanups.push(mounted.close); return { ...mounted, authority };
}
function settingsWithDistinctRuntimeValues() {
  const saved = fixtureSettingsDocument({ actor: { label: "Saved operator" } }, 2);
  const active = fixtureSettingsDocument({ actor: { label: "Running operator" } }, 2);
  const defaultSettings = fixtureSettingsDocument();
  assert.equal(saved.runtimeStatus.state, "current");
  assert.equal(active.runtimeStatus.state, "current");
  const activeIdentity = active.runtimeStatus.state === "current" ? active.runtimeStatus.identity : undefined;
  const persistedIdentity = saved.runtimeStatus.state === "current" ? saved.runtimeStatus.identity : undefined;
  assert.ok(activeIdentity); assert.ok(persistedIdentity);
  const activeValue = active.sections.flatMap(section => section.leaves).find(leaf => leaf.path === "actor.label")?.activeValue;
  assert.ok(activeValue);
  const document = EditableSettingsWireSchema.parse({
    ...saved,
    runtimeStatus: { state: "restart-required", persisted: persistedIdentity, active: activeIdentity },
    activeConfigFingerprint: activeIdentity.configFingerprint,
    sections: saved.sections.map(section => ({ ...section, leaves: section.leaves.map(leaf => leaf.path === "actor.label" ? { ...leaf, activeValue } : leaf) })),
  });
  const defaultValue = defaultSettings.sections.flatMap(section => section.leaves).find(leaf => leaf.path === "actor.label")?.defaultValue;
  const actor = document.sections.flatMap(section => section.leaves).find(leaf => leaf.path === "actor.label");
  assert.ok(actor); assert.equal(actor.settingsValue, "Saved operator"); assert.equal(actor.activeValue, "Running operator"); assert.equal(actor.defaultValue, defaultValue);
  return document;
}

describe("typed Settings catalog controls", () => {
  it("omits the actor label control while retaining the General settings", async () => {
    const authority = await syntheticSettingsAuthority(); cleanups.push(authority.close);
    const mounted = await mountSettingsHarness(authority, "general", settingsWithDistinctRuntimeValues); cleanups.push(mounted.close);
    assert.equal(mounted.host.querySelector('[data-settings-path="actor.label"]') === null, true);
    assert.doesNotMatch(mounted.host.textContent ?? "", /Operator identity|Operator label/u);
    assert.doesNotMatch(mounted.host.textContent ?? "", /Setting identities|Using default|Revision 2/u);
    const annualRows = [...mounted.host.querySelectorAll('[data-settings-path^="annualDates."]')];
    assert.equal(annualRows.length, 1);
    assert.equal(annualRows[0]?.getAttribute("data-settings-path"), "annualDates.FY2027.jobEndDate");
    const dateSegments = [...(annualRows[0]?.querySelectorAll('[role="spinbutton"]') ?? [])];
    assert.equal(dateSegments.length, 3);
    assert.ok(dateSegments.every(segment => segment.getAttribute("aria-required") !== "true"));
    assert.doesNotMatch(mounted.host.textContent ?? "", /Kronos|Add fiscal year|New fiscal year|FY202[0-9]/u);
  });
  it("shows the approved General browser controls without observed host details", async () => {
    const authority = await syntheticSettingsAuthority(); cleanups.push(authority.close);
    const mounted = await mountSettingsHarness(authority, "general"); cleanups.push(mounted.close);
    assert.equal(mounted.host.querySelector('[data-settings-path="browser.headless"]') === null, true);
    assert.equal(mounted.host.querySelectorAll('input[name="display.screenWidth"], input[name="display.screenHeight"]').length, 0);
    assert.doesNotMatch(mounted.host.textContent ?? "", /Observed host/u);
  });
  it("omits the retired General controls", async () => {
    const h = await setup("general");
    assert.equal(h.host.querySelector('[data-settings-path="browser.headless"]') === null, true);
    assert.equal(h.host.querySelector('[data-settings-path="features.debugScreenshots"]') === null, true);
    assert.equal(h.host.querySelector('[data-settings-path="features.duoWebAuthn"]') === null, true);
  });
  it("renders Performance timeouts as grouped, described controls with visible units", async () => {
    const { host } = await setup("performance");
    const groups = [...host.querySelectorAll('.settings-performance-page .ds-body-section-heading')].map(heading => heading.firstChild?.textContent);
    assert.deepEqual(groups, ["Navigation", "Work", "Sign-in & Duo", "Additional limits"]);
    assert.equal(host.querySelectorAll('.settings-performance-page .ds-body-section-meta').length, 0);
    assert.equal(host.querySelectorAll('.settings-performance-disclosure').length, 4);
    assert.equal(host.querySelectorAll('.settings-performance-disclosure .ds-disclosure-body-meta').length, 0);
    assert.equal(host.querySelectorAll('.settings-performance-disclosure[data-state="closed"]').length, 4);
    const navigation = host.querySelector('[data-settings-path="timeouts.navigationMs"]'); assert.ok(navigation);
    assert.match(navigation.textContent ?? "", /Standard navigation/u);
    assert.doesNotMatch(navigation.textContent ?? "", /Maximum wait/u);
    assert.equal(navigation.querySelector("input")?.value, "15");
    assert.equal(navigation.querySelector(".ds-unit-label")?.textContent, "seconds");
    const task = host.querySelector('[data-settings-path="timeouts.taskMs"]'); assert.ok(task);
    assert.equal(task.querySelector("input")?.value, "180");
    assert.equal(task.querySelector(".ds-unit-label")?.textContent, "seconds");
    const crm = host.querySelector('[data-settings-path="timeouts.duoApprovalCrmSeconds"]'); assert.ok(crm);
    assert.equal(crm.querySelector("input")?.value, "60");
    assert.equal(crm.querySelector(".ds-unit-label")?.textContent, "seconds");
    assert.equal(host.querySelector("select") === null, true);
    assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Save changes"), false);
  });
  it("discards a pending Performance clear without an inline Undo control", async () => {
    const authority = await syntheticSettingsAuthority(); cleanups.push(authority.close);
    const mounted = await mountSettingsHarness(authority, "performance", () => fixtureSettingsDocument({ timeouts: { navigationMs: 22_000 } }, 2)); cleanups.push(mounted.close);
    const row = mounted.host.querySelector('[data-settings-path="timeouts.navigationMs"]'); assert.ok(row);
    assert.equal(row.querySelector("input")?.value, "22");
    assert.equal(row.querySelectorAll(".ds-body-row").length, 1);
    assert.equal(row.querySelectorAll(".settings-row-actions").length, 0);
    await settingsAction(() => mounted.controller().clear("timeouts.navigationMs"));
    assert.deepEqual(mounted.controller().draft["timeouts.navigationMs"], { kind: "clear" });
    assert.equal([...row.querySelectorAll<HTMLButtonElement>("button")].some(button => button.textContent === "Undo"), false);
    await settingsAction(() => mounted.controller().reset("timeouts.navigationMs"));
    assert.equal(mounted.controller().draft["timeouts.navigationMs"], undefined);
    assert.equal(mounted.commands.length, 0);
  });
  it("reopens an additional limit with a retained invalid draft", async () => {
    const mounted = await setup("performance");
    await settingsAction(() => mounted.controller().update("ocr.pageConcurrency", ""));
    assert.ok(mounted.controller().errors["ocr.pageConcurrency"]);
    await mounted.render("general");
    await mounted.render("performance");
    const ocr = [...mounted.host.querySelectorAll(".settings-performance-disclosure")].find(group => group.textContent?.includes("OCR processing"));
    assert.ok(ocr);
    assert.equal(ocr.getAttribute("data-state"), "open");
    assert.match(ocr.textContent ?? "", /Enter a whole number of at least 0/u);
  });
  it("does not expose host observation as a served authority page", async () => {
    const authority = await syntheticSettingsAuthority(); cleanups.push(authority.close);
    const mounted = await mountSettingsHarness(authority, "derived-host"); cleanups.push(mounted.close);
    assert.match(mounted.host.textContent ?? "", /did not include|unavailable/u);
  });
  it("keeps set-to-default saved; Reset makes no write, and Clear is explicit", async () => {
    const h = await setup();
    await settingsAction(() => h.controller().update("actor.label", "Local operator"));
    assert.equal(h.controller().dirtyCount, 1);
    await settingsAction(() => h.controller().submit()); assert.equal(h.controller().dirtyCount, 0);
    assert.equal(h.authority.read().sections[0].leaves[0].source, "settings");
    assert.equal(h.controller().dirtyCount, 0);
    await settingsAction(() => h.controller().update("actor.label", "Draft only"));
    await settingsAction(() => h.controller().reset("actor.label"));
    assert.equal(h.commands.length, 1);
    await settingsAction(() => h.controller().clear("actor.label"));
    await settingsAction(() => h.controller().submit());
    assert.equal(h.authority.read().sections[0].leaves[0].settingsValue, undefined);
    assert.equal(h.controller().dirtyCount, 0);
  });
  it("autosaves Restore standard after a deferred edit", async () => {
    const h = await setup("general");
    await settingsAction(() => h.controller().update("actor.label", "Sample", true));
    vi.useFakeTimers();
    try {
      await settingsAction(() => h.controller().update("actor.label", "Draft", "when-left"));
      await settingsAction(() => h.controller().clear("actor.label"));
      await settingsAction(() => { vi.advanceTimersByTime(700); });
      assert.equal(h.commands.length, 2);
      assert.equal(h.authority.read().sections[0].leaves[0].settingsValue, undefined);
    } finally { vi.useRealTimers(); }
  });
  it("resets one coupled leaf without discarding the other deliberate edit", async () => {
    const h = await setup("display");
    await settingsAction(() => h.controller().update("display.screenWidth", "1800"));
    await settingsAction(() => h.controller().update("display.screenHeight", "1000"));
    await settingsAction(() => h.controller().reset("display.screenWidth"));
    assert.deepEqual(h.controller().draft["display.screenHeight"], { kind: "set", raw: "1000" });
    assert.deepEqual(h.controller().draft["display.screenWidth"], { kind: "set", raw: "1920", companion: true });
    assert.equal(h.commands.length, 0);
    await settingsAction(() => h.controller().reset("display.screenHeight"));
    assert.equal(h.controller().dirtyCount, 0);
  });
  it("rejects mixed valid/invalid patch atomically and partial display changes", async () => {
    const h = await setup(); const before = h.authority.read();
    assert.equal(h.authority.apply({ "actor.label": { set: "Must not save" }, "display.screenWidth": { set: 1800 } }).state, "rejected");
    assert.deepEqual(h.authority.read(), before);
  });
});

it("publishes failed reload, keeps its draft, and blocks new submissions", async () => {
  const h = await setup();
  await settingsAction(() => h.controller().update("actor.label", "Retained after reload"));
  h.ports.read = () => { throw new Error("unavailable"); };
  await settingsAction(() => h.controller().reload());
  assert.match(h.controller().readProblem ?? "", /Settings could not refresh\. Your drafts are kept\./u);
  assert.deepEqual(h.controller().draft["actor.label"], { kind: "set", raw: "Retained after reload" });
  await settingsAction(() => h.controller().submit()); assert.equal(h.commands.length, 0);
});

async function editShortcut(title: string, key: string, ctrlKey = false) {
  const edit = document.querySelector<HTMLButtonElement>(`button[aria-label="Edit ${title} shortcut"]`);
  assert.ok(edit);
  await settingsAction(() => edit.click());
  const field = document.querySelector<HTMLInputElement>(`input[aria-label="${title} shortcut 1"]`);
  assert.ok(field);
  await settingsAction(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true })); });
  return field;
}

async function queueShortcut() {
  const authority = await syntheticSettingsAuthority();
  cleanups.push(authority.close);
  const h = await mountSettingsHarness(authority, "keyboard", undefined, true);
  cleanups.push(h.close);
  const reply = Promise.withResolvers<void>();
  h.ports.execute = async request => {
    const result = authority.execute(request);
    await reply.promise;
    return result;
  };
  const click = (selector: string) => settingsAction(() => {
    const target = document.querySelector<HTMLElement>(selector);
    assert.ok(target);
    target.click();
  });
  await click('button[aria-label="Send shortcut"]');
  await click('[role="option"][data-value="mod-enter"]');
  assert.equal(h.commands.length, 1);
  const field = await editShortcut("Next run", "x");
  const save = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(node => node.textContent === "Save");
  assert.ok(save);
  await settingsAction(() => save.click());
  assert.equal(save.getAttribute("aria-disabled"), "true");
  return { authority, h, field, save, click, reply };
}

async function takeShortcut({ authority, h, reply }: Awaited<ReturnType<typeof queueShortcut>>) {
  assert.equal(authority.apply({ "preferences.shortcuts.bindings.previous": { set: ["x"] } }).state, "applied");
  await settingsAction(h.ports.deliver);
  await settingsAction(() => reply.resolve());
}

it("refuses a queued Next run shortcut taken by Previous run while Send waits", async () => {
  const queued = await queueShortcut();
  const { authority, h, field, save } = queued;
  await takeShortcut(queued);
  assert.equal(document.querySelector('[role="dialog"] [role="alert"]')?.textContent, "Shortcut already assigned");
  assert.equal(field.value, "x");
  assert.equal(save.disabled, true);
  assert.equal(h.commands.length, 1);
  const bindings = authority.read().sections.flatMap(section => section.leaves);
  assert.deepEqual(bindings.find(leaf => leaf.path === "preferences.shortcuts.bindings.previous")?.effectiveValue, ["x"]);
  assert.deepEqual(bindings.find(leaf => leaf.path === "preferences.shortcuts.bindings.next")?.effectiveValue, ["j", "ArrowDown"]);
});

it.each(["Next run", "Search"])("keeps a new %s draft editable after a cancelled shortcut is refused", async title => {
  const queued = await queueShortcut();
  const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(node => node.textContent === "Cancel");
  assert.ok(cancel);
  await settingsAction(() => cancel.click());
  await queued.click(`button[aria-label="Edit ${title} shortcut"]`);
  const field = document.querySelector<HTMLInputElement>(`input[aria-label="${title} shortcut 1"]`);
  assert.ok(field);
  await settingsAction(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "z", bubbles: true, cancelable: true })); });
  await takeShortcut(queued);
  const save = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(node => node.textContent === "Save");
  assert.ok(save);
  assert.ok(document.querySelector('[role="dialog"] [role="alert"]') === null);
  assert.equal(field.value, "z");
  assert.equal(save.disabled, false);
  assert.equal(queued.h.commands.length, 1);
});

it.each(["open", "reopened"])("keeps a newer Windows Start run binding and reports one conflict with the editor %s", async editor => {
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  cleanups.push(() => { platform.mockRestore(); });
  const authority = await syntheticSettingsAuthority();
  cleanups.push(authority.close);
  const h = await mountSettingsHarness(authority, "keyboard", undefined, true);
  cleanups.push(h.close);
  const release = Promise.withResolvers<void>();
  const held = h.holdSave(release.promise);
  cleanups.push(() => release.resolve());
  let field = await editShortcut("Start run", "b", true);
  assert.equal(field.value, "Ctrl+B");
  const save = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(node => node.textContent === "Save");
  assert.ok(save);
  await settingsAction(() => save.click());
  assert.equal(save.getAttribute("aria-disabled"), "true");
  assert.equal(authority.apply({ "preferences.shortcuts.bindings.start": { set: ["Ctrl+v"] } }).state, "applied");
  await settingsAction(h.ports.deliver);
  if (editor === "reopened") {
    const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(node => node.textContent === "Cancel");
    assert.ok(cancel);
    await settingsAction(() => cancel.click());
    field = await editShortcut("Start run", "x");
  }
  await settingsAction(() => release.resolve());
  await held;
  assert.equal(h.commands.length, 0);
  const bindings = authority.read().sections.flatMap(section => section.leaves);
  assert.deepEqual(bindings.find(leaf => leaf.path === "preferences.shortcuts.bindings.start")?.effectiveValue, ["Ctrl+v"]);
  assert.equal(field.value, editor === "open" ? "Ctrl+B" : "x");
  const conflicts = document.body.textContent?.match(/Shortcut changed in another window/g) ?? [];
  assert.equal(conflicts.length, editor === "open" ? 1 : 0);
  assert.equal(h.preferenceConflicts(), editor === "open" ? 0 : 1);
});
