import assert from "node:assert/strict";
import { act, createElement } from "react";
import { withScopedDom } from "./compose.assistant-dom.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { projectRunLogs, readRunLogs } from "../../../../../src/dashboard/state/run-log-adapter.js";
import { runStatusTimeline, type LogTimelineStage } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import type { QueueSurfaceWire } from "../../../../../src/models/dashboard/projection.js";
import { rowPresentation } from "../../../../../src/dashboard/surfaces/queue/queue-row-model.js";

async function withTimeline(base: string, stages: readonly LogTimelineStage[], check: (host: HTMLElement) => void | Promise<void>) {
  await withScopedDom({ html: '<div id="root"></div>', url: base, resizeObserver: true }, () => createElement("div"), async ({ host, root }) => {
    const { LogTimeline } = await import("../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline.js");
    const { TooltipProvider } = await import("../../../../../src/dashboard/ds/ui.js");
    await act(async () => root.render(createElement(TooltipProvider, null, createElement(LogTimeline, { stages, onJump: () => undefined }))));
    await check(host);
  });
}

async function assertSeparationTimeline(base: string, queue: readonly QueueSurfaceWire[]) {
  const row = queue.find(candidate => candidate.workflowId === "separations" && candidate.status === "blocked");
  assert.ok(row);
  const client = createDashboardClient({ baseUrl: base });
  const snapshot = await readRunLogs(client, { row, workflowLabel: "Separations" }, new AbortController().signal);
  const { timeline, steps } = projectRunLogs(snapshot, client);
  assert.deepEqual(row.pipeline.map(step => step.state), ["done", "done", "done", "done", "done", "active", "pending"]);
  assert.ok(steps.some(step => step.entries.some(entry => entry.kind === "decision" && entry.decision.state === "parked")));
  const stages = runStatusTimeline(timeline, row.status, snapshot.detail.decision?.type);
  await withTimeline(base, stages, async host => {
    const cells = Array.from(host.querySelectorAll("nav [data-stage]"));
    assert.deepEqual(cells.slice(1, 6).map(cell => [cell.querySelector("[data-one-line]")?.textContent, cell.getAttribute("data-stage")]), [
      ["Check", "completed"], ["Timecard", "completed"], ["Approve", "completed"], ["Terminations", "completed"], ["UCPath", "active"],
    ]);
    assert.ok(timeline.slice(1, 5).every(stage => stage.durationLabel !== undefined));
    assert.equal(cells[5].querySelector("[data-step]")?.textContent, "In progress");
    assert.deepEqual(cells.slice(1, 5).map(cell => cell.querySelector("[data-step]")?.textContent),
      timeline.slice(1, 5).map(stage => stage.durationLabel));
    assert.equal(host.querySelector('[aria-current="step"] [data-one-line]')?.textContent, "UCPath");
    const approve = cells[3].querySelector("button");
    assert.ok(approve);
    await act(async () => approve.focus());
    const rows = host.ownerDocument.querySelectorAll(".log-step-card-rows li");
    assert.deepEqual(Array.from(rows, item => item.querySelector("span")?.textContent).slice(0, 3),
      ["Identity Comparison", "Identity Approval", "Approval Check"]);
    assert.ok(rows[1].querySelector("svg.lucide-minus"));
    assert.equal(rows[1].querySelector("span:last-child")?.textContent, "<1s");
    assert.ok(rows[3].querySelector("svg.lucide-check"));
    assert.ok(rows[0].querySelector("svg.lucide-check") && rows[2].querySelector("svg.lucide-check"));
  });
  assert.deepEqual(snapshot.detail.timeline.events.find(event => event.native?.nodeId === "identity-approval")?.notRun,
    { state: "present", reason: "condition-false" });
  assert.deepEqual(timeline[3].substeps.map(step => step.state), ["completed", "skipped", "completed", "completed", "skipped"]);
  assert.deepEqual(timeline[5].substeps.map(step => step.state), ["active", "pending"]);
}

const running = [
  ["person-lookup", 2, 4], ["ucpath-transaction-lookup", 1, 1], ["onbase-lookup", 1, 1], ["separations", 2, 7],
  ["i9-check-start", 2, 4], ["onboarding", 5, 7], ["work-study", 1, 2], ["emergency-contact", 1, 2],
  ["oath-signature", 2, 3], ["oath-upload", 2, 3],
] as const;

export async function assertSeededTimelines(base: string, queue: readonly QueueSurfaceWire[]) {
  await assertSeparationTimeline(base, queue);
  const client = createDashboardClient({ baseUrl: base });
  for (const [workflow, current, total] of running) {
    const row = queue.find(candidate => candidate.workflowId === workflow && candidate.status === "running");
    assert.ok(row, workflow);
    assert.equal(rowPresentation(row).steps?.count, `${String(current)} of ${String(total)}`, workflow);
    assert.deepEqual(row.pipeline.flatMap((step, i) => step.state === "active" ? [i + 1] : []), [current], workflow);
    const snapshot = await readRunLogs(client, { row, workflowLabel: workflow }, new AbortController().signal);
    const { timeline, steps } = projectRunLogs(snapshot, client);
    assert.deepEqual(timeline.flatMap((step, i) => step.state === "active" ? [i + 1] : []), [current], workflow);
    const active = timeline[current - 1].substeps.filter(step => step.state === "active");
    assert.equal(active.length, 1, workflow);
    if (workflow === "i9-check-start") {
      assert.equal(active[0].label, "Match selected roster rows");
      assert.ok(timeline[0].substeps.some(step => step.id === "read-documents" && step.state === "completed"));
    }
    if (workflow === "oath-upload") {
      assert.equal(active[0].label, "Verify every approved signer");
      assert.deepEqual(timeline[0].substeps.map(step => step.state), ["skipped", "completed", "completed", "completed"]);
      assert.ok(timeline[1].substeps.some(step => step.id === "members" && step.state === "completed"));
    }
    if (workflow === "onboarding") {
      assert.ok(active[0].id.startsWith("reference-fields-"));
      assert.ok(timeline[4].substeps.some(step => step.state === "pending"));
      const prior = timeline.slice(0, 4).flatMap(step => step.substeps);
      assert.deepEqual(prior.filter(step => ["roster-choice", "i9-lookup-child", "hire-review"].includes(step.id)).map(step => [step.id, step.state]),
        [["roster-choice", "skipped"], ["i9-lookup-child", "skipped"], ["hire-review", "skipped"]]);
      const fields = steps.flatMap(step => step.entries.flatMap(entry => entry.kind === "fields" ? entry.fields : []));
      assert.ok(fields.some(field => field.label === "Hire match" && field.value === "Existing person"));
      assert.ok(fields.some(field => field.label === "I-9 lookup" && field.value === "Not required"));
      assert.ok(!fields.some(field => field.label === "I-9 status"));
      await withTimeline(base, timeline, host => {
        assert.deepEqual(Array.from(host.querySelectorAll("nav [data-stage]"), cell => cell.getAttribute("data-stage")),
          ["completed", "completed", "completed", "completed", "active", "pending", "pending"]);
      });
    }
  }
  await assertOpenReview(base, queue);
}

async function assertOpenReview(base: string, queue: readonly QueueSurfaceWire[]) {
  const client = createDashboardClient({ baseUrl: base });
  const row = queue.find(candidate => candidate.workflowId === "separations" && candidate.status === "awaiting-approval" && candidate.operatorWait.state === "absent");
  assert.ok(row);
  const snapshot = await readRunLogs(client, { row, workflowLabel: "Separations" }, new AbortController().signal);
  const { timeline } = projectRunLogs(snapshot, client);
  assert.equal(snapshot.detail.gate.state, "open");
  assert.equal(row.pipeline[0].state, "blocked");
  assert.equal(timeline[0].state, "waiting");
  assert.equal(timeline[3].state, "pending");
  assert.ok(timeline[0].substeps.some(step => step.state === "waiting"));
  await withTimeline(base, runStatusTimeline(timeline, row.status, snapshot.detail.decision?.type), host => {
    assert.ok(host.querySelector('nav [data-stage="waiting"] [aria-current="step"] [data-step="Extract"]'));
    assert.ok(host.querySelector('nav [data-stage="pending"] [data-one-line]') !== null);
    assert.equal(host.querySelectorAll('nav [data-stage="active"]').length, 0);
  });
}
