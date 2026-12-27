// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, describe, it, vi } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { RunAssistantContext, type RunAssistant, type RunDialogShown } from "../../../../src/dashboard/surfaces/run-start/run-assistant-model.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { FIXTURE_BOOTSTRAP } from "../../../support/fixtures/dashboard/fixture-bootstrap.js";
import { FIXTURE_START_PICKER_BOOTSTRAP } from "../../../support/fixtures/dashboard/fixture-start.js";
import { FIXTURE_EDITABLE_SETTINGS, FIXTURE_LAUNCH_SETTINGS } from "../../../support/fixtures/dashboard/fixture-settings.js";
import { healthyDashboardPreflightReport } from "../../../support/fixtures/preflight-seams.js";
import { PreflightRerunCommandRequestSchema } from "../../../../src/models/preflight/preflight-contract.js";
import { WorkflowBootstrapPrimitiveSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { projectStartSteps } from "../../../../src/backend/runs/start/step-selection.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { assertCheckingStart } from "./run-start.dialog-plan.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);

const PLAN_ID = "5a000000-0000-4000-8000-000000000001";
const FIXABLE = { check: "fiscal.current", status: "fail", summary: "The fiscal dates are missing." } as const;
const UNFIXABLE = { check: "browser.assets", status: "fail", summary: "Relay is missing files." } as const;
const WARNING = { check: "provider.census", status: "warning", summary: "The address lookup is slow." } as const;
const PASSING = { check: "config.valid", status: "pass" } as const;

function served(...reports: ReturnType<typeof h.readiness>[]) {
  const reads: unknown[] = [];
  return { reads, client: h.stubClient({
    readPreflight: async selection => { reads.push(selection); return reports[Math.min(reads.length, reports.length) - 1] ?? h.READY; },
    submitStartPlan: async () => h.planResponse(PLAN_ID),
    executeCommand: async () => h.APPLIED,
  }) };
}
async function reachChecks(dialog: Awaited<ReturnType<typeof h.openDialog>>, input = h.TYPED) {
  await dialog.type(input);
  await dialog.press("Next");
  for (let wait = 0; wait < 6; wait += 1) await h.settle();
  assert.equal(dialog.stage(), "Start");
}
const checkRows = () => [...document.body.querySelectorAll('[aria-label="Check results"] .ds-run-row')].map(row => (row.textContent ?? "").trim());
const passedMarks = () => document.body.querySelectorAll('[aria-label="Check results"] [aria-label="Passed"]').length;
const checksRetry = () => document.querySelector<HTMLButtonElement>('section[aria-label="Checks"] [role="alert"] button[aria-label="Retry"]');
const fixButton = (name: string) => h.buttons().find(button => h.buttonName(button) === name);

describe("the Run dialog's Checks section", () => {
  it("reads the selected workflow's readiness when the dialog opens, before Checks is reached", async () => {
    const { reads, client } = served(h.readiness([PASSING]));
    await h.openDialog(client);
    assert.deepEqual(reads, [{ workflowId: h.WORKFLOW_ID }]);
  });

  it("reports what the dialog draws and hands off focus to Assistant and back", async () => {
    const { client } = served(h.readiness([PASSING]));
    const shown: RunDialogShown[] = [];
    let focused = 0, returning = false, closedFocus = 0;
    const assistant: RunAssistant = {
      focus: undefined,
      returning: () => {
        const next = returning;
        returning = false;
        return next;
      },
      report: next => { shown.push(next); },
    };
    const dialog = await h.openDialog(client, undefined, undefined, node => createElement(RunAssistantContext.Provider, { value: assistant }, node));
    assert.equal(shown.at(-1), "drawn");
    await reachChecks(dialog);
    assert.equal(shown.at(-1), "checks");
    assert.equal(fixButton("Ask Assistant") === undefined, true, "Checks holds only checks");
    const asideAssistant: RunAssistant = { ...assistant, focus: () => { focused += 1; } };
    Object.assign(assistant, asideAssistant);
    await dialog.rerender({ hidden: true, onCloseAutoFocus: () => { closedFocus += 1; } });
    await vi.waitFor(() => assert.equal(focused, 1, "hiding for Assistant focuses Assistant even on the same render"));
    assert.equal(closedFocus, 0);
    returning = true;
    await dialog.rerender({ hidden: false, onCloseAutoFocus: () => { closedFocus += 1; } });
    await vi.waitFor(() => assert.equal(document.activeElement === document.querySelector('[role="dialog"]'), true, "returning from Assistant restores focus to the dialog"));
  });

  it("lists problems first, then what passed, in readable words and no check ids", async () => {
    const { client } = served(h.readiness([PASSING, WARNING, FIXABLE]));
    const dialog = await h.openDialog(client);
    await reachChecks(dialog);
    const rows = checkRows();
    assert.equal(rows.length, 3);
    assert.match(rows[0] ?? "", /Current fiscal year.*The fiscal dates are missing\..*Set fiscal year/u);
    assert.match(rows[1] ?? "", /Census.*The address lookup is slow\..*Warning/u);
    assert.equal(rows[2], "Relay settings");
    assert.equal(passedMarks(), 1, "only the passed check has the passed mark");
    assert.ok(!/\d of \d ready|checks? ready/u.test(dialog.text()), "no count of ready checks is drawn");
    assert.ok(!/secrets\.|config\.valid|fiscal\.current/u.test(dialog.text()), "no check id is drawn");
  });

  it("keeps Start off while a check fails, and on while only warnings stand", async () => {
    const failing = served(h.readiness([PASSING, UNFIXABLE]));
    const blocked = await h.openDialog(failing.client);
    await reachChecks(blocked);
    assert.equal(blocked.disabled("Start run"), true);
    assert.equal(blocked.enter !== undefined && (await blocked.enter({ on: document.body })), false, "Enter does not start past a failed check");
    assert.deepEqual(h.closed, []);
    await h.cleanup();
    const warned = served(h.readiness([PASSING, WARNING]));
    const open = await h.openDialog(warned.client);
    await reachChecks(open);
    assert.equal(open.disabled("Start run"), false);
    await open.press("Start run");
    assert.deepEqual(h.closed, [false], "a warning does not stop the run");
  });

  it("keeps Start off while checking and when readiness cannot be read", async () => {
    const pending = Promise.withResolvers<ReturnType<typeof h.readiness>>();
    const submitStartPlan = vi.fn(async () => h.planResponse(PLAN_ID));
    const slow = await h.openDialog(h.stubClient({ readPreflight: () => pending.promise, submitStartPlan }));
    await slow.type(h.TYPED);
    await slow.press("Next");
    assert.equal(slow.disabled("Start run"), false);
    assertCheckingStart();
    await slow.press("Start run");
    assert.equal(await slow.enter({ on: document.body }), false);
    assert.deepEqual(submitStartPlan.mock.calls, []);
    assert.ok(slow.text().includes("Checking"));
    await act(async () => { pending.resolve(h.readiness([PASSING])); });
    assert.equal(slow.disabled("Start run"), false);
    assert.equal(fixButton("Start run")?.hasAttribute("aria-disabled"), false);
    assert.deepEqual(submitStartPlan.mock.calls, []);
    await h.cleanup();
    const down = await h.openDialog(h.stubClient({
      readPreflight: async () => ({ state: "unavailable", reason: "The runtime is restarting." }),
      launchSettings: async () => FIXTURE_LAUNCH_SETTINGS,
      preflightScopes: async () => WorkflowBootstrapPrimitiveSchema.array().parse(FIXTURE_BOOTSTRAP.workflows),
      rerunPreflight: async request => {
        const command = PreflightRerunCommandRequestSchema.parse(request);
        if (h.READY.state !== "present") throw new Error("fixture readiness report required");
        return { state: "completed", commandId: command.commandId, report: h.READY.report };
      },
    }));
    await reachChecks(down);
    assert.equal(down.disabled("Start run"), true);
    assert.equal(document.querySelector('[role="alert"]')?.textContent, "The runtime is restarting");
    assert.ok(checksRetry());
  });

  it("gives a fixable failed check a button named for it, and an unfixable one only a message", async () => {
    const fixes: (readonly [string, string | undefined])[] = [];
    const { client } = served(h.readiness([FIXABLE, UNFIXABLE, PASSING]));
    const dialog = await h.openDialog(client);
    await dialog.rerender({ settingsFix: { open: (section, target) => fixes.push([section, target]) } });
    await reachChecks(dialog);
    assert.equal(dialog.text().includes("Failed"), true);
    assert.equal(h.buttons().filter(button => button.hasAttribute("data-run-check-fix")).length, 1, "only the fixable check has a button");
    await dialog.press("Set fiscal year");
    assert.deepEqual(fixes, [["general", "annualDates.current"]]);
  });

  it("blocks Start for a missing Duo key and sends Fix to Account Security", async () => {
    const fixes: (readonly [string, string | undefined])[] = [];
    const { client } = served(h.readiness([PASSING, { check: "browser.duo-key", status: "fail",
      summary: "Duo isn't set up. Set it up in Settings." }]));
    const dialog = await h.openDialog(client);
    const settingsFix = { duoNotSetUp: true, open: (section: string, target?: string) => fixes.push([section, target]) };
    await dialog.rerender({ settingsFix });
    await reachChecks(dialog);
    assert.equal(dialog.disabled("Start run"), true);
    assert.match(dialog.text(), /Duo isn't set up\. Set it up in Settings\./u);
    assert.deepEqual(fixes, [["account", "security.duo"]]);
    await dialog.rerender({ settingsFix, hidden: true });
    await dialog.rerender({ settingsFix });
    assert.deepEqual(fixes, [["account", "security.duo"]]);
    await dialog.press("Fix");
    assert.deepEqual(fixes, [["account", "security.duo"], ["account", "security.duo"]]);
  });

  it("checks again on return from Fix when the Duo evidence changed", async () => {
    const blocked = h.readiness([{ check: "browser.duo-key", status: "fail", summary: "Duo isn't set up. Set it up in Settings." }]);
    const stale = { state: "unavailable", reason: "Duo evidence needs a fresh check." } as const;
    let evidence: ReturnType<typeof h.readiness> = stale;
    let reruns = 0;
    const client = h.stubClient({
      readPreflight: async () => evidence,
      launchSettings: async () => FIXTURE_LAUNCH_SETTINGS,
      preflightScopes: async () => WorkflowBootstrapPrimitiveSchema.array().parse(FIXTURE_BOOTSTRAP.workflows),
      rerunPreflight: async request => {
        evidence = ++reruns === 1 ? blocked : h.READY;
        if (evidence.state !== "present") throw new Error("fixture readiness report required");
        return { state: "completed", commandId: PreflightRerunCommandRequestSchema.parse(request).commandId, report: evidence.report };
      },
    });
    const dialog = await h.openDialog(client);
    await dialog.rerender({ settingsFix: { duoNotSetUp: true, open: () => undefined } });
    await reachChecks(dialog);
    assert.equal(dialog.disabled("Start run"), true);
    assert.equal(reruns, 1);
    await dialog.rerender({ hidden: true });
    evidence = stale;
    await dialog.rerender({ hidden: false });
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
    assert.equal(reruns, 2);
    assert.equal(dialog.disabled("Start run"), false);
    await dialog.rerender({ hidden: true });
    evidence = stale;
    await dialog.rerender({ hidden: false });
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
    assert.equal(reruns, 2, "only a Fix visit earns one more preparation in the open dialog");
  });

  it("says on a failed check with no Fix button what is wrong and what to do, in one sentence", async () => {
    const files = { check: "filesystem.health", status: "fail", summary: "Relay is out of disk space." } as const;
    const address = { check: "endpoint.crm.prod", status: "fail", summary: "The CRM address is invalid." } as const;
    const { client } = served(h.readiness([files, address, PASSING]));
    const dialog = await h.openDialog(client);
    await reachChecks(dialog);
    assert.equal(h.buttons().filter(button => button.hasAttribute("data-run-check-fix")).length, 0);
    assert.match(dialog.text(), /This computer is low on disk space\. Free up space, then check again\./u);
    assert.match(dialog.text(), /Could not reach CRM\. Check again in a moment\./u);
    assert.ok(!/Node\.js|dependenc|configuration|data store|scope/iu.test(dialog.text()), "no developer words");
  });

  it("shows a spinner on every check's line and a busy Start while checking", async () => {
    const pending = Promise.withResolvers<ReturnType<typeof h.readiness>>();
    const slow = await h.openDialog(h.stubClient({ readPreflight: () => pending.promise }));
    await slow.type(h.TYPED);
    await slow.press("Next");
    const section = document.body.querySelector('section[aria-label="Checks"]');
    const announcement = section?.querySelector('[role="status"]');
    assert.ok(announcement?.textContent?.includes("Checking"));
    assert.equal(section?.querySelectorAll('[role="img"][aria-label="Checking"]').length, 4);
    assert.deepEqual(checkRows(), ["UCSD sign-in", "Browser tools", "Relay settings", "Other checks"]);
    assert.equal(passedMarks(), 0);
    assert.equal(h.buttons().find(button => h.buttonName(button) === "Start run")?.getAttribute("aria-busy"), "true");
    await act(async () => { pending.resolve(h.readiness([PASSING])); });
    assert.equal(section?.querySelector('[aria-label="Checking"]') === null, true);
    assert.equal(section?.querySelectorAll('[role="status"]').length, 1);
    assert.equal(announcement?.textContent, "All checks passed");
    assert.deepEqual(checkRows(), ["Relay settings"]);
  });

  it("draws a failed check's fix as the row's one button, with its whole summary readable", async () => {
    const { client } = served(h.readiness([FIXABLE, PASSING]));
    const dialog = await h.openDialog(client);
    await dialog.rerender({ settingsFix: { open: () => undefined } });
    await reachChecks(dialog);
    const row = document.body.querySelector('[aria-label="Check results"] .ds-run-row');
    assert.equal(row?.textContent?.includes("Failed"), false, "the button replaces the status");
    assert.match(dialog.text(), /1 check failed/u);
    const fix = fixButton("Set fiscal year");
    assert.ok(fix && fix.tagName === "BUTTON" && fix.querySelector("svg") === null, "a plain button, not a status pill with an icon");
    const summary = [...(row?.querySelectorAll("div") ?? [])].find(node => node.textContent === FIXABLE.summary);
    assert.equal(summary?.getAttribute("data-hover-label"), FIXABLE.summary);
    assert.ok(!summary?.className.includes("truncate"), "the summary wraps instead of cutting");
  });

  it("keeps everything typed and the stage while Settings is open over it, and reads the checks again on return", async () => {
    const { reads, client } = served(h.readiness([FIXABLE, PASSING]), h.readiness([PASSING, { ...FIXABLE, status: "pass" }]));
    const dialog = await h.openDialog(client);
    await dialog.rerender({ settingsFix: { open: () => undefined } });
    await reachChecks(dialog);
    assert.equal(reads.length, 1);
    await dialog.press("Set fiscal year");
    await dialog.rerender({ settingsFix: { open: () => undefined }, hidden: true });
    assert.equal(document.body.querySelector('[role="dialog"]') === null, true, "the dialog is not drawn behind Settings");
    assert.deepEqual(h.closed, [], "hiding is not closing");
    await dialog.rerender({ settingsFix: { open: () => undefined }, hidden: false });
    assert.equal(reads.length, 2, "the checks run again after Settings");
    assert.equal(dialog.stage(), "Start");
    assert.equal(dialog.disabled("Start run"), false, "the fixed check no longer blocks Start");
    await dialog.press("1 Input");
    assert.equal(dialog.typedInput().value, h.TYPED);
    assert.equal(window.sessionStorage.length, 0);
  });

  it("moves focus back to the check's row once the checks are read again", async () => {
    const { client } = served(h.readiness([FIXABLE, PASSING]), h.readiness([FIXABLE, PASSING]));
    const dialog = await h.openDialog(client);
    await dialog.rerender({ settingsFix: { open: () => undefined } });
    await reachChecks(dialog);
    await dialog.press("Set fiscal year");
    await dialog.rerender({ settingsFix: { open: () => undefined }, hidden: true });
    await dialog.rerender({ settingsFix: { open: () => undefined }, hidden: false });
    assert.equal(document.activeElement === fixButton("Set fiscal year"), true);
  });

  it("names the basic checks that passed and puts the rest in one last row", async () => {
    const { client } = served(h.readiness([
      { check: "fiscal.current", status: "pass" }, PASSING, { check: "browser.assets", status: "pass" },
      { check: "secrets.ucpath-sso", status: "pass" }, { check: "filesystem.health", status: "pass" },
    ]));
    const dialog = await h.openDialog(client);
    await reachChecks(dialog);
    const rows = checkRows();
    assert.deepEqual(rows, ["UCSD sign-in saved", "Browser tools", "Relay settings", "Other checks"]);
    assert.equal(passedMarks(), 4);
    assert.ok(!/\d of \d ready|checks? ready/u.test(dialog.text()), "no count of ready checks is drawn");
  });

  it("adds no Other checks row when nothing else passed", async () => {
    const { client } = served(h.readiness([PASSING, UNFIXABLE, WARNING]));
    const dialog = await h.openDialog(client);
    await reachChecks(dialog);
    const rows = checkRows();
    assert.equal(rows.at(-1), "Relay settings");
    assert.equal(rows.includes("Browser tools"), false, "a failed check is never listed as passed");
    assert.equal(passedMarks(), 1);
  });

  it("announces the result through one status region that holds Checking and then the result", async () => {
    const pending = Promise.withResolvers<ReturnType<typeof h.readiness>>();
    const slow = await h.openDialog(h.stubClient({ readPreflight: () => pending.promise }));
    await slow.type(h.TYPED);
    await slow.press("Next");
    const region = document.body.querySelector('section[aria-label="Checks"] [role="status"]');
    assert.ok(region?.textContent?.includes("Checking"));
    await act(async () => { pending.resolve(h.readiness([PASSING, UNFIXABLE])); });
    const after = document.body.querySelector('section[aria-label="Checks"] [role="status"]');
    assert.equal(after === region, true, "the same live region is updated, not replaced");
    assert.match(after?.textContent ?? "", /1 check failed/u);
  });
});

describe("asking for a re-check", () => {
  const missing = (rerun: () => Promise<never>) => {
    let reruns = 0;
    const client = h.stubClient({
      readPreflight: async () => ({ state: "unavailable", reason: "The runtime is restarting." }),
      launchSettings: async () => FIXTURE_LAUNCH_SETTINGS,
      preflightScopes: async () => WorkflowBootstrapPrimitiveSchema.array().parse(FIXTURE_BOOTSTRAP.workflows),
      rerunPreflight: async () => { reruns += 1; return rerun(); },
    });
    return { client, reruns: () => reruns };
  };

  it("asks once per open dialog, only from Checks, and not again on a return to Checks", async () => {
    const served = missing(async () => { throw new Error("refused"); });
    const dialog = await h.openDialog(served.client);
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
    assert.equal(served.reruns(), 0, "opening the dialog asks for no re-check");
    await reachChecks(dialog);
    assert.equal(served.reruns(), 1);
    await dialog.press("1 Input");
    await dialog.press("Next");
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
    assert.equal(served.reruns(), 1, "a second visit to Checks only reads");
  });

  it("checks Separations on the first visit after Person Lookup was checked in the same dialog", async () => {
    const reruns: string[] = [];
    const prepared = new Set<string>();
    const ready = h.READY;
    assert.ok(ready.state === "present");
    const client = h.stubClient({
      readPreflight: async selection => selection !== undefined && prepared.has(selection.workflowId) ? ready
        : { state: "unavailable", code: "PREFLIGHT_EVIDENCE_MISSING", reason: "This workflow has no readiness report yet." },
      launchSettings: async () => FIXTURE_LAUNCH_SETTINGS,
      preflightScopes: async () => WorkflowBootstrapPrimitiveSchema.array().parse(FIXTURE_START_PICKER_BOOTSTRAP.workflows),
      rerunPreflight: async request => {
        const command = PreflightRerunCommandRequestSchema.parse(request);
        const workflowId = command.target.selection?.workflowId;
        assert.ok(workflowId);
        reruns.push(workflowId);
        prepared.add(workflowId);
        return { state: "completed", commandId: command.commandId, report: ready.report };
      },
    });
    const separations = DESCRIPTORS.find(flow => flow.id === "separations");
    assert.ok(separations?.surfaces.inputRun);
    const other = { ...h.WORKFLOWS[0], workflowId: separations.id, label: separations.label, version: separations.version,
      steps: projectStartSteps(separations), inputRun: { state: "present" as const, surface: separations.surfaces.inputRun } };
    const dialog = await h.openDialog(client, { workflows: [h.WORKFLOWS[0], other], panelWorkflowId: h.WORKFLOW_ID });
    await reachChecks(dialog);
    assert.match(dialog.text(), /All checks passed/u);
    const pick = async (label: string) => {
      const button = [...document.body.querySelectorAll<HTMLButtonElement>('nav[aria-label="Workflow"] button')].find(node => node.textContent?.includes(label));
      assert.ok(button, label);
      await act(async () => button.click());
      for (let wait = 0; wait < 6; wait += 1) await h.settle();
    };
    await pick(other.label);
    await reachChecks(dialog, "4502");
    assert.match(dialog.text(), /All checks passed/u);
    assert.deepEqual(reruns, [h.WORKFLOW_ID, separations.id]);

    prepared.delete(h.WORKFLOW_ID);
    await pick(h.WORKFLOWS[0].label);
    await reachChecks(dialog);
    assert.match(dialog.text(), /This workflow has no readiness report yet/u);
    assert.doesNotMatch(dialog.text(), /All checks passed/u, "Separations' checks never stand for this workflow's");
    await dialog.rerender({ hidden: true });
    await dialog.rerender({ hidden: false });
    assert.deepEqual(reruns, [h.WORKFLOW_ID, separations.id], "an already checked workflow gets no second automatic check");
    await dialog.press("1 Input");
    await dialog.rerender({ open: false });
    await dialog.rerender({ open: true });
    await reachChecks(dialog);
    assert.deepEqual(reruns, [h.WORKFLOW_ID, separations.id, h.WORKFLOW_ID], "a reopened dialog can check the workflow again");
  });

  it("shows one message and Retry when the re-check is refused", async () => {
    const served = missing(async () => { throw new Error("refused"); });
    const dialog = await reachChecksWith(served.client);
    const alerts = [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent ?? "");
    assert.deepEqual(alerts, ["Relay could not finish checking this run"]);
    assert.ok(checksRetry());
    assert.doesNotMatch(dialog.text(), /Checks are unavailable/u);
    assert.equal(dialog.disabled("Start run"), true);
  });

  it("reports a real readiness read failure without automatically running checks", async () => {
    let reruns = 0;
    const dialog = await reachChecksWith(h.stubClient({
      readPreflight: async () => ({ state: "unavailable", code: "PREFLIGHT_READ_FAILED", reason: "Protected settings presence could not be verified." }),
      launchSettings: async () => FIXTURE_LAUNCH_SETTINGS,
      preflightScopes: async () => WorkflowBootstrapPrimitiveSchema.array().parse(FIXTURE_BOOTSTRAP.workflows),
      rerunPreflight: async () => { reruns += 1; throw new Error("Readiness report could not be read"); },
    }));
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Protected settings presence could not be verified/u);
    assert.equal(dialog.disabled("Start run"), true);
    assert.equal(reruns, 0);
  });
});
async function reachChecksWith(client: Parameters<typeof h.openDialog>[0]) {
  const dialog = await h.openDialog(client);
  await reachChecks(dialog);
  return dialog;
}

describe("a refused re-check through the real client", () => {
  const ACTIVE = { state: "active", profileId: "00000000-0000-4000-8000-000000000001", epoch: 1, duoState: "ready" };
  async function served(rerunStatus: number, rerunBody?: unknown) {
    const reports: unknown[] = [];
    const real = createDashboardClient({ baseUrl: "http://relay.test", surface: () => "app", fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/profile/state") return Response.json(ACTIVE);
      if (path === "/api/v1/debug/errors") {
        assert.equal(typeof init?.body, "string");
        if (typeof init?.body !== "string") throw new Error("Expected a JSON error report");
        reports.push(JSON.parse(init.body));
        return Response.json({ state: "recorded" });
      }
      if (path === "/api/v1/preflight") return Response.json({ state: "unavailable", code: "PREFLIGHT_EVIDENCE_MISSING", reason: "Not checked yet." });
      if (path === "/api/v1/settings/editable" && new URL(url).searchParams.get("view") === "launch") return Response.json(FIXTURE_LAUNCH_SETTINGS);
      if (path === "/api/v1/bootstrap") return Response.json(FIXTURE_BOOTSTRAP);
      if (path === "/api/v1/preflight/rerun") {
        if (typeof rerunBody === "string") return new Response(rerunBody, { status: rerunStatus, headers: { "content-type": "application/json" } });
        return Response.json(rerunBody ?? { state: "error", code: rerunStatus === 429 ? "PREFLIGHT_RATE_LIMITED" : "PREFLIGHT_RERUN_FAILED",
          message: rerunStatus === 429 ? "Relay allows six readiness checks per minute." : "refused", retryable: true }, { status: rerunStatus });
      }
      throw new Error(`unexpected request ${path}`);
    } });
    await real.readProfileSession();
    const client = h.stubClient({ readPreflight: real.readPreflight.bind(real), launchSettings: real.launchSettings.bind(real),
      preflightScopes: real.preflightScopes?.bind(real), rerunPreflight: real.rerunPreflight.bind(real) });
    return { reports, client };
  }
  async function openSettled(client: Parameters<typeof h.openDialog>[0], reports: readonly unknown[]) {
    const dialog = await h.openDialog(client);
    await dialog.type(h.TYPED);
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
    await new Promise(resolve => setTimeout(resolve, 50));
    return { dialog, before: reports.length };
  }
  async function toChecks(dialog: Awaited<ReturnType<typeof h.openDialog>>) {
    await dialog.press("Next");
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
    assert.equal(dialog.stage(), "Start");
  }

  it("shows one notice and sends no error report when the server turns the re-check away (429)", async () => {
    const { reports, client } = await served(429);
    const { dialog, before } = await openSettled(client, reports);
    await toChecks(dialog);
    await new Promise(resolve => setTimeout(resolve, 50));
    const alerts = [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent ?? "");
    assert.deepEqual(alerts, ["Relay allows six readiness checks per minute"]);
    assert.ok(checksRetry());
    assert.equal(dialog.disabled("Start run"), true);
    assert.equal(reports.length, before, "the turned-away re-check sends no report");
  });

  it("still reports an unexpected re-check failure (500)", async () => {
    const { reports, client } = await served(500);
    const { dialog, before } = await openSettled(client, reports);
    await toChecks(dialog);
    await vi.waitFor(() => assert.equal(reports.length, before + 1));
    assert.match(JSON.stringify(reports[before]), /"status":500\b/u);
    assert.equal(document.querySelector('section[aria-label="Checks"] [role="alert"]')?.textContent, "Could not run checks");
    assert.ok(checksRetry());
  });

  it("explains a mismatched rerun response and keeps Start disabled", async () => {
    const workflow = WorkflowBootstrapPrimitiveSchema.array().parse(FIXTURE_BOOTSTRAP.workflows).find(candidate => candidate.id === h.WORKFLOW_ID);
    assert.ok(workflow);
    const { client, reports } = await served(200, {
      state: "completed", commandId: "00000000-0000-4000-8000-000000000002",
      report: { ...healthyDashboardPreflightReport(manualClock(new Date("2026-11-17T12:00:00Z"))),
        configFingerprint: FIXTURE_EDITABLE_SETTINGS.activeConfigFingerprint, descriptorFingerprint: workflow.descriptorFingerprint },
    });
    const { dialog } = await openSettled(client, reports);
    await toChecks(dialog);
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /^The response did not match the request$/u);
    assert.equal(dialog.disabled("Start run"), true);
  });

  it.each([
    { problem: "schema-invalid JSON", body: { state: "completed", commandId: "00000000-0000-4000-8000-000000000002", report: {} } },
    { problem: "malformed JSON", body: '{"state":' },
  ])("explains an HTTP 200 rerun response with $problem and keeps Start disabled", async ({ body }) => {
    const { client, reports } = await served(200, body);
    const { dialog } = await openSettled(client, reports);
    await toChecks(dialog);
    const alerts = [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent ?? "");
    assert.deepEqual(alerts, ["Relay received an invalid readiness response"]);
    assert.ok(checksRetry());
    assert.equal(dialog.disabled("Start run"), true);
  });
});
