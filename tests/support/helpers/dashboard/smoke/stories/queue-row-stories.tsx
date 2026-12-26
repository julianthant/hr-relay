import { useState } from "react";
import type { z } from "zod";
import type { QueueBusinessOutcome, QueueStatusSchema, QueueSurfaceWireSchema } from "../../../../../../src/models/dashboard/projection.js";
import { QueuePanel, type QueueFilterScope } from "../../../../../../src/dashboard/surfaces/queue/queue.js";
import {
  QUEUE_STORY_GROUP, QUEUE_STORY_MEMBERS, QUEUE_STORY_NOW, QUEUE_STORY_WORKFLOW_LABEL, queueStoryRow,
} from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { queueItemKey } from "../../../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";

type QueueStatus = z.infer<typeof QueueStatusSchema>;
type QueueSurfaceWire = z.infer<typeof QueueSurfaceWireSchema>;
type OutcomeTone = QueueBusinessOutcome["tone"];

const NO_WELLS: ReadonlySet<string> = new Set();
const GROUP_WELL: ReadonlySet<string> = new Set([queueItemKey(QUEUE_STORY_GROUP)]);
const select = () => undefined;

function QueueStory({ surfaces, selectedRunId, openWells = NO_WELLS, filter }: {
  filter?: QueueFilterScope; surfaces: readonly QueueSurfaceWire[]; selectedRunId?: string; openWells?: ReadonlySet<string> }) {
  const documents = surfaces === DOCUMENT_ROWS;
  const label = documents ? "CRM Document Download" : QUEUE_STORY_WORKFLOW_LABEL;
  const [wells, setWells] = useState(openWells);
  const outcomes = new Map(surfaces.flatMap(surface => surface.outcome === undefined ? [] : [[String(surface.runId), surface.outcome] as const]));
  return <StoryFrame><main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns">
    <div className="dashboard-queue-column">
      <h1 className="sr-only">{label} queue</h1>
      <QueuePanel surfaces={surfaces} outcomes={outcomes} panel={{ panelLabel: label, onStartRun: select }} listing={filter ? { filter } : {}}
        state={{ openWells: wells, nowIso: QUEUE_STORY_NOW, panelWorkflowId: documents ? "crm-doc-download" : "person-lookup", ...(selectedRunId === undefined ? {} : { selectedRunId }) }}
        handlers={{ onSelect: select, onToggleWell: key => setWells(wells.has(key) ? new Set([...wells].filter(value => value !== key)) : new Set(wells).add(key)) }}
        actionsOf={surface => surface.actions} workflowLabelOf={() => label} />
    </div>
    <div className="dashboard-log-column" />
  </div></main></StoryFrame>;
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

const DOCUMENT_ROWS = [
  queueStoryRow("failed", 81, { workflowId: "crm-doc-download", title: "3 people", cardLine: "2 search problems",
    liveMessage: { state: "present", value: "CRM document records could not be verified" },
    personResults: [{ label: "10000004", value: "Not found" }, { label: "10000000", value: "Several matches" }] }),
  queueStoryRow("done", 82, { workflowId: "crm-doc-download", title: "4 people", cardLine: "Rerun 1 failed download",
    facts: { state: "present", value: [{ label: "Saved", value: "2" }, { label: "PDF documents", value: "3" }] },
    personResults: [{ label: "10000001", value: "2 files saved" }, { label: "10000002", value: "No documents" },
      { label: "10000003", value: "Could not download" }, { label: "10000042", value: "1 file saved" }] }),
  queueStoryRow("done", 83, { workflowId: "crm-doc-download", title: "1 person", cardLine: "No documents", personResults: [{ label: "10000077", value: "No documents" }] }),
];

const INTERACTIONS = {
  documents: { title: "CRM search and download results", render: () => <QueueStory surfaces={DOCUMENT_ROWS} openWells={new Set(DOCUMENT_ROWS.map(queueItemKey))} /> },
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
  blocked: row("A run with a parked write", queueStoryRow("blocked", 4)),
  "awaiting-approval": row("A run waiting on review", queueStoryRow("awaiting-approval", 5)),
  done: row("A finished run", queueStoryRow("done", 6)),
  failed: row("A failed run", queueStoryRow("failed", 7)),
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
  paused: row("A paused run, its current step still", queueStoryRow("running", 15, { pauseControl: { state: "paused", expectedVersion: 1 } })),
} satisfies Record<"failed-unloaded" | "partial-pair" | "group" | "member" | "buttons" | "long-title-dry-run" | "paused" | "assistant-started" | "assistant-started-live", Story>;

export const QUEUE_ROW_STORIES = defineSurface("queue", { interaction: INTERACTIONS, status: STATUS, outcome: OUTCOME, row: ROW });
