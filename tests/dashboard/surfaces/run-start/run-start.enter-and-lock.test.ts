// @vitest-environment jsdom
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { act, createElement, useRef, type ReactElement } from "react";
import { afterEach, describe, it, vi } from "vitest";
import { useRoute, type PopstateRouteHandler } from "../../../../src/dashboard/app/navigation/route-history-model.js";
import { ViewNavigationProvider } from "../../../../src/dashboard/app/navigation/view-navigation.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema } from "../../../../src/models/dashboard/rerun-warning.js";
import { StartPlanRequestSchema, type StartPlanRequest } from "../../../../src/models/dashboard/start-plan.js";
import { projectWorkbookCompatibility } from "../../../../src/models/dashboard/workbook-library.js";
import { OcrSourceUploadSchema } from "../../../../src/models/ocr/review.js";
import { CommandResultSchema, type CommandResult } from "../../../../src/rules/commands/commands.js";
import { RUN_DIALOG_REFERENCE_READS } from "../../../support/fixtures/dashboard/run-dialog-reference-fixtures.js";
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from "../../../support/fixtures/dashboard/fixture-chatgpt-account.js";
import { RUN_DIALOG_DRY_RUN_CATALOG, RUN_DIALOG_PDF_CATALOG, RUN_DIALOG_REFERENCE_CATALOG, RUN_DIALOG_RERUN_SOURCE, runDialogRerunSnapshot } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { h, typed, servedIn, snapshot, settleAll, settleLong, planFor } from "./run-start.dialog-plan.js";

afterEach(h.cleanup);

const CASES = ["typed", "pdf", "spreadsheet", "failed spreadsheets", "rerun", "rerun values"] as const;
type Case = typeof CASES[number];
const isRerun = (kind: Case) => kind === "rerun" || kind === "rerun values";
const WORKFLOW: Readonly<Record<Case, RunStartWorkflow>> = { typed, pdf: servedIn(RUN_DIALOG_PDF_CATALOG),
  spreadsheet: servedIn(RUN_DIALOG_REFERENCE_CATALOG), "failed spreadsheets": { ...typed, workbookCheck: { id: "reference-check", keyFieldId: "eid" } }, rerun: typed, "rerun values": servedIn(RUN_DIALOG_DRY_RUN_CATALOG) };

const FAILED_READS: Partial<DashboardClient> = { workbookList: async () => [], workbookTypes: async () => [], workbookCompatibility: async () => projectWorkbookCompatibility([], []),
  workbookCatalog: async () => { throw new Error("unreachable"); } };

const firstStage = (kind: Case) => isRerun(kind) ? "Steps" : "Input";

async function openFilled(kind: Case, served: Partial<DashboardClient>, wrap?: (dialog: ReactElement) => ReactElement) {
  const workflow = WORKFLOW[kind];
  const dialog = await h.openDialog(h.stubClient({ ...(kind === "spreadsheet" ? RUN_DIALOG_REFERENCE_READS : {}), ...(kind === "failed spreadsheets" ? FAILED_READS : {}),
    uploadOcrSource: async request => OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: h.ACTOR_ID, uploadedAt: "2026-08-03T00:00:00.000Z",
      artifact: { id: "00000000-0000-4000-8000-000000000001", mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } }),
    ...served,
    rerunValues: async () => kind === "rerun values" ? runDialogRerunSnapshot() : { state: "available", snapshot },
    previewRerunWarnings: async request => RerunWarningWireSchema.parse({ workflowId: workflow.workflowId,
      rerun: { source: RerunWarningRequestSchema.parse(request).source, warnings: [], warningDigest: h.HASH } }),
  }), { workflows: [workflow], panelWorkflowId: workflow.workflowId, ...(isRerun(kind) ? { rerunSource: RUN_DIALOG_RERUN_SOURCE } : {}) }, undefined, wrap);
  await settleAll();
  if (kind === "typed" || kind === "spreadsheet" || kind === "failed spreadsheets") await dialog.type(h.TYPED);
  if (kind === "spreadsheet") { await h.chooseReference("Roster"); await settleAll(); }
  if (kind === "pdf") await attachPdf("one");
  return dialog;
}
async function attachPdf(name: string) {
  const bytes = new TextEncoder().encode(`%PDF ${name}`), file = new File([bytes], `${name}.pdf`, { type: "application/pdf" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
  const input = document.querySelector<HTMLInputElement>('input[type="file"]'); assert.ok(input);
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  await settleAll();
}
type Opened = Awaited<ReturnType<typeof openFilled>>;

async function toStart(dialog: Opened, kind: Case) {
  await dialog.press("Next");
  assert.equal(dialog.stage(), "Start");
  if (kind === "pdf") {
    const form = document.querySelector<HTMLInputElement>('input[type="radio"][value="w4"]'); assert.ok(form, "the Form choice");
    await act(async () => form.click());
  }
  if (customizes(kind)) await dialog.press("Customize steps");
  await settleAll();
}
const customizes = (kind: Case) => kind === "typed" || kind === "failed spreadsheets";
const lastStage = (kind: Case) => customizes(kind) ? "Steps" : "Start";
async function toLast(dialog: Opened, kind: Case) {
  if (!customizes(kind)) return;
  await dialog.press("Next");
  assert.equal(dialog.stage(), "Steps");
  await settleAll();
}
const startLabel = (kind: Case) => kind === "spreadsheet" ? "Start run" : "Start live run";

it.each(["pdf", "spreadsheet"] as const)("retains the %s selection and options across Account review", async kind => {
  const pending = Promise.withResolvers<typeof h.READY>();
  const refreshed = Promise.withResolvers<typeof FIXTURE_CHATGPT_OCR_AVAILABLE>();
  let provider = Promise.resolve(FIXTURE_CHATGPT_OCR_AVAILABLE);
  const plans: StartPlanRequest[] = [];
  let readiness = pending.promise;
  const dialog = await openFilled(kind, {
    readPreflight: () => readiness,
    checkChatGptAccount: (_signal, options) => {
      assert.equal(options?.fresh, true);
      return provider;
    },
    submitStartPlan: async request => {
      plans.push(StartPlanRequestSchema.parse(request));
      return planFor(request);
    },
    executeCommand: async () => h.APPLIED,
  });
  const fixes: unknown[] = [];
  const props = { settingsFix: { duoNotSetUp: true, open: (section: string, target?: string) => fixes.push([section, target]) } };
  await dialog.rerender(props);
  await toStart(dialog, kind);
  await dialog.chooseBrowserMode("headless");
  await act(async () => pending.resolve(h.readiness([{ check: "browser.duo-key", status: "fail" }])));
  assert.deepEqual(fixes, [["account", "security.duo"]]);
  await dialog.rerender({ ...props, hidden: true });
  readiness = Promise.resolve(h.READY);
  provider = refreshed.promise;
  await dialog.rerender({ settingsFix: { ...props.settingsFix, duoNotSetUp: false } });
  assert.equal(dialog.stage(), "Start");
  if (kind === "pdf") {
    assert.equal(dialog.disabled(startLabel(kind)), true);
    assert.equal(await dialog.enter({ on: document.body }), false);
    await act(async () => refreshed.resolve(FIXTURE_CHATGPT_OCR_AVAILABLE));
    await settleAll();
    assert.equal(dialog.disabled(startLabel(kind)), false);
  }
  assert.equal(plans.length, 0);
  await dialog.press(startLabel(kind));
  await settleAll();
  assert.equal(plans.length, 1);
  assert.equal(plans[0].browserMode, "headless");
  if (kind === "pdf") {
    assert.match(JSON.stringify(plans[0].submissions), /"fileName":"one\.pdf"/u);
    assert.match(JSON.stringify(plans[0].submissions), /"form":"w4"/u);
  } else assert.equal(plans[0].workbookReferences?.[0].sheetId, "first");
});

const PRIMARY = /^(Next|Start (live |dry )?run( again)?)$/u;
const FOCUSABLE = 'a[href], button, input:not([type="hidden"]):not([hidden]), textarea, select, [tabindex]';
function controls(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(`.launch-dialog :is(${FOCUSABLE})`)]
    .filter(node => !node.matches(":disabled") && !(node instanceof HTMLButtonElement && PRIMARY.test(node.textContent?.trim() ?? "")));
}
const nameOf = (node: Element) => `${node.tagName.toLowerCase()} ${node.getAttribute("role") ?? node.getAttribute("type") ?? ""} ${node.getAttribute("aria-label") ?? node.getAttribute("value") ?? node.textContent ?? ""}`.trim();

describe("Enter on a focused control", () => {
  it.each(CASES)("never plans or starts a run in the %s dialog", async kind => {
    const calls: string[] = [];
    const dialog = await openFilled(kind, {
      submitStartPlan: async () => { calls.push("plan"); return new Promise(() => undefined); },
      executeCommand: async () => { calls.push("command"); return h.APPLIED; },
    });
    const walked: string[] = [];
    for (const stage of [firstStage(kind), "Start", ...(customizes(kind) ? ["Steps"] : [])]) {
      if (stage === "Start") await toStart(dialog, kind);
      if (stage === "Steps") await toLast(dialog, kind);
      assert.equal(dialog.disabled(stage !== lastStage(kind) ? "Next" : startLabel(kind)), false, `${stage} is ready to go on, so Enter could act: ${dialog.text()}`);
      for (let index = 0; index < controls().length; index += 1) {
        const node = controls()[index];
        const name = nameOf(node);
        node.focus();
        await dialog.enter({ on: node });
        walked.push(name);
        assert.deepEqual(calls, [], `Enter on ${stage}: ${name} asked for a run`);
        if (dialog.stage() !== stage) {
          assert.notEqual(stage, lastStage(kind));
          assert.match(name, /^(textarea|input)/u, `${name} continued`);
          assert.doesNotMatch(name, /radio|switch|checkbox/u);
          await dialog.press(h.buttons().map(h.buttonName).find(name => name.endsWith(` ${stage}`)) ?? stage);
        }
      }
    }
    for (const expected of [/headless/u, /Priority|switch|checkbox/u, ...(kind === "pdf" ? [/i9/u, /w4/u] : [])]) {
      assert.ok(walked.some(name => expected.test(name)), `${String(expected)} was walked: ${walked.join(" | ")}`);
    }
    await dialog.enter({ on: document.body });
    await settleAll();
    assert.deepEqual(calls, ["plan"]);
  });

  it("ignores a held Enter that carries over from Next onto Start", async () => {
    const calls: string[] = [];
    const dialog = await openFilled("typed", { submitStartPlan: async () => { calls.push("plan"); return new Promise(() => undefined); } });
    await dialog.enter();
    await settleAll();
    assert.equal(dialog.stage(), "Start");
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true })); });
    await settleAll();
    assert.deepEqual(calls, []);
  });
});

const USABLE = (node: HTMLElement) => ["Close", "Clear search"].includes(node.getAttribute("aria-label") ?? node.textContent?.trim() ?? "")
  || node.matches('input[type="search"], input[aria-label*="workflow" i]') || node.closest('section[aria-label="Checks"]') !== null;
function openControls(): string[] {
  return [...document.querySelectorAll<HTMLElement>(`.launch-dialog :is(${FOCUSABLE}, [role="combobox"], [role="spinbutton"])`)]
    .filter(node => !USABLE(node) && !node.matches(':disabled, [aria-disabled="true"], [data-disabled], [tabindex="-1"]')).map(nameOf);
}
const chosen = (label: string) => document.querySelector(`[data-run-choice="${label}"]`)?.textContent;

describe("a start whose command is held", () => {
  it.each(CASES)("locks every control that could move the request, in the %s dialog, opens them after a lost answer and sends the same command again", async kind => {
    const sent: unknown[] = [];
    const commands: unknown[] = [];
    const replies: PromiseWithResolvers<CommandResult>[] = [];
    const dialog = await openFilled(kind, {
      submitStartPlan: async request => { sent.push(request); return planFor(request); },
      executeCommand: command => {
        const reply = Promise.withResolvers<CommandResult>();
        commands.push(command);
        replies.push(reply);
        return reply.promise;
      },
    });
    assert.ok(openControls().length > 0, "the first page is open before the start");
    if (kind === "failed spreadsheets") assert.ok(openControls().some(name => /Retry/u.test(name)), "the failed read offers Retry before the start");
    await toStart(dialog, kind);
    assert.ok(openControls().some(name => /headless/u.test(name)), "Start is open before the start");
    await dialog.chooseBrowserMode("headless");
    await toLast(dialog, kind);
    await dialog.press(startLabel(kind));
    await settleAll();
    assert.equal(replies.length, 1, `the command is out: ${dialog.text()}`);

    assert.deepEqual(openControls(), [], lastStage(kind));
    assert.equal(document.querySelectorAll('.launch-content input[type="radio"]').length, 0, "no choice is offered while its changes are refused");
    if (!customizes(kind)) assert.equal(chosen("Browser mode"), "Hidden");
    if (kind === "pdf") assert.equal(chosen("Form"), "W-4");

    await act(async () => { replies[0].reject(new Error("connection lost")); });
    await vi.waitFor(() => assert.ok(openControls().length > 0), { timeout: 10_000 });
    assert.doesNotMatch(dialog.text(), /not confirmed|readback|Replay/iu);
    await dialog.press(`1 ${firstStage(kind)}`);
    assert.equal(dialog.stage(), firstStage(kind));
    assert.ok(openControls().length > 0, "the first page is open again");
    await dialog.press("Next");
    await toLast(dialog, kind);
    await dialog.press(startLabel(kind));
    await settleAll();
    assert.equal(replies.length, 2, `the command is out again: ${dialog.text()}`);
    assert.deepEqual(commands[1], commands[0]);
    assert.deepEqual(openControls(), [], lastStage(kind));

    assert.equal(sent.length, 1);
    await act(async () => { replies[1].resolve(h.APPLIED); await Promise.resolve(); });
    await settleLong();
    assert.deepEqual(h.closed, [false], "the applied reply closed the dialog");
  });

  it.each(["answers", "fails"] as const)("lands its reply when a spreadsheet read that was out %s under it", async outcome => {
    const catalog = Promise.withResolvers<never[]>();
    const reply = Promise.withResolvers<CommandResult>();
    let sent = 0;
    const dialog = await openFilled("failed spreadsheets", {
      workbookCatalog: () => catalog.promise,
      submitStartPlan: async request => planFor(request),
      executeCommand: () => { sent += 1; return reply.promise; },
    });
    await toStart(dialog, "failed spreadsheets");
    await toLast(dialog, "failed spreadsheets");
    await dialog.press(startLabel("failed spreadsheets"));
    await settleAll();
    assert.equal(sent, 1);
    await act(async () => { if (outcome === "answers") catalog.resolve([]); else catalog.reject(new Error("unreachable")); });
    await settleLong();
    assert.deepEqual(h.closed, [], "the command is still out");
    await act(async () => { reply.resolve(h.APPLIED); await Promise.resolve(); });
    await settleLong();
    assert.deepEqual(h.closed, [false], "the applied reply closed the dialog");
  });
});

function Routed({ children }: { readonly children?: ReactElement }) {
  const handler = useRef<PopstateRouteHandler | undefined>(undefined);
  const [route, setRoute] = useRoute(handler);
  return createElement(ViewNavigationProvider, { route, setRoute, children });
}
async function browserBack() {
  await act(async () => {
    const popped = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
    window.history.back();
    await popped;
  });
  await settleAll();
}

describe("a rebuilt plan whose PDFs changed on Input", () => {
  afterEach(() => { window.history.replaceState(null, "", "/"); });

  it.each(["is pending", "failed"] as const)("is gone when browser Back returns to Start while the added upload %s", async outcome => {
    window.history.replaceState(null, "", "/");
    const planned: StartPlanRequest[] = [], uploads: string[] = [];
    let commands = 0;
    const upload = Promise.withResolvers<void>();
    const dialog = await openFilled("pdf", {
      uploadOcrSource: async request => {
        uploads.push(request.fileName);
        if (uploads.length > 1) await upload.promise;
        return OcrSourceUploadSchema.parse({ fileName: request.fileName, uploadedBy: h.ACTOR_ID, uploadedAt: "2026-08-03T00:00:00.000Z",
          artifact: { id: `00000000-0000-4000-8000-00000000000${String(uploads.length)}`, mediaType: "application/pdf", bytes: request.bytes.length, sha256: createHash("sha256").update(request.bytes).digest("hex") } });
      },
      submitStartPlan: async request => { planned.push(StartPlanRequestSchema.parse(request)); return planFor(request); },
      executeCommand: () => {
        commands += 1;
        return commands > 1 ? new Promise<CommandResult>(() => undefined) : Promise.resolve(CommandResultSchema.parse({ state: "rejected",
          commandId: "3a000000-0000-4000-8000-000000000001", code: "RUN_START_PLAN_EXPIRED", message: "Expired." }));
      },
    }, dialog => createElement(Routed, null, dialog));
    await toStart(dialog, "pdf");
    await dialog.press(startLabel("pdf"));
    await settleLong();
    assert.equal(planned.length, 2, "the expired plan was rebuilt");
    assert.ok(h.planIsDrawn());

    await dialog.press("1 Input");
    assert.equal(dialog.stage(), "Input");
    await attachPdf("two");
    if (outcome === "failed") { await act(async () => { upload.reject(new Error("refused")); }); await settleLong(); }
    assert.deepEqual(uploads, ["one.pdf", "two.pdf"]);
    await browserBack();
    assert.equal(dialog.stage(), "Start", "browser Back revisited Start");
    assert.equal(h.planIsDrawn(), false, "the plan for the old PDFs is gone");
    assert.equal(dialog.disabled(startLabel("pdf")), true);
    await dialog.enter({ on: document.body });
    await settleLong();
    assert.equal(commands, 1, "the old plan was not submitted");
    assert.equal(planned.length, 2, "no plan was asked for without the added PDF");
    if (outcome === "failed") return;

    await act(async () => { upload.resolve(); });
    await settleLong();
    await dialog.press(startLabel("pdf"));
    await settleLong();
    assert.equal(planned.length, 3, "Start planned again");
    assert.match(JSON.stringify(planned[2].submissions), /one\.pdf.*two\.pdf/u);
  });
});
