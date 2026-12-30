// @vitest-environment jsdom
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { launchWorkflows, type RerunLaunchSource } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const world = createRunJourneyWorld();
const screen = createRunStartDialogHarness();
const workflowId = "salary-cost-transfer";
const entry = "10000001 09/13/2026 00012345";
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
type Journey = Awaited<ReturnType<typeof world.open>>;

afterEach(screen.cleanup);
afterEach(world.cleanup, 60_000);

async function openTransfer(relay: Journey, rerunSource?: RerunLaunchSource) {
  const boot = await relay.client.bootstrap();
  const workflows = launchWorkflows(parseWorkflows(boot.workflows)).filter(flow => flow.workflowId === workflowId);
  assert.equal(workflows.length, 1);
  assert.deepEqual(buildWorkflowCatalog(workflows), []);
  return screen.openDialog(relay.client, { workflows, panelWorkflowId: workflowId, ...(rerunSource === undefined ? {} : { rerunSource }) });
}

async function preview(relay: Journey, source?: RerunLaunchSource) {
  const index = relay.stored.runs().length;
  const form = await openTransfer(relay, source);
  if (!source) await form.type(entry);
  await relay.press(dialog, /^Next$/u);
  const toggle = await relay.waitFor(() => [...dialog()?.querySelectorAll<HTMLInputElement>('[role="switch"]') ?? []]
    .find(node => node.closest("label")?.textContent === "Dry run"), "Dry run");
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, true);
  assert.ok(toggle.closest(".ds-run-row")?.textContent?.includes("Checks payroll rows without saving a draft"));
  assert.equal(form.text().includes("Start live run"), false);
  await relay.press(dialog, /^Start dry run$/u);
  const run = await relay.waitFor(() => relay.stored.runs()[index], "the submitted preview");
  await screen.cleanup();
  return run.runId;
}

it("cancels incomplete transfer input, reopens, reruns a preview and refuses the wrong employment record without saving", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const relay = await world.open();
  assert.equal((await relay.client.readProfileSession()).state, "active");
  const form = await openTransfer(relay);
  assert.equal(form.disabled("Next"), true);
  await form.type("10000001 09/13/2026");
  await form.press("Close");
  await screen.cleanup();
  assert.deepEqual(relay.stored.runs(), []);
  const first = await preview(relay);
  await relay.ends(first, "done");
  const day = await relay.client.dashboardDay(systemClock.todayLocal());
  const row = day.queueSurfaces.find(item => item.runId === first);
  assert.ok(row && row.status === "done" && row.workflowId === workflowId);
  const next = await preview(relay, { runId: row.runId, expectedVersion: row.rowRevision });
  assert.notEqual(next, first);
  await relay.ends(next, "done");
  relay.breakUcpath();
  const wrong = await preview(relay);
  await relay.ends(wrong, "failed");
  assert.ok(relay.stored.failures().some(failure => failure.runId === wrong && failure.nodeId === "preview"));
  const { inbox, notice } = await vi.waitFor(async () => {
    const inbox = await relay.client.notificationSnapshot();
    const notice = inbox.find(row => row.kind === "notification" && row.trigger === "failed" && row.link?.kind === "failure" && row.link.runId === wrong);
    assert.ok(notice?.kind === "notification");
    return { inbox, notice };
  }, { timeout: 10_000 });
  assert.equal(notice.context.state, "workflow-only");
  assert.match(notice.context.workflow, /^Salary Cost Transfer/u);
  assert.doesNotMatch(JSON.stringify(inbox), /10000001|00012345/u);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 120_000);
