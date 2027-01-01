// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { projectWorkflowStartSteps } from "../../../../src/backend/runs/queries/bootstrap.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { StartCommandResultWireSchema } from "../../../../src/models/dashboard/start-command-result.js";
import { StartPlanRequestSchema, StartPlanWireSchema, type StartPlanRequest, type StartPlanWire } from "../../../../src/models/dashboard/start-plan.js";
import { ONBOARDING_ROSTER_FIELDS } from "../../../../src/models/workflows/onboarding/roster.js";
import { CommandAuditRecordSchema, CommandResultSchema, DashboardCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { syntheticOnboarding } from "../../../support/fixtures/onboarding-module.js";
import { singleAppliedRunId } from "../../../support/fixtures/operator-command-fixtures.js";
import { buttonsIn, createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";
import { chooseReference } from "../../../support/helpers/dashboard/run-start-dialog-controls.js";
import { JOURNEY_HIRE_EMAIL } from "../../../support/helpers/onboarding-journey-data.js";

const steps = projectWorkflowStartSteps(syntheticOnboarding.descriptor);
const capturedAt = "2026-08-03T17:30:00.000Z";
const queueDay = searchPartitionDay(new Date(capturedAt));
const world = createRunJourneyWorld("synthetic-onboarding");
afterEach(world.cleanup, 60_000);
type Session = Awaited<ReturnType<typeof world.open>>;

const dialog = () => document.querySelector('[role="dialog"]');
const message = () => dialog()?.textContent ?? "";
const start = () => buttonsIn(document).find(node => node.closest('[role="dialog"]') && node.textContent === "Start live run");
const uncertain = "The run may have started, check the Queue first";

async function reviewRehire(relay: Pick<Session, "show" | "press" | "waitFor" | "client">) {
  await relay.show(undefined, undefined, queueDay);
  await relay.press(() => document, /^Start run$/u);
  await relay.press(dialog, /^Onboarding$/u);
  const mode = await relay.waitFor(() => dialog()?.querySelector<HTMLInputElement>('input[type="radio"][name^="Hire mode-"][value="rehire"]'), "Rehire");
  await act(async () => { mode.click(); });
  await relay.waitFor(() => buttonsIn(document).find(node => node.textContent === "Add spreadsheet" && !node.disabled), "the saved roster picker");
  await chooseReference("Hire roster");
  await relay.waitFor(() => dialog()?.querySelector('table[aria-label="Saved spreadsheet rows"] tbody tr')?.textContent ===
    `People · Row 2${JOURNEY_HIRE_EMAIL}` ? true : undefined, "the saved hire row");
  assert.ok(mode.isConnected && mode.checked);
  await relay.press(dialog, /^Next$/u);
  await relay.waitFor(() => start()?.disabled === false ? true : undefined, "Start live run for Rehire");
  assert.doesNotMatch(message(), /The run may have started/u);
  const session = await relay.client.readProfileSession();
  assert.ok(session.state === "active");
  return session;
}

function loseFirstStartReply() {
  const send = globalThis.fetch;
  const commands: string[] = [];
  const reads: string[] = [];
  const requests: StartPlanRequest[] = [];
  const plans: StartPlanWire[] = [];
  const release = Promise.withResolvers<void>();
  let recorded = false;
  let applied = false;
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    if (path === "/api/v1/commands" && init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      const command = DashboardCommandRequestSchema.parse(JSON.parse(init.body));
      if (command.family !== "start") return send(url, init);
      commands.push(command.commandId);
      const response = await send(url, init);
      if (commands.length === 1) {
        const result = CommandResultSchema.parse(await response.json());
        applied = result.state === "applied" && result.commandId === command.commandId;
        throw new TypeError("Lost Start reply");
      }
      return response;
    }
    if (path.startsWith("/api/v1/start-commands/")) {
      reads.push(decodeURIComponent(path.slice("/api/v1/start-commands/".length)));
      const response = await send(url, init);
      const receipt = StartCommandResultWireSchema.parse(await response.clone().json());
      if (reads.length === 1) {
        recorded = receipt.state === "recorded" && receipt.result.state === "applied" && receipt.request.commandId === commands[0];
        await release.promise;
      }
      return response;
    }
    if (path === "/api/v1/start-plans" && init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      requests.push(StartPlanRequestSchema.parse(JSON.parse(init.body)));
      const response = await send(url, init);
      plans.push(StartPlanWireSchema.parse(await response.clone().json()));
      return response;
    }
    return send(url, init);
  });
  return { commands, reads, requests, plans, applied: () => applied, recorded: () => recorded, release: release.resolve };
}

function assertQueued(stored: Session["stored"], runId: string) {
  assert.deepEqual(stored.runs(), [{ runId, state: "queued", outcome: null }]);
  assert.deepEqual(stored.startOutcomes(), [{ workflow: "onboarding", state: "applied", code: null }]);
  assert.equal(stored.writeIntents(), 0);
  assert.deepEqual(stored.writeAttempts(), []);
}

it.each(["a new", "the same"] as const)("refuses the same Rehire in %s dashboard session without replaying a lost Start", async session => {
  const first = await world.open(undefined, capturedAt);
  first.worker.removeDuoSetup();
  const roster = await first.importSpreadsheet({ name: "Hire roster", sheet: "People", fields: ONBOARDING_ROSTER_FIELDS,
    rows: [[JOURNEY_HIRE_EMAIL, "Fixture Marie Hire", "Fix Hire", null, null]] });
  const trace = loseFirstStartReply();
  try {
    const before = await reviewRehire(first);
    await first.press(dialog, /^Start live run$/u);
    await first.waitFor(() => trace.recorded() && message().includes(uncertain) ? true : undefined, "the recorded receipt and unanswered Start notice");
    assert.ok(trace.applied());
    assert.equal(start()?.disabled, true);
    assert.equal(trace.commands.length, 1);
    assert.deepEqual([...trace.reads], [...trace.commands]);
    const [request] = trace.requests;
    assert.ok(request);
    assert.deepEqual(request.submissions, [{ email: JOURNEY_HIRE_EMAIL, mode: "rehire" }]);
    assert.deepEqual(request.workbookReferences, [{ ...roster, selectedRow: { sheetId: roster.sheetId, rowId: "row-2" } }]);
    assert.deepEqual(request.selectedStepKeys, steps.filter(step => step.includedByDefault).map(step => step.key));
    assert.equal(request.dryRun, false);
    const [plan] = trace.plans;
    assert.ok(plan);
    assert.equal(plan.planned.length, 1);
    assert.deepEqual(plan.refused, []);
    const receipts = first.stored.startReceipts();
    assert.equal(receipts.length, 1);
    const [receipt] = receipts;
    assert.ok(receipt);
    assert.deepEqual(trace.commands, [receipt.commandId]);
    assert.equal([...trace.plans].length, 1);
    const audit = CommandAuditRecordSchema.parse(JSON.parse(receipt.payload));
    assert.ok(audit.request.family === "start");
    assert.equal(audit.request.commandId, receipt.commandId);
    assert.equal(audit.result.state, "applied");
    assert.equal(audit.request.target.startPlanId, plan.startPlanId);
    const runId = singleAppliedRunId(audit.result);
    assertQueued(first.stored, runId);

    const fresh = session === "a new" ? await first.restart() : first;
    if (session === "a new") trace.release();
    const after = await reviewRehire(fresh);
    assert.equal(after.profileId, before.profileId);
    if (session === "a new") assert.ok(after.epoch > before.epoch);
    else {
      assert.equal(after.epoch, before.epoch);
      await act(async () => { trace.release(); });
      assert.equal(start()?.disabled, false);
      assert.ok(!message().includes(uncertain));
    }
    assert.deepEqual([...trace.reads], [receipt.commandId]);
    assert.deepEqual([...trace.commands], [receipt.commandId]);
    assert.equal([...trace.plans].length, 1);
    await fresh.press(dialog, /^Start live run$/u);
    await fresh.waitFor(() => message().includes(`People · Row 2: ${JOURNEY_HIRE_EMAIL} already has a run in progress`) ? true : undefined, "the active Rehire refusal");
    assert.equal(start()?.disabled, true);
    assert.doesNotMatch(message(), /The run may have started/u);
    await fresh.press(dialog, /^Go to queue$/u);
    await fresh.waitFor(() => dialog() === null ? true : undefined, "the Start dialog to close");
    const workflows = () => document.querySelector('nav[aria-label="Workflows"]');
    await fresh.press(workflows, /^Onboarding$/u);
    await fresh.waitFor(() => workflows()?.querySelector('button[aria-label="Onboarding"][aria-current="page"]'), "Onboarding selected in the Workflow rail");
    await fresh.waitFor(() => document.querySelector(`section[aria-label="Queue"] [data-demo-row-id="${runId}"]`), "the original Rehire in the Queue");
    assert.deepEqual(trace.requests, [request, request]);
    assert.equal(trace.plans.length, 2);
    const refusal = trace.plans[1];
    assert.ok(refusal);
    assert.notEqual(refusal.startPlanId, plan.startPlanId);
    assert.deepEqual(refusal.planned, []);
    assert.deepEqual(refusal.refused, [{ entry: 1, code: "active-run-exists", message: "This item already has an active run" }]);
    assert.deepEqual(trace.commands, [receipt.commandId]);
    assert.deepEqual(trace.reads, [receipt.commandId]);
    assert.deepEqual(fresh.stored.startReceipts(), receipts);
    assertQueued(fresh.stored, runId);
  } finally {
    trace.release();
  }
}, 180_000);
