import assert from "node:assert/strict";
import { act, createElement } from "react";
import { vi } from "vitest";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { createRowStore } from "../../../../../src/dashboard/client/subscriptions/row-store.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { withScopedDom } from "./compose.assistant-dom.js";
import type { RunLogProjection, RunLogSnapshot } from "../../../../../src/dashboard/state/run-log-adapter.js";
import type { LogTimelineStage, runStatusTimeline } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import type { QueueSurfaceWire } from "../../../../../src/models/dashboard/projection.js";

type Sample = RunLogProjection & Readonly<{ row: QueueSurfaceWire; snapshot: RunLogSnapshot }>;
type StageReader = (present: typeof runStatusTimeline) => readonly LogTimelineStage[];
export type SampleReader = (workflow: string, status: QueueSurfaceWire["status"]) => Promise<Sample>;

async function withTimeline(base: string, stages: StageReader, check: (host: HTMLElement) => void | Promise<void>) {
  await withScopedDom({ html: '<div id="root"></div>', url: base, resizeObserver: true }, () => createElement("div"), async ({ host, root }) => {
    const model = await import("../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js");
    const { LogTimeline } = await import("../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline.js");
    const { TooltipProvider } = await import("../../../../../src/dashboard/ds/ui.js");
    await act(async () => root.render(createElement(TooltipProvider, null, createElement(LogTimeline, { stages: stages(model.runStatusTimeline), onJump: () => undefined }))));
    await check(host);
  });
}

const statusStages = ({ row, snapshot, timeline }: Sample): StageReader => present => present(timeline, row.status, snapshot.detail.decision?.type);
const stageStates = (host: HTMLElement) => Array.from(host.querySelectorAll("nav [data-stage]"), cell => cell.getAttribute("data-stage"));

async function assertSeparationTimeline(base: string, sample: SampleReader) {
  const parked = await sample("separations", "blocked");
  const { row, snapshot, timeline, steps } = parked;
  assert.deepEqual(row.pipeline.map(step => step.state), ["done", "done", "done", "done", "done", "active", "pending"]);
  assert.ok(steps.some(step => step.entries.some(entry => entry.kind === "decision" && entry.decision.state === "parked")));
  await withTimeline(base, statusStages(parked), async host => {
    const cells = Array.from(host.querySelectorAll("nav [data-stage]"));
    assert.deepEqual(cells.slice(1, 6).map(cell => [cell.querySelector("[data-one-line]")?.textContent, cell.getAttribute("data-stage")]), [
      ["Check", "completed"], ["Timecard", "completed"], ["Approve", "completed"], ["Terminations", "completed"], ["UCPath", "active"],
    ]);
    assert.ok(timeline.slice(1, 5).every(stage => stage.durationLabel !== undefined));
    assert.equal(cells[5].querySelector(".log-meta > span")?.textContent, "In progress");
    assert.deepEqual(cells.slice(1, 5).map(cell => cell.querySelector(".log-meta > span")?.textContent),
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
    assert.ok(rows[3].querySelector("svg.lucide-minus"));
    assert.ok(rows[0].querySelector("svg.lucide-check") && rows[2].querySelector("svg.lucide-check"));
  });
  assert.deepEqual(snapshot.detail.timeline.events.find(event => event.native?.nodeId === "identity-approval")?.notRun,
    { state: "present", reason: "condition-false" });
  assert.deepEqual(timeline[3].substeps.map(step => step.state), ["completed", "skipped", "completed", "skipped", "skipped"]);
  assert.deepEqual(timeline[5].substeps.map(step => step.state), ["active", "pending"]);
}

async function assertRunningActions(sample: SampleReader) {
  const check = (await sample("i9-check-start", "running")).timeline;
  assert.equal(check[1].substeps.find(step => step.state === "active")?.label, "Match selected roster rows");
  assert.ok(check[0].substeps.some(step => step.id === "read-documents" && step.state === "completed"));
  const upload = (await sample("oath-upload", "running")).timeline;
  assert.equal(upload[0].substeps.find(step => step.state === "active")?.label, "Read approved records");
  assert.deepEqual(upload[0].substeps.map(step => step.state), ["skipped", "completed", "completed", "active"]);
  assert.ok(upload.slice(1).flatMap(stage => stage.substeps).every(step => step.state === "pending"));
  for (const [workflow, states] of [["oath-upload", ["completed", "pending", "pending"]], ["emergency-contact", ["completed", "pending"]]] as const) {
    const { timeline } = await sample(workflow, "done");
    assert.deepEqual(timeline.map(stage => stage.state), states, workflow);
    assert.ok(timeline.slice(1).flatMap(stage => stage.substeps).every(step => step.state === "pending"), workflow);
  }
}

async function assertOnboardingTimeline(base: string, sample: SampleReader) {
  const { timeline, steps } = await sample("onboarding", "running");
  assert.equal(timeline[4].substeps.find(step => step.state === "active")?.id, "write-plan");
  assert.ok(timeline[4].substeps.some(step => step.state === "pending"));
  const prior = timeline.slice(0, 4).flatMap(step => step.substeps);
  assert.deepEqual(prior.filter(step => ["roster-choice", "i9-lookup-child", "hire-review"].includes(step.id)).map(step => [step.id, step.state]),
    [["roster-choice", "skipped"], ["i9-lookup-child", "skipped"], ["hire-review", "skipped"]]);
  const fields = steps.flatMap(step => step.entries.flatMap(entry => entry.kind === "fields" ? entry.fields : []));
  assert.ok(fields.some(field => field.label === "Hire match" && field.value === "Existing person"));
  assert.ok(fields.some(field => field.label === "I-9 lookup" && field.value === "Not required"));
  assert.ok(!fields.some(field => field.label === "I-9 status"));
  await withTimeline(base, () => timeline, host => {
    assert.deepEqual(stageStates(host), ["completed", "completed", "completed", "completed", "active", "pending", "pending"]);
  });
  const completed = await sample("onboarding", "done");
  await withTimeline(base, statusStages(completed), host => {
    assert.deepEqual(stageStates(host), ["completed", "completed", "completed", "completed", "completed", "pending", "pending"]);
  });
}

const unselectedActions = [
  ["onboarding", ["i9-profile-save", "i9-remote-create", "hire-create", "hire-receipt", "reference-fields-hire-receipt", "master-results"]],
  ["oath-signature", ["skipped-signature"]],
] as const;

async function assertStoppedBranches(sample: SampleReader) {
  for (const [workflow, unselected] of unselectedActions) {
    for (const [status, stopped] of [["failed", "failed"], ["cancelled", "cancelled"], ["interrupted", "waiting"]] as const) {
      const actions = (await sample(workflow, status)).timeline.flatMap(stage => stage.substeps);
      assert.equal(actions.filter(step => step.state === stopped).length, 1, `${workflow} ${status}`);
      const excluded = actions.filter(step => unselected.some(id => id === step.id));
      assert.ok(excluded.every(step => step.state === "skipped" || step.state === "pending"), `${workflow} ${status}`);
    }
  }
  const signed = (await sample("oath-signature", "done")).timeline;
  assert.deepEqual(signed.map(stage => stage.state), ["completed", "completed", "pending"]);
  assert.equal(signed[2].substeps.find(step => step.id === "signature-save")?.state, "pending");
  assert.deepEqual(signed[1].substeps.map(step => [step.id, step.state]),
    [["signer-route", "completed"], ["signer-employment", "completed"], ["employment-plan", "completed"], ["skipped-signature", "skipped"]]);
}

async function assertOpenReview(base: string, sample: SampleReader) {
  const review = await sample("separations", "awaiting-approval");
  const { row, snapshot, timeline } = review;
  assert.equal(snapshot.detail.gate.state, "open");
  assert.equal(row.pipeline[0].state, "blocked");
  assert.equal(timeline[0].state, "waiting");
  assert.equal(timeline[3].state, "pending");
  assert.ok(timeline[0].substeps.some(step => step.state === "waiting"));
  await withTimeline(base, statusStages(review), host => {
    assert.equal(host.querySelector('nav [data-stage="waiting"] [aria-current="step"] [data-one-line]')?.textContent, "Extract");
    assert.ok(host.querySelector('nav [data-stage="pending"] [data-one-line]') !== null);
    assert.equal(host.querySelectorAll('nav [data-stage="active"]').length, 0);
  });
}

const endings = [
  ["separations", "done", [["Partly recorded", true], ["Not recorded", false], ["Not recorded", false]]],
  ["onboarding", "done", [["Not recorded", true], ["Not recorded", true]]],
  ["work-study", "done", [["Partly recorded", true]]],
  ["i9-check-start", "done", [["Not recorded", false]]],
  ["emergency-contact", "done", [["Not recorded", false]]],
  ["oath-signature", "done", [["Partly recorded", true]]],
  ["oath-upload", "done", [["Not recorded", false], ["Not recorded", false]]],
] as const;

function openStage(cell: Element) {
  const name = cell.querySelector("[aria-label]")?.getAttribute("aria-label") ?? "";
  const status = /(?:Upcoming|Not reached|Not run|Partly run|Not recorded|Partly recorded)/u.exec(name)?.[0];
  return { status, visible: cell.querySelector(".log-meta > span")?.textContent, timed: /\d{1,2}:\d{2}:\d{2}|\d+s/u.test(name) };
}

async function assertEndedTimelines(base: string, sample: SampleReader) {
  for (const [workflow, status, expected] of endings) {
    const ended = await sample(workflow, status);
    await withTimeline(base, statusStages(ended), host => {
      const stages = Array.from(host.querySelectorAll('nav [data-stage="pending"]'), openStage);
      assert.deepEqual(stages, expected.map(([label, timed]) => ({ status: label, visible: label, timed })), `${workflow} ${status}`);
    });
  }
  const hire = await sample("onboarding", "done");
  await withTimeline(base, statusStages(hire), async host => {
    const stage = host.querySelector<HTMLElement>('nav [data-stage="pending"] [aria-label]');
    assert.ok(stage);
    await act(async () => stage.focus());
    const card = host.ownerDocument.querySelector(".log-step-card");
    assert.match(card?.querySelector(".log-step-card-meta")?.textContent ?? "", /^Not recorded · /u);
    const unrecorded = Array.from(card?.querySelectorAll(".log-step-card-rows li") ?? []).filter(row => row.querySelector("svg.lucide-circle") !== null);
    assert.deepEqual(unrecorded.map(row => row.querySelector("span:last-child")?.textContent), ["Not recorded", "Not recorded", "Not recorded"]);
  });
}

const lookupStages: readonly (readonly [label: string, actions: readonly string[]])[] = [
  ["Search for person", ["searching", "search-identity"]],
  ["Cross-check identity", ["cross-verify", "crm-identity", "crm-selected-record"]],
  ["Read employment status", ["active-status"]],
  ["Read CRM dates", ["crm-dates"]],
];

const stoppedLookups = [
  { status: "cancelled", outcome: "cancelled", recorded: "cancelled", substep: "cancelled", shown: "Cancelled", later: "Not reached", visible: "Not reached" },
  { status: "interrupted", outcome: "absent", recorded: "blocked", substep: "waiting", shown: "Interrupted", later: "Upcoming", visible: undefined },
] as const;
type StoppedLookup = typeof stoppedLookups[number];

function recordedStop({ header, outcome, timeline }: RunLogSnapshot["detail"], { status, outcome: ending, recorded }: StoppedLookup) {
  assert.equal(header.status, status);
  assert.equal(outcome.state === "terminal" ? outcome.result : outcome.state, ending, status);
  const events = timeline.events.toSorted((left, right) => left.sequence - right.sequence);
  const last = events.at(-1);
  assert.ok(last, status);
  const unfinished = events.filter(event => event.state !== "done" && event.state !== "skipped");
  assert.deepEqual(unfinished.map(event => [event.sequence, event.state]), [[last.sequence, recorded]], status);
  const action = last.native?.nodeId;
  const index = lookupStages.findIndex(([, actions]) => actions.some(id => id === action));
  assert.ok(index >= 0 && index < lookupStages.length - 1, `${status} at ${String(action)} leaves a later stage`);
  return { action, index };
}

function lookupCell(cell: Element) {
  const { visible, timed } = openStage(cell);
  return { label: cell.querySelector("[data-one-line]")?.textContent, name: cell.querySelector("[aria-label]")?.getAttribute("aria-label"), visible, timed };
}

async function assertStoppedLookup(base: string, sample: SampleReader, expected: StoppedLookup) {
  const { status, substep, shown, later, visible } = expected;
  const ended = await sample("person-lookup", status);
  const { action, index } = recordedStop(ended.snapshot.detail, expected);
  const unreached = lookupStages.slice(index + 1);
  assert.deepEqual(ended.timeline.map(stage => stage.substeps.filter(step => step.state === substep).map(step => step.id)),
    lookupStages.map((_, position) => position === index ? [action] : []), status);
  for (const stage of ended.timeline.slice(index + 1)) {
    assert.deepEqual([stage.time, stage.durationLabel], [undefined, undefined], `${status} ${stage.label}`);
    assert.ok(stage.substeps.length > 0 && stage.substeps.every(step => step.state === "pending" && step.statusLabel === visible), `${status} ${stage.label}`);
  }
  await withTimeline(base, statusStages(ended), host => {
    assert.deepEqual(stageStates(host), [...lookupStages.slice(0, index).map(() => "completed"), status, ...unreached.map(() => "pending")], status);
    const cells = Array.from(host.querySelectorAll("nav [data-stage]"), lookupCell);
    assert.deepEqual(cells.map(cell => cell.label), lookupStages.map(([label]) => label), status);
    const stopped = cells[index];
    assert.ok(stopped.name?.startsWith(`${lookupStages[index][0]} · ${shown} · `), `${status} ${String(stopped.name)}`);
    assert.deepEqual([stopped.visible, stopped.timed], [shown, true], status);
    assert.deepEqual(cells.slice(index + 1), unreached.map(([label]) => ({ label, name: `${label} · ${later}`, visible, timed: false })), status);
  });
}

async function assertRunningPanelStream(base: string, sample: SampleReader) {
  const { row: { runId } } = await sample("person-lookup", "running");
  const rows = createRowStore();
  const subscription = createDashboardClient({ baseUrl: base }).subscribeDay({ day: searchPartitionDay(new Date()), run: runId, rows,
    onDay: () => {}, onState: () => {}, reconnectDelayMs: 0 });
  try {
    await vi.waitFor(() => assert.ok(rows.runPanel(runId), "the run topic sends its panel"), { timeout: 5_000 });
    const panel = rows.runPanel(runId);
    assert.equal(panel?.state === "refused" ? panel.error.code : panel?.state, "available");
  } finally {
    subscription.close();
  }
}

export async function assertSeededTimelines(base: string, sample: SampleReader) {
  await assertRunningPanelStream(base, sample);
  await assertSeparationTimeline(base, sample);
  await assertRunningActions(sample);
  await assertOnboardingTimeline(base, sample);
  await assertStoppedBranches(sample);
  await assertOpenReview(base, sample);
  await assertEndedTimelines(base, sample);
  for (const expected of stoppedLookups) await assertStoppedLookup(base, sample, expected);
}
