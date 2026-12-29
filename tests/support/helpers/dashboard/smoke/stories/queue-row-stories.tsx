import { useState, type ComponentProps } from "react";
import { DashboardAccessContext } from "../../../../../../src/dashboard/state/client-context-model.js";
import type { z } from "zod";
import type { QueueBusinessOutcome, QueueStatusSchema, QueueSurfaceWireSchema } from "../../../../../../src/models/dashboard/projection.js";
import { QueuePanel, type QueueFilterScope } from "../../../../../../src/dashboard/surfaces/queue/queue.js";
import {
  QUEUE_STORY_FAILED_HIRE, QUEUE_STORY_GROUP, QUEUE_STORY_HIRES, QUEUE_STORY_MEMBERS, QUEUE_STORY_NOW, QUEUE_STORY_WORKFLOW_LABEL, queueStoryRow,
} from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { filterQueueSurfaces } from "../../../../../../src/dashboard/surfaces/queue/queue-filter-model.js";
import { queueItemKey } from "../../../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";

type QueueStatus = z.infer<typeof QueueStatusSchema>;
type QueueSurfaceWire = z.infer<typeof QueueSurfaceWireSchema>;
type OutcomeTone = QueueBusinessOutcome["tone"];

const NO_WELLS: ReadonlySet<string> = new Set();
const GROUP_WELL: ReadonlySet<string> = new Set([queueItemKey(QUEUE_STORY_GROUP)]);
const select = () => undefined;
type Handlers = ComponentProps<typeof QueuePanel>["handlers"];
const HANDLERS: Handlers = { onSelect: select, onRenameTitle: select };
const LOOKUP = { id: "person-lookup", label: QUEUE_STORY_WORKFLOW_LABEL };
const ONBOARDING = { id: "onboarding", label: "Onboarding" };

function QueueStory({ surfaces, selectedRunId, openWells = NO_WELLS, filter, listing, workflow = LOOKUP, handlers = HANDLERS }: {
  workflow?: typeof LOOKUP; handlers?: Handlers;
  listing?: ComponentProps<typeof QueuePanel>["listing"]; filter?: QueueFilterScope; surfaces: readonly QueueSurfaceWire[]; selectedRunId?: string; openWells?: ReadonlySet<string> }) {
  const outcomes = new Map(surfaces.flatMap(surface => surface.outcome === undefined ? [] : [[String(surface.runId), surface.outcome] as const]));
  return <StoryFrame><main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns">
    <div className="dashboard-queue-column">
      <h1 className="sr-only">{workflow.label} queue</h1>
      <QueuePanel surfaces={surfaces} outcomes={outcomes} panel={{ panelLabel: workflow.label, onStartRun: select }} listing={filter ? { filter } : listing}
        state={{ openWells, nowIso: QUEUE_STORY_NOW, panelWorkflowId: workflow.id, ...(selectedRunId === undefined ? {} : { selectedRunId }) }}
        handlers={handlers} actionsOf={surface => surface.actions} workflowLabelOf={() => workflow.label} />
    </div>
    <div className="dashboard-log-column" />
  </div></main></StoryFrame>;
}

function ReviewStory({ selectedRunId, ...story }: Omit<ComponentProps<typeof QueueStory>, "handlers">) {
  const [open, setOpen] = useState(selectedRunId);
  return <QueueStory {...story} selectedRunId={open} handlers={{ onSelect: setOpen, onAction: select }} />;
}

const row = (title: string, surface: QueueSurfaceWire): Story => ({ title, render: () => <QueueStory surfaces={[surface]} /> });
const openRow = (title: string, surface: QueueSurfaceWire): Story => ({ title, render: () => <QueueStory surfaces={[surface]} selectedRunId={surface.runId} /> });

const PAUSE = { key: "pause", label: "Pause", kind: "command", command: "pause", expectedVersion: 21, intent: "neutral", icon: "pause", placement: ["footer"] };
const [CANCEL] = queueStoryRow("running", 21).actions;
const OCR_RUN = { runId: "00000000-0000-4000-8000-000000000990", partitionDay: "2026-08-14", workflowId: "ocr", label: "OCR", status: "running", panelKind: "run" };
const LONG_DEPARTMENT = { label: "Department", value: "Housing, Dining and Hospitality Services, North Campus Operations and Maintenance" };
const BUTTON_ROWS = [
  queueStoryRow("running", 21, {
    title: "Alexandria Montgomery-Rivera, rehire eligibility", actions: [PAUSE, CANCEL], linkedRuns: [OCR_RUN],
    facts: { state: "present", value: [{ label: "EID", value: "10000002" }, { label: "HR status", value: "Leave with pay" }, { label: "Department", value: "Housing, Dining and Hospitality" }] },
  }),
  queueStoryRow("failed", 22, { title: "Gray Novak", facts: { state: "present", value: [LONG_DEPARTMENT, { label: "EID", value: "10000003" }, { label: "HR status", value: "Active" }] } }),
  queueStoryRow("blocked", 23, { title: "Blake Moreno", cardLine: "Confirm the save", facts: { state: "present", value: [LONG_DEPARTMENT] } }),
  QUEUE_STORY_GROUP,
  ...QUEUE_STORY_MEMBERS.map(member => ({ ...member, actions: queueStoryRow(member.status, member.rowRevision).actions })),
];

const RENAME = { key: "rename", label: "Rename run…", intent: "neutral", icon: "rename", placement: ["menu"], kind: "command", command: "rename", expectedVersion: 31 };
const UNANSWERED = queueStoryRow("cancelled", 32, { title: "Devon Lee", needsSaveAnswer: true, cancelledBy: "operator", cardLine: "Save unclear" });
const RUNS = [BUTTON_ROWS[0], queueStoryRow("running", 33, { title: "Casey Taylor", actions: [{ ...PAUSE, expectedVersion: 33 }, ...queueStoryRow("running", 33).actions] })];
const DONE = Array.from({ length: 8 }, (_, index) => queueStoryRow("done", 70 + index, { title: `Sample request ${String(index + 1)}` }));
const MIXED = [UNANSWERED, ...RUNS, queueStoryRow("queued", 34), queueStoryRow("interrupted", 35, { title: "Avery Stone" }),
  queueStoryRow("done", 36, { title: "Jamie Lane", dryRun: true }), queueStoryRow("cancelled", 37, { title: "Alex Park", cancelledBy: "operator" })];

const BY_PERSON = [UNANSWERED, queueStoryRow("done", 38, { title: "Sky Avery", startedBy: { kind: "assistant", readOnly: true } }), ...RUNS];
const BY_DEPARTMENT = [queueStoryRow("done", 39, { facts: { state: "present", value: [{ label: "Department", value: "Housing", groupable: true }] } }), ...RUNS];

const SESSION = { state: "present", itemScope: "session", sessionId: "00000000-0000-4000-8000-000000000080",
  presentation: { layout: "batch", groupInQueue: true, version: 1, startedAt: QUEUE_STORY_NOW } };
const BATCH = [queueStoryRow("running", 81, { session: SESSION, title: "Blake Reed" }),
  queueStoryRow("cancelled", 82, { session: SESSION, title: "Sky Avery", needsSaveAnswer: true, cancelledBy: "operator", cardLine: "Save unclear" })];

const CANCELLED_MEMBER = queueStoryRow("cancelled", 83, {
  session: SESSION, title: "Synthetic Alex", cancelledBy: "operator", actions: queueStoryRow("done", 83).actions,
});

const PASSIVE_MEMBER = queueStoryRow("cancelled", 84, { session: SESSION, title: "Synthetic Sam", cancelledBy: "operator", actions: [] });

const COMPLETED_MEMBER = queueStoryRow("done", 85, { session: SESSION, title: "Synthetic Sam" });
const COMPLETED_BATCH = [
  COMPLETED_MEMBER,
  queueStoryRow("done", 86, { session: SESSION, title: "Synthetic Casey", actions: [] }),
  queueStoryRow("done", 87, { session: SESSION, title: "Synthetic Penny", needsSaveAnswer: true, cardLine: "Save unclear" }),
  queueStoryRow("failed", 88, { session: SESSION, title: "Synthetic Ivy", cardLine: "Employee not found" }),
  queueStoryRow("partial", 89, { session: SESSION, title: "Synthetic Max" }),
];

const INTERACTIONS = {
  "completed-member": { title: "A completed person with Rerun and Delete run beside other results", render: () =>
    <QueueStory surfaces={COMPLETED_BATCH} selectedRunId={COMPLETED_MEMBER.runId} openWells={new Set([`batch:${SESSION.sessionId}`])} /> },
  "cancelled-member": { title: "A cancelled person with Rerun and Delete run", render: () =>
    <QueueStory surfaces={[BATCH[0], CANCELLED_MEMBER, PASSIVE_MEMBER]} selectedRunId={CANCELLED_MEMBER.runId} openWells={new Set([`batch:${SESSION.sessionId}`])} /> },
  batch: { title: "An unanswered save beside a running batch member", render: () => <QueueStory surfaces={BATCH} /> },
  filtered: { title: "Cancelled and running, grouped by who started them", render: () =>
    <QueueStory surfaces={filterQueueSurfaces(BY_PERSON, ["cancelled", "running"]).surfaces} listing={{ group: "started-by", sort: "oldest" }} /> },
  department: { title: "Groups with and without a department", render: () => <QueueStory surfaces={BY_DEPARTMENT} listing={{ group: "fact:Department" }} /> },
  person: { title: "Assistant and operator groups with a pending decision", render: () => <QueueStory surfaces={BY_PERSON} listing={{ group: "started-by" }} /> },
  combined: { title: "All six headings with a cancelled run awaiting a save answer", render: () => <QueueStory surfaces={MIXED} /> },
  ungrouped: { title: "Oldest first without headings", render: () => <QueueStory surfaces={MIXED} listing={{ sort: "oldest", group: "none" }} /> },
  grouped: { title: "Run type with attention first and longest running first",
    render: () => <QueueStory surfaces={MIXED} listing={{ group: "run-type", sort: "attention", order: "longest" }} /> },
  folded: { title: "Five finished runs beside open work", render: () => <QueueStory surfaces={[UNANSWERED, ...DONE]} /> },
  expanded: { title: "All finished runs beside open work", render: () => <QueueStory surfaces={[UNANSWERED, ...DONE]} />,
    play: page => page.locator("[data-queue-fold]").click(), ready: '[data-queue-fold][aria-expanded="true"]' },
  refused: { title: "A refused start with several long names", render: () => <QueueStory surfaces={[]} listing={{ failedStarts: [
    { workflowId: "person-lookup", commandId: "start", people: ["Alexandria Montgomery-Rivera", "Morgan Bailey", "Casey Taylor"] },
  ] }} /> },
  cancel: { title: "Keyboard focus on Cancel in the second row", render: () => <QueueStory surfaces={RUNS} />,
    play: async page => {
      await page.getByRole("button", { name: "Pause" }).last().focus();
      await page.keyboard.press("Tab");
    }, ready: 'button[aria-label="Cancel run"]:focus' },
  keyboard: { title: "Keyboard focus on Pause with several running rows", render: () => <QueueStory surfaces={RUNS} />,
    play: async page => {
      await page.getByRole("button", { name: "Pause" }).first().focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
    }, ready: 'button[aria-label="Pause"]:focus' },
  disabled: { title: "Read-only run actions", render: () => <DashboardAccessContext.Provider value="sample"><QueueStory surfaces={RUNS} /></DashboardAccessContext.Provider>,
    play: page => page.locator("[data-demo-row-title]").first().hover() },
  rename: { title: "A run name before saving", render: () => <QueueStory surfaces={[queueStoryRow("done", 31, { actions: [RENAME] })]} />,
    play: async page => {
      await page.locator("[data-demo-row-title]").dblclick();
      await page.getByRole("textbox", { name: "Run name" }).fill("August review");
    }, ready: 'input[aria-label="Run name"]' },
  empty: { title: "Day without runs", render: () => <QueueStory surfaces={[]} /> },
  "empty-attention": { title: "No runs need attention", render: () => <QueueStory surfaces={[]} filter={{ kind: "needsYou" }} /> },
  "empty-status": { title: "No matching status", render: () => <QueueStory surfaces={[]} filter={{ kind: "status", word: "running" }} /> },
  many: { title: "A full queue", render: () => <QueueStory surfaces={Array.from({ length: 18 }, (_, i) => queueStoryRow("queued", i + 1))} /> },
  hover: { title: "Pointer on a long name", render: () => <QueueStory surfaces={BUTTON_ROWS} />,
    play: page => page.locator("[data-demo-row-title]").filter({ hasText: "Alexandria" }).first().hover(), ready: '[role="tooltip"]' },
  focus: { title: "Keyboard focus on a card", render: () => <QueueStory surfaces={BUTTON_ROWS} />,
    play: page => page.locator("[data-queue-open]").first().focus() },
} satisfies Record<string, Story>;

const STATUS = {
  queued: row("A run waiting for a worker", queueStoryRow("queued", 1)),
  running: row("A run in progress", queueStoryRow("running", 2)),
  cancelling: row("A run stopping", queueStoryRow("cancelling", 3)),
  blocked: row("A run with a parked write", queueStoryRow("blocked", 4, { cardLine: "Confirm the save" })),
  "awaiting-approval": row("A run waiting on review", queueStoryRow("awaiting-approval", 5, { cardLine: "Review the records" })),
  done: row("A finished run", queueStoryRow("done", 6)),
  failed: row("A failed run", queueStoryRow("failed", 7, { cardLine: "Employee not found" })),
  cancelled: row("A cancelled run", queueStoryRow("cancelled", 8, { cancelledBy: "operator" })),
  partial: row("A run finished with warnings", queueStoryRow("partial", 9)),
  interrupted: row("A run stopped from outside Relay", queueStoryRow("interrupted", 10)),
} satisfies Record<QueueStatus, Story>;

const OUTCOME = {
  success: row("A finished run that names its result", queueStoryRow("done", 11, { outcome: { label: "Active", tone: "success" } })),
  warning: row("A finished run whose result needs a look", queueStoryRow("partial", 12, { outcome: { label: "Dates differ", tone: "warning" } })),
  neutral: row("A finished run with nothing to file", queueStoryRow("done", 13, { outcome: { label: "Not found", tone: "neutral" } })),
} satisfies Record<OutcomeTone, Story>;

function pair(status: "done" | "partial", failed: number): QueueSurfaceWire {
  if (QUEUE_STORY_GROUP.surfaceKind !== "operation") throw new Error("Expected a group");
  return { ...QUEUE_STORY_GROUP, status, memberRunIds: QUEUE_STORY_GROUP.memberRunIds.slice(0, 2), memberRollup: { total: 2, terminal: 2, failed } };
}

const ROW = {
  "failed-unloaded": { title: "A finished group with an unloaded failure",
    render: () => <QueueStory surfaces={[pair("done", 1)]} /> },
  "partial-pair": { title: "A group with one warning and one success", render: () => <QueueStory surfaces={[
    pair("partial", 0),
    { ...QUEUE_STORY_MEMBERS[0], status: "done" }, { ...QUEUE_STORY_MEMBERS[1], status: "partial" },
  ]} /> },
  group: { title: "A group whose people have not loaded", render: () => <QueueStory surfaces={[QUEUE_STORY_GROUP]} /> },
  member: {
    title: "A group listing its people, one open",
    render: () => <QueueStory surfaces={[QUEUE_STORY_GROUP, ...QUEUE_STORY_MEMBERS]} selectedRunId={QUEUE_STORY_MEMBERS[2]?.runId} />,
  },
  buttons: { title: "Runs and people whose buttons show under the pointer or the focus", render: () => <QueueStory surfaces={BUTTON_ROWS} openWells={GROUP_WELL} /> },
  "long-title-dry-run": row("A long-titled dry run finished with warnings", queueStoryRow("partial", 14, {
    title: "Alexandria Montgomery-Rivera — rehire eligibility and prior employment verification",
    dryRun: true,
  })),
  "assistant-started": openRow("A run the assistant started, read only", queueStoryRow("done", 16, { startedBy: { kind: "assistant", readOnly: true } })),
  "assistant-started-live": openRow("A run the assistant started that writes", queueStoryRow("running", 17, { startedBy: { kind: "assistant", readOnly: false } })),
  paused: row("A paused run, its current step still", queueStoryRow("running", 15, { pauseControl: { state: "paused", expectedVersion: 15, command: "resume" } })),
} satisfies Record<"failed-unloaded" | "partial-pair" | "group" | "member" | "buttons" | "long-title-dry-run" | "paused" | "assistant-started" | "assistant-started-live", Story>;

const REVIEW = {
  start: { title: "Four hires started together, two waiting for review", render: () => <ReviewStory surfaces={QUEUE_STORY_HIRES} workflow={ONBOARDING} />,
    ready: '[data-queue-review][aria-label="2 need review, open Avery Stone"]' },
  next: { title: "The first waiting hire open after pressing the count", render: () => <ReviewStory surfaces={QUEUE_STORY_HIRES} workflow={ONBOARDING} />,
    play: page => page.locator("[data-queue-review]").click(), ready: '[data-queue-review][aria-label="2 need review, open Morgan Bailey"]' },
  open: { title: "The only waiting hire already open",
    render: () => <ReviewStory surfaces={QUEUE_STORY_HIRES.slice(1)} workflow={ONBOARDING} selectedRunId={QUEUE_STORY_HIRES[2]?.runId} />,
    ready: '[data-queue-review][aria-disabled="true"]' },
  filtered: { title: "A waiting hire under a filter that hides another", render: () => <ReviewStory workflow={ONBOARDING} filter={{ kind: "status", word: "failed" }}
    surfaces={filterQueueSurfaces([QUEUE_STORY_FAILED_HIRE, ...QUEUE_STORY_HIRES], ["failed"]).surfaces} />,
    ready: '[data-queue-review][aria-label="1 shown needs review, open Avery Stone"]' },
  unloaded: { title: "A group with people not loaded, one waiting", render: () =>
    <ReviewStory surfaces={[QUEUE_STORY_GROUP, { ...QUEUE_STORY_MEMBERS[1], status: "awaiting-approval" }]} />,
    ready: '[data-queue-review][aria-label="1 loaded needs review, open Okafor, Chinedu, 3 people not loaded"]' },
} satisfies Record<"start" | "next" | "open" | "filtered" | "unloaded", Story>;

export const QUEUE_ROW_STORIES = defineSurface("queue", { review: REVIEW, interaction: INTERACTIONS, status: STATUS, outcome: OUTCOME, row: ROW });
