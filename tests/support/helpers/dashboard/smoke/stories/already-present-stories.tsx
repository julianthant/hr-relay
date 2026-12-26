import type { z } from "zod";
import type { QueueRecordMember, QueueSurfaceWireSchema } from "../../../../../../src/models/dashboard/projection.js";
import { queueItemKey } from "../../../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { QueuePanel } from "../../../../../../src/dashboard/surfaces/queue/queue.js";
import { FullDryRunPreview } from "../../../../../../src/dashboard/surfaces/run-detail/logs/full-dry-run-preview.js";
import type { DryRunPreviewStage } from "../../../../../../src/dashboard/surfaces/run-detail/logs/dry-run-preview-model.js";
import { QUEUE_STORY_DAY, QUEUE_STORY_NOW, queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";

type QueueSurfaceWire = z.infer<typeof QueueSurfaceWireSchema>;

const NO_WELLS: ReadonlySet<string> = new Set();
const LABEL = "Emergency Contact";
const uuid = (seed: number): string => `00000000-0000-4000-8000-${String(seed).padStart(12, "0")}`;
const link = { partitionDay: QUEUE_STORY_DAY, panelKind: "member", section: "logs" };

type MemberFiling = NonNullable<Extract<QueueRecordMember, { kind: "record" }>["filing"]>;
type Person = Readonly<{ title: string; status: QueueRecordMember["status"]; statusLabel: QueueRecordMember["statusLabel"]; filing: Omit<MemberFiling, "current"> }>;

const PREVIEWED = { status: "done", statusLabel: "Previewed" } as const;
const DRY_RUN_PEOPLE: readonly Person[] = [
  { title: "Example, Avery", ...PREVIEWED, filing: { state: "previewed", saveLabel: "Already present" } },
  { title: "Sample, Blake", ...PREVIEWED, filing: { state: "previewed", saveLabel: "Already present" } },
  { title: "Demo, Casey", ...PREVIEWED, filing: { state: "previewed", saveLabel: "Save previewed" } },
];
const SAVED = { status: "done", statusLabel: "Saved" } as const;
const SAVING = { status: "running", statusLabel: "Saving" } as const;
const FILING_PEOPLE = {
  queued: { title: "Example, Avery", ...SAVING },
  filing: { title: "Sample, Blake", ...SAVING },
  "retry-queued": { title: "Demo, Casey", ...SAVED },
  retrying: { title: "Example, Devon", ...SAVED },
  failed: { title: "Sample, Emerson", ...SAVED },
  review: { title: "Demo, Finley", ...SAVING },
  verification: { title: "Example, Gray", ...SAVED },
  damaged: { title: "Sample, Robin", ...SAVED },
  cancelled: { title: "Sample, Harper", ...SAVED },
  filed: { title: "Demo, Indigo", ...SAVED },
  "filed-after-stop": { title: "Example, Jordan", ...SAVED },
} satisfies Record<Exclude<MemberFiling["state"], "previewed">, Omit<Person, "filing">>;
type LiveFilingState = keyof typeof FILING_PEOPLE;
const LIVE_FILING_STATES = Object.keys(FILING_PEOPLE) as LiveFilingState[];
const livePeople = (states: readonly LiveFilingState[]): readonly Person[] =>
  states.map(state => ({ ...FILING_PEOPLE[state], filing: { state, saveLabel: "Saved" } }));

function batch(people: readonly Person[], status: "done" | "running" | "cancelled", overrides: Record<string, unknown> = {}): QueueSurfaceWire {
  const base = queueStoryRow(status, 60);
  const records = people.map((person, index) => {
    const save = uuid(61 + index * 2), filed = uuid(62 + index * 2);
    const current = { ...link, runId: filed, workflowId: "onbase", label: "OnBase Emergency Contact",
      status: person.filing.state === "damaged" ? "blocked" : "done", attempt: 1, version: 5 };
    return { kind: "record", record: { runId: base.runId, recordId: `${(index + 1).toString(16).repeat(64)}#emergency-contact#1` }, title: person.title,
      status: person.status, statusLabel: person.statusLabel, childRunIds: [save, filed],
      target: { ...link, runId: save, workflowId: "emergency-contact-member", label: LABEL, status: person.status },
      filing: { ...person.filing, current } };
  });
  const runIds = records.flatMap(record => record.childRunIds);
  return queueStoryRow(status, 60, { surfaceKind: "operation", panelKind: "group", workflowId: "emergency-contact", title: "Emergency Contact scan",
    memberRunIds: runIds, memberRollup: { total: runIds.length, terminal: runIds.length, failed: 0 },
    memberPreview: { state: "present", value: people[0].title },
    recordMembers: { runIds, members: records }, actions: [], ...overrides });
}

function queueStory(title: string, surface: QueueSurfaceWire, open = false, children: QueueSurfaceWire[] = []): Story {
  const outcomes = surface.outcome === undefined ? undefined : new Map([[String(surface.runId), surface.outcome]]);
  const openWells = open ? new Set([queueItemKey(surface)]) : NO_WELLS;
  return { title, render: () => <StoryFrame><main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns">
    <div className="dashboard-queue-column">
      <h1 className="sr-only">{LABEL} queue</h1>
      <QueuePanel surfaces={[surface, ...children]} panel={{ panelLabel: LABEL }}
        state={{ openWells, nowIso: QUEUE_STORY_NOW, panelWorkflowId: "emergency-contact" }}
        handlers={{ onSelect: () => undefined, onOpenMember: () => undefined, onToggleWell: () => undefined }}
        outcomes={outcomes} actionsOf={row => row.actions} workflowLabelOf={() => LABEL} />
    </div>
    <div className="dashboard-log-column" />
  </div></main></StoryFrame> };
}

function approvedSave(pending: boolean, damaged = false): Story {
  const person: Person = { title: "Sample, Robin", status: "cancelled", statusLabel: "Cancelled", filing: { state: damaged ? "damaged" : "cancelled" } };
  const surface = batch([...livePeople(["filed"]), person], "cancelled");
  const child = queueStoryRow("cancelled", 63, { title: person.title, workflowId: "emergency-contact-member", actions: [],
    parent: { runId: surface.runId, visibility: "inline", partitionDay: QUEUE_STORY_DAY, workflowId: surface.workflowId,
      label: LABEL, title: surface.title, panelKind: "group", status: surface.status },
    ...(pending ? { needsSaveAnswer: true, cardLine: "Save unclear" } : {}) });
  return queueStory(pending ? "An approved record with an unanswered save" : "The approved save after the answer", surface, false, [child]);
}

const UCPATH: DryRunPreviewStage = { id: "ucpath-save", label: "Save the contact set", state: "done", detail: "Already in UCPath; the form was not staged." };
const ONBASE: DryRunPreviewStage = { id: "onbase-import", label: "File the document in OnBase", state: "done", detail: "Already filed in OnBase; the import was not staged." };
const PREVIEWING: DryRunPreviewStage = { id: "onbase-import", label: "File the document in OnBase", state: "not-clicked", detail: "Import previewed; Import was not clicked." };

const preview = (title: string, stages: readonly DryRunPreviewStage[]): Story => ({
  title, ready: "[role='region'][aria-label='Full dry-run preview']",
  render: () => <StoryFrame><div className="mt-4 min-w-0 p-4"><FullDryRunPreview stages={stages} facts={[]} /></div></StoryFrame>,
});

export const ALREADY_PRESENT_STORIES = defineSurface("already-present", {
  queue: {
    unanswered: approvedSave(true),
    answered: approvedSave(false),
    "unanswered-damaged": approvedSave(true, true),
    people: queueStory("Emergency Contact dry run with every person previewed", batch(DRY_RUN_PEOPLE, "done", { dryRun: true })),
    "filing-waiting": queueStory("Two saved records with a filing waiting", batch(livePeople(["filed", "retry-queued"]), "done"), true),
    "filing-damaged": queueStory("One saved record with damaged filing evidence", batch(livePeople(["damaged"]), "done")),
    "filing-states": queueStory("Every OnBase state of a saved person", batch(livePeople(LIVE_FILING_STATES), "running"), true),
    "filing-exception": queueStory("Finished batch with one OnBase filing that failed", batch(livePeople(["filed", "failed", "filed-after-stop"]), "done",
      { outcome: { label: "Done with a filing exception", tone: "warning" } })),
  },
  logs: {
    "ucpath-done": preview("Logs: contact set already in UCPath", [UCPATH]),
    "onbase-done": preview("Logs: document already filed in OnBase", [ONBASE]),
    "ucpath-done-onbase-previews": preview("Logs: UCPath satisfied, OnBase still previews", [UCPATH, PREVIEWING]),
  },
});
