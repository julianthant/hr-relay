// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ReactNode } from "react";
import { afterEach, describe, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { RUN_START_DOOR_ID } from "../../../src/dashboard/app/dashboard-app-model.js";
import { TakeoverFrame } from "../../../src/dashboard/ds/primitives/primitives-surface.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { FrontendBootstrapWireSchema } from "../../../src/models/dashboard/bootstrap.js";
import { NEUTRAL_PERSON_PREFERENCES } from "../../../src/models/config/person-preferences.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import {
  APP_BOOTSTRAP_WITH_INPUT,
  appClient,
  appClientWithHistory,
  createDashboardAppMount,
} from "../../support/helpers/dashboard/dashboard-app-mount.js";

const { dispose, mount, mountSurface } = createDashboardAppMount();

function frameOf(label: string): HTMLElement {
  const node = document.querySelector(`section[aria-label="${label}"]`);
  assert.ok(node instanceof HTMLElement, `no takeover frame is labelled "${label}"`);
  return node;
}

async function mountTakeover(label: string, children: ReactNode[]): Promise<void> {
  await mount(createElement(TakeoverFrame, { label, children }));
}

async function mountDashboard(search: string, client = appClient()): Promise<void> {
  window.history.replaceState(null, "", `/${search}`);
  await mountSurface(client, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION,
    previewPreferences: createPersonPreferences("preview", NEUTRAL_PERSON_PREFERENCES) }));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await loadLazyPages();
}

async function mountDashboardAtCurrentHistoryEntry(): Promise<void> {
  await mountSurface(appClient(), createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await loadLazyPages();
}

async function moveHistory(direction: "back" | "forward"): Promise<void> {
  await act(async () => {
    const moved = new Promise<void>((resolve) => {
      window.addEventListener("popstate", () => resolve(), { once: true });
    });
    window.history[direction]();
    await moved;
    await new Promise<void>((resolve) => { window.setTimeout(resolve, 20); });
  });
}

async function settleHistory(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => { window.setTimeout(resolve, 20); });
  });
}

async function mountSettingsAtThirdHistoryEntry(): Promise<void> {
  window.history.replaceState({ hrDashboardRouteCursor: 0 }, "", "/");
  window.history.pushState({ hrDashboardRouteCursor: 1 }, "", "/?day=2026-08-26");
  window.history.pushState({ hrDashboardRouteCursor: 2 }, "", "/?settings=display");
  await mountDashboardAtCurrentHistoryEntry();
}

function buttonNamed(label: string): HTMLButtonElement {
  const button = [...document.querySelectorAll("button")].find((candidate) => (
    candidate.getAttribute("aria-label") === label || candidate.textContent?.trim() === label
  ));
  assert.ok(button instanceof HTMLButtonElement, `no button is named "${label}"`);
  return button;
}

async function press(button: HTMLButtonElement): Promise<void> {
  await act(async () => {
    button.focus();
    button.click();
    await Promise.resolve();
  });
}

const JOB_END_DATE = '[data-settings-path="annualDates.FY2027.jobEndDate"] input[type="date"]';
async function dirtyBrowserSettings(): Promise<{ input: HTMLInputElement; value: string }> {
  const input = document.querySelector<HTMLInputElement>(JOB_END_DATE);
  assert.ok(input instanceof HTMLInputElement, "Settings job-end date control did not mount");
  const value = input.value === "2027-06-29" ? "2027-06-28" : "2027-06-29";
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
  assert.equal(input.value, value);
  return { input, value };
}

function takeFirstTab(frame: HTMLElement): HTMLElement {
  const first = frame.querySelector<HTMLElement>(
    "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])",
  );
  assert.ok(first instanceof HTMLElement, "the takeover has no first Tab target");
  first.focus();
  assert.equal(document.activeElement === first, true);
  return first;
}

describe("the sidebar's Start run +", () => {
  afterEach(dispose);

  it("says a draft was kept only when the same workflow's + reopens it", async () => {
    window.history.replaceState(null, "", "/");
    const [flow] = APP_BOOTSTRAP_WITH_INPUT.workflows; assert.ok(flow);
    const bootstrap = FrontendBootstrapWireSchema.parse({ ...APP_BOOTSTRAP_WITH_INPUT, workflows: [flow, { ...flow, id: "second-workflow", code: "sw", label: "Second workflow" }] });
    await loadLazyPages();
    await mountSurface({ ...appClient(), bootstrap: async () => bootstrap }, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }));
    await vi.waitFor(() => assert.ok(document.querySelector('[aria-label="Start run: Second workflow"]')));
    await loadLazyPages();
    const click = (selector: string) => act(async () => { const node = document.querySelector<HTMLButtonElement>(selector); assert.ok(node, selector); node.click(); await new Promise(resolve => setTimeout(resolve, 35)); });
    const input = () => { const node = document.querySelector<HTMLTextAreaElement | HTMLInputElement>('[role="dialog"] [aria-label="Input"] textarea, [role="dialog"] [aria-label="Input"] input:not([type="checkbox"])'); assert.ok(node, "the Run input is mounted"); return node; };
    const cancel = () => act(async () => { const node = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(entry => entry.getAttribute("aria-label") === "Close"); assert.ok(node); node.click(); await new Promise(resolve => setTimeout(resolve, 35)); });
    const text = () => document.querySelector('[role="dialog"]')?.textContent ?? "";
    const type = (value: string) => act(async () => { const node = input(); Object.getOwnPropertyDescriptor(node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")?.set?.call(node, value); node.dispatchEvent(new Event("input", { bubbles: true })); });

    await click('[aria-label="Start run: Fixture workflow"]');
    await type("10873698"); await cancel();
    await click('[aria-label="Start run: Fixture workflow"]');
    assert.match(text(), /Draft kept/u); assert.equal(input().value, "10873698");
    await cancel();
    await click('[aria-label="Start run: Second workflow"]');
    assert.doesNotMatch(text(), /Draft kept/u); assert.equal(input().value, "");
  });
});

describe("ds/TakeoverFrame — entering a takeover moves focus into it", () => {
  afterEach(dispose);

  it("focuses its own labelled section on mount", async () => {
    await mountTakeover("Activity report", [
      createElement("button", { key: "b", type: "button" }, "Export"),
    ]);
    assert.equal(document.activeElement === frameOf("Activity report"), true);
  });

  it("leaves the door it was opened from — focus does not stay on the trigger", async () => {

    const door = document.createElement("button");
    door.type = "button";
    door.id = "the-door";
    document.body.append(door);
    door.focus();
    assert.equal(document.activeElement === door, true, "the fixture must start with the door focused");

    await mountTakeover("Archive", [createElement("button", { key: "b", type: "button" }, "Back")]);
    assert.equal(document.activeElement !== door, true);
    assert.equal(document.activeElement === frameOf("Archive"), true);
  });

  it("is a focus target, not a tab stop", async () => {
    await mountTakeover("Workflow explorer", []);
    assert.equal(frameOf("Workflow explorer").getAttribute("tabindex"), "-1");
  });

  it("paints no focus ring — the UA's included", async () => {
    await mountTakeover("Workflow explorer", []);
    const cls = frameOf("Workflow explorer").className.split(/\s+/u);

    assert.ok(cls.includes("outline-none"), `the frame must suppress the UA ring: ${cls.join(" ")}`);

    assert.ok(!cls.includes("ds-focus"), "the frame is not an interactive control");
  });

  it("does not steal focus from a descendant that took it in the same commit", async () => {

    await mountTakeover("Settings", [
      createElement("input", { key: "q", type: "search", autoFocus: true, "aria-label": "Search settings" }),
    ]);
    const focused = document.activeElement;
    assert.ok(focused instanceof HTMLInputElement, `expected the search input to keep focus, got ${String(focused?.tagName)}`);
    assert.equal(focused.getAttribute("aria-label"), "Search settings");
    assert.equal(focused !== frameOf("Settings"), true);
  });
});

describe("the two remaining takeovers use the shared focus boundary (UF-FU-1)", () => {
  afterEach(dispose);

  it("the retired UI catalog URL opens the first section without mounting its reader", async () => {
    await mountDashboard("?settings=ui-catalog");

    const frame = frameOf("Settings");
    assert.equal(document.activeElement === frame, true);
    assert.equal(
      document.querySelector('section[aria-label="UI catalog"]') === null, true,
      "the catalog must no longer mount a frame of its own",
    );
    assert.doesNotMatch(frame.textContent ?? "", /UI catalog|No such settings section/u);
    assert.match(frame.textContent ?? "", /General/u);
    assert.equal([...frame.querySelectorAll("a")].some(link => link.textContent?.trim() === "UI catalog"), false);
    assert.equal(takeFirstTab(frame).getAttribute("aria-label"), "Back to app, Close settings");
    assert.equal(
      document.querySelector('[aria-label="Close the UI catalog"]') === null, true,
      "a section may not carry a second exit from the page that contains it",
    );
  });
});

describe("closing a route-backed takeover restores its toolbar door", () => {
  afterEach(dispose);

  it("opens Queue directly for a retired intake address", async () => {
    await mountDashboard("?intake=e1f2a3b4-0000-4000-8000-000000000001", appClientWithHistory());
    assert.ok(document.querySelector('[aria-label="Spreadsheet intake"]') === null);

    const door = document.getElementById(RUN_START_DOOR_ID);
    assert.ok(door instanceof HTMLButtonElement, "the toolbar Start run door is missing");
    assert.equal(door.getAttribute("aria-label"), "Start run");
    assert.ok(document.querySelector(".dashboard-queue-column"));
    const alert = document.querySelector('[role="alert"]');
    assert.ok(alert === null, alert?.textContent ?? "Unexpected alert");
    assert.equal(
      [...document.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Import spreadsheet",
      ) === undefined, true,
      "the toolbar's Import spreadsheet door is retired — the Run Modal carries the handoff",
    );
  });

  it("leaves the focus in the Quit dialog when the start dialog under it closes", async () => {
    await mountDashboard("");
    await press(buttonNamed("Start run"));
    await settleHistory();
    assert.ok(document.querySelector(".launch-dialog"), "the start dialog is open");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "q", metaKey: true, cancelable: true }));
    });
    const quitDialog = buttonNamed("Keep working").closest('[role="dialog"]');
    const focused = document.activeElement;
    assert.equal(quitDialog?.contains(focused), true, "the Quit dialog has the focus");
    const errors: string[] = [];
    const captureError = (event: ErrorEvent) => {
      errors.push(event.message);
      event.preventDefault();
    };
    window.addEventListener("error", captureError);
    try {
      await moveHistory("back");
    } finally {
      window.removeEventListener("error", captureError);
    }
    assert.ok(document.querySelector(".launch-dialog") === null, "the start dialog closed");
    assert.deepEqual(errors, []);
    assert.equal(document.activeElement === focused, true, "the focus did not move");
  });
});

describe("Settings exits share the page-owned draft guard", () => {
  afterEach(dispose);

  it("retains the draft when a Settings section switch is declined and restores focus after cancelled exits", async () => {
    await mountDashboard("?settings=general");
    const { input, value } = await dirtyBrowserSettings();
    const frame = frameOf("Settings");
    const themeRadios = [...document.querySelectorAll<HTMLInputElement>('[data-settings-path="appearance.theme"] input[type="radio"]')];
    const initialTheme = themeRadios.find(radio => radio.checked)?.value;
    const otherTheme = themeRadios.find(radio => !radio.checked);
    assert.ok(otherTheme);
    await act(async () => otherTheme.click());
    assert.equal(themeRadios.find(radio => radio.checked)?.value, initialTheme === "light" ? "dark" : "light");
    const notifications = document.querySelector(".notice-bell");
    assert.ok(notifications instanceof HTMLButtonElement);
    assert.match(notifications.getAttribute("aria-label") ?? "", /^Notifications, \d+ unread$/u);
    await press(notifications);
    assert.equal(frameOf("Settings") === frame, true, "opening notifications preserves the runtime draft owner");
    assert.equal(input.value, value, "appearance and notification controls preserve runtime edits");
    await press(notifications);
    const sectionLink = (label: string): HTMLAnchorElement => {
      const link = [...document.querySelectorAll("nav[aria-label='Settings sections'] a")]
        .find(candidate => candidate.textContent?.trim() === label);
      assert.ok(link instanceof HTMLAnchorElement, `missing section ${label}`);
      return link;
    };
    const editorLabel = sectionLink("General").textContent?.trim();
    assert.equal(editorLabel, "General");
    const keyboard = sectionLink("Keyboard");
    await act(async () => { keyboard.focus(); keyboard.click(); });
    await press(buttonNamed("Keep editing"));
    assert.match(window.location.search, /settings=general/u);
    assert.equal(document.activeElement?.isSameNode(keyboard), true);
    assert.equal(document.querySelectorAll('section[aria-label="Settings"]').length, 1);
    const dashboard = buttonNamed("Back to app, Close settings");
    await press(dashboard);
    await press(buttonNamed("Keep editing"));
    assert.equal(document.activeElement === dashboard, true, "cancelling the shell exit restores focus to its persistent navigation control");
    assert.match(window.location.search, /settings=general/u);
    await press(dashboard);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await Promise.resolve();
    });
    assert.equal(document.querySelector('[role="dialog"]') === null, true, "Escape closes the pending dirty-exit dialog");
    assert.equal(document.activeElement === dashboard, true, "Escape restores focus to the persistent navigation control");
    const restored = document.querySelector<HTMLInputElement>(JOB_END_DATE);
    assert.ok(restored instanceof HTMLInputElement);
    assert.equal(restored.value, value);
    await press(buttonNamed("Back to app, Close settings"));
    await press(buttonNamed("Discard changes"));
    assert.equal(document.querySelector('section[aria-label="Settings"]') === null, true);
    assert.equal(window.location.search.includes("catalog"), false);
    assert.equal(document.activeElement?.id, "settings-gear");
  });

  it("requires a discard before persistent rail navigation unmounts a dirty Settings draft", async () => {
    await mountDashboard("?settings=display");
    await dirtyBrowserSettings();

    await press(buttonNamed("Back to app, Close settings"));
    assert.ok(frameOf("Settings"), "a dirty rail navigation must leave Settings mounted for confirmation");
    assert.match(document.body.textContent ?? "", /Discard changes\?/u);
    const discard = buttonNamed("Discard changes");
    await press(discard);
    assert.equal(document.querySelector('section[aria-label="Settings"]') === null, true);
    assert.ok(document.getElementById("dashboard-main-region"));
  });

  it("keeps the focus in the open discard dialog and returns it to the Settings button after the page closes", async () => {
    await mountDashboard("?settings=display");
    await dirtyBrowserSettings();
    await press(buttonNamed("Back to app, Close settings"));
    const dialog = document.querySelector('[role="dialog"]');
    assert.equal(dialog?.contains(document.activeElement), true);
    await press(buttonNamed("Discard changes"));
    assert.equal(document.querySelector('section[aria-label="Settings"]') === null, true);
    assert.equal(document.activeElement?.id, "settings-gear");
  });

  it("allows persistent rail navigation immediately when the Settings draft is clean", async () => {
    await mountDashboard("?settings=display");
    await press(buttonNamed("Back to app, Close settings"));
    assert.equal(document.querySelector('section[aria-label="Settings"]') === null, true);
    assert.equal(document.body.textContent?.includes("Discard changes?"), false);
    assert.ok(document.getElementById("dashboard-main-region"));
  });

  it("reconciles a dirty native popstate until the operator chooses an exit", async () => {
    await mountSettingsAtThirdHistoryEntry();
    await dirtyBrowserSettings();

    await moveHistory("back");
    assert.ok(frameOf("Settings"));
    assert.equal(window.location.search, "?settings=display", "the dirty route is restored before confirmation");
    await press(buttonNamed("Keep editing"));
    assert.ok(frameOf("Settings"));
    assert.equal(window.location.search, "?settings=display");
    await moveHistory("back");
    await press(buttonNamed("Discard changes"));
    await settleHistory();
    assert.equal(window.location.search, "?day=2026-08-26", "discard replays the original destination rather than skipping it");

    await moveHistory("forward");
    assert.equal(window.location.search, "?settings=display", "the cancellation preserves the entry ahead of the original destination");
  });

  it("accepts a clean native popstate immediately", async () => {
    await mountSettingsAtThirdHistoryEntry();
    await moveHistory("back");
    assert.equal(document.querySelector('section[aria-label="Settings"]') === null, true);
    assert.equal(window.location.search, "?day=2026-08-26");
  });

  it("preserves both native history entries when a dirty Settings exit is cancelled", async () => {
    await mountSettingsAtThirdHistoryEntry();
    await dirtyBrowserSettings();
    const cursor = window.history.state as { hrDashboardRouteCursor: number };
    await moveHistory("back");
    await press(buttonNamed("Keep editing"));
    assert.ok(frameOf("Settings"));
    assert.deepEqual(window.history.state, cursor, "cancelled navigation keeps the stable history cursor");
    await moveHistory("back");
    await press(buttonNamed("Discard changes"));
    await settleHistory();
    assert.equal(window.location.search, "?day=2026-08-26");
    await moveHistory("forward");
    assert.equal(window.location.search, "?settings=display", "cancelled navigation preserves the forward entry");
  });

  it("accepts clean browser history navigation and preserves its forward destination", async () => {
    await mountSettingsAtThirdHistoryEntry();
    await moveHistory("back");
    assert.equal(document.querySelector('section[aria-label="Settings"]') === null, true);
    await moveHistory("forward");
    assert.equal(window.location.search, "?settings=display");
    assert.ok(frameOf("Settings"));
  });
});
