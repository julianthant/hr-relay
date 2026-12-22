// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useMemo, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import type { AppRouteState } from "../../../src/dashboard/app/navigation/url-state.js";
import { RerunValuesRequestSchema } from "../../../src/models/dashboard/rerun-values.js";
import { FIXTURE_IDS } from "../../support/fixtures/dashboard/fixture-queue.js";
import { useWorkspaceLaunch } from "../../../src/dashboard/app/workspace-navigation-model.js";
import { useRunAside } from "../../../src/dashboard/app/workspace-run-aside-model.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { ToastProvider, TooltipProvider } from "../../../src/dashboard/ds/ui.js";
import { PersonPreferencesContext } from "../../../src/dashboard/lib/person-preferences.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { RunAssistantContext } from "../../../src/dashboard/surfaces/run-start/run-assistant-model.js";
import { RunStartDialog } from "../../../src/dashboard/surfaces/run-start/run-start.js";
import { ChatGptAccountContext, createPreviewChatGptAccountPort } from "../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import { AssistantLauncher } from "../../../src/dashboard/surfaces/shell/assistant-launcher.js";
import { assistantOpen } from "../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { HubShell } from "../../../src/dashboard/surfaces/shell/hub-shell.js";
import { buildWorkflowCatalog } from "../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { FixtureCommandBinding } from "../../support/helpers/dashboard/command-binding.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { servedFixtureSources } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { settle } from "../../support/helpers/dashboard/run-start-dialog-controls.js";
import { dialogFixtures } from "../../support/helpers/dashboard/run-start-dialog-fixtures.js";
import { MeasurementFreeResizeObserver } from "../../support/helpers/settings-storage-doctor-fixtures.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", MeasurementFreeResizeObserver);

let root: Root | undefined;
afterEach(async () => {
  assistantOpen.set(false);
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

async function flush(): Promise<void> {
  for (let wait = 0; wait < 6; wait += 1) await settle();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

function buttonWithText(scope: ParentNode, text: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === text);
  assert.ok(found, text);
  return found;
}

async function mountModalAssistant() {
  const fixtures = dialogFixtures();
  const catalog = buildWorkflowCatalog(fixtures.WORKFLOWS, servedFixtureSources(fixtures.WORKFLOWS));
  const { app } = createFixtureBff();
  const baseClient = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const client = { ...baseClient, readPreflight: async () => fixtures.READY };
  const preview = createPreviewChatGptAccountPort();
  await preview.signIn({ usePlan: true });
  const preferences = createPersonPreferences("preview");
  let latestScreen: "run-checks" | undefined;
  let launcherFocusCalls = 0;

  function Harness() {
    const [open, setOpen] = useState(true);
    const aside = useRunAside(open, fixtures.WORKFLOW_ID);
    const runAside = useMemo(() => !(aside.active || aside.drawn) ? undefined : { active: aside.active, open: aside.ask, resume: aside.resume }, [aside.drawn, aside.active, aside.ask, aside.resume]);
    latestScreen = open && aside.active && aside.checks ? "run-checks" : undefined;
    const dialog = createElement(RunStartDialog, {
      open, onOpenChange: setOpen, hidden: aside.active, catalog, panelWorkflowId: aside.panelWorkflowId, actorId: fixtures.ACTOR_ID,
      onCloseAutoFocus: event => {
        event.preventDefault();
        launcherFocusCalls += 1;
      },
    });
    const commandBinding = createElement(FixtureCommandBinding, {
      actorId: fixtures.ACTOR_ID,
      children: createElement(RunAssistantContext.Provider, { value: aside.assistant, children: dialog }),
    });
    const children = createElement(TooltipProvider, null,
      createElement(ToastProvider, null,
        createElement(AssistantLauncher),
        createElement(HubShell, { settingsOpen: false, view: latestScreen, runAside }),
        commandBinding));
    return createElement(PersonPreferencesContext.Provider, { value: preferences },
      createElement(ChatGptAccountContext.Provider, { value: { ...preview, mode: "live" as const } },
        createElement(DashboardClientProvider, { client, children })));
  }

  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(Harness)));
  await flush();

  const panel = () => document.getElementById("hub-shell-assistant");
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"].launch-dialog');
  const pressShortcut = async () => {
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", metaKey: true, bubbles: true, cancelable: true }));
    });
    await flush();
  };
  const typeInput = async () => {
    const input = dialog()?.querySelector<HTMLTextAreaElement>("textarea");
    assert.ok(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, fixtures.TYPED);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  return { fixtures, panel, dialog, pressShortcut, typeInput, screen: () => latestScreen, closeCount: () => launcherFocusCalls };
}

it("reaches Assistant by keyboard shortcut from the Run modal Input stage and restores draft on Escape", async () => {
  const m = await mountModalAssistant();
  await m.typeInput();
  await m.pressShortcut();
  assert.equal(m.dialog() === null, true);
  assert.equal(m.panel()?.hidden, false);
  assert.equal(m.screen(), undefined);
  assert.equal(m.panel()?.contains(document.activeElement), true);

  await act(async () => { m.panel()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await flush();
  assert.equal(m.panel()?.hidden, true);
  assert.ok(m.dialog());
  assert.equal(m.dialog()?.querySelector<HTMLTextAreaElement>("textarea")?.value, m.fixtures.TYPED);
});

it("keeps Assistant reachable from Checks by button and keyboard, returns focus, and preserves Escape in both", async () => {
  const m = await mountModalAssistant();
  await m.typeInput();
  await act(async () => buttonWithText(document, "Next").click());
  await flush();

  const ask = document.querySelector<HTMLButtonElement>("[data-ask-assistant]");
  assert.ok(ask);
  await act(async () => ask.click());
  await flush();
  assert.equal(m.dialog() === null, true);
  assert.equal(m.panel()?.hidden, false);
  assert.equal(m.screen(), "run-checks");
  assert.equal(m.panel()?.contains(document.activeElement), true);
  assert.ok(m.panel()?.textContent?.includes("Your run is kept."));

  const panel = m.panel();
  assert.ok(panel);
  await act(async () => buttonWithText(panel, "Back to run").click());
  await flush();
  assert.equal(panel.hidden, true);
  assert.ok(m.dialog());
  assert.equal(document.activeElement === document.querySelector("[data-ask-assistant]"), true);

  await m.pressShortcut();
  assert.equal(panel.hidden, false);
  assert.equal(m.screen(), "run-checks");
  assert.equal(panel.contains(document.activeElement), true);

  await m.pressShortcut();
  assert.equal(panel.hidden, true);
  assert.equal(document.activeElement === document.querySelector("[data-ask-assistant]"), true);

  await act(async () => { m.dialog()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await flush();
  assert.equal(m.dialog() === null, true);
  assert.equal(m.closeCount(), 1);
});

it("resumes a set-aside run with a clear notice when a different Start or Rerun is requested, and never sets aside a one-click Rerun", async () => {
  const notices: string[] = [];
  let launch!: ReturnType<typeof useWorkspaceLaunch>;
  const epoch = {};
  function LaunchHarness() {
    const [route, setRoute] = useState<AppRouteState>({ start: false });
    const nativeHistory = { accept: vi.fn(), restore: vi.fn(), replay: vi.fn() };
    launch = useWorkspaceLaunch({ route, setRoute, onPopstateRef: { current: undefined }, nativeHistory }, epoch, "person-lookup",
      input => {
        notices.push(input.title);
        return "notice";
      });
    return null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(LaunchHarness)));

  await act(async () => launch.openStartFor("person-lookup"));
  assert.equal(launch.controller.open, true);
  await act(async () => launch.aside.ask());
  assert.equal(launch.aside.active, false, "a dialog that is not drawn cannot be set aside");
  const draw = () => act(async () => launch.aside.assistant.report("drawn"));
  await draw();
  await act(async () => launch.aside.ask());
  assert.equal(launch.aside.active, true);

  await act(async () => launch.openStartFor("person-lookup"));
  assert.equal(launch.aside.active, false);
  assert.deepEqual(notices, [], "resuming the same workflow needs no conflict notice");

  await act(async () => launch.aside.ask());
  await act(async () => launch.openStartFor("separations"));
  assert.equal(launch.aside.active, false);
  assert.deepEqual(notices, ["Finish or close the run you started first."]);

  await act(async () => launch.aside.ask());
  await act(async () => launch.controller.openRerun(RerunValuesRequestSchema.parse({ runId: FIXTURE_IDS.failedRun, expectedVersion: 1 })));
  assert.equal(launch.aside.active, false);
  assert.equal(notices.length, 2);

  await act(async () => {
    launch.aside.assistant.report("none");
    launch.controller.setOpen(false);
  });
  await act(async () => launch.controller.openRerun(RerunValuesRequestSchema.parse({ runId: FIXTURE_IDS.doneRun, expectedVersion: 1 }), undefined, true));
  assert.equal(launch.controller.open, true);
  assert.equal(launch.controller.rerunInOneClick, true);
  await act(async () => launch.aside.ask());
  assert.equal(launch.aside.active, false, "a one-click Rerun without a dialog is never set aside");
  assert.equal(launch.controller.rerunInOneClick, true, "the shortcut does not disturb the one-click start");

  await draw();
  await act(async () => launch.aside.ask());
  assert.equal(launch.aside.active, true, "a one-click Rerun that had to draw its dialog can be set aside");
  await act(async () => launch.openStartFor("person-lookup"));
  assert.equal(launch.aside.active, false);
  assert.equal(notices.length, 3);
});
