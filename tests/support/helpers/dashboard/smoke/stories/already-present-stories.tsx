/** Emergency Contact already-present stories: queue people already saved or filed, and the Logs preview rows that name the system. */
import type { z } from "zod";
import type { QueueSurfaceWireSchema } from "../../../../../../src/models/dashboard/projection.js";
import { QueuePanel } from "../../../../../../src/dashboard/surfaces/queue/queue.js";
import { FullDryRunPreview } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import type { DryRunPreviewStage } from "../../../../../../src/dashboard/surfaces/run-detail/logs/dry-run-preview-model.js";
import { QUEUE_STORY_DAY, QUEUE_STORY_NOW, queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";

type QueueSurfaceWire = z.infer<typeof QueueSurfaceWireSchema>;

const NO_WELLS: ReadonlySet<string> = new Set();
const LABEL = "Emergency Contact";
const uuid = (seed: number): string => `00000000-0000-4000-8000-${String(seed).padStart(12, "0")}`;
const link = { partitionDay: QUEUE_STORY_DAY, panelKind: "member", section: "logs" };

const PEOPLE = [
  { title: "Already in UCPath, Avery", filing: { state: "filed", saveLabel: "Already present" } },
  { title: "Already filed in OnBase, Blake", filing: { state: "filed", saveLabel: "Saved" } },
  { title: "UCPath satisfied, OnBase previews, Casey", filing: { state: "previewed", saveLabel: "Save previewed" } },
] as const;

function members(): QueueSurfaceWire {
  const base = queueStoryRow("done", 60, { dryRun: true });
  const records = PEOPLE.map((person, index) => {
    const save = uuid(61 + index * 2), filed = uuid(62 + index * 2);
    const current = { ...link, runId: filed, workflowId: "onbase", label: "OnBase Emergency Contact", status: "done", attempt: 1, version: 5 };
    return { kind: "record", record: { runId: base.runId, recordId: `${String(index + 1).repeat(64)}#emergency-contact#1` }, title: person.title,
      status: "done", statusLabel: "Done", childRunIds: [save, filed],
      target: { ...link, runId: save, workflowId: "emergency-contact-member", label: LABEL, status: "done" },
      filing: { ...person.filing, current } };
  });
  return queueStoryRow("done", 60, { surfaceKind: "operation", panelKind: "group", title: "Emergency Contact scan", dryRun: true,
    memberRunIds: records.flatMap(record => record.childRunIds), memberRollup: { total: PEOPLE.length * 2, terminal: PEOPLE.length * 2, failed: 0 },
    memberPreview: { state: "present", value: PEOPLE[0].title },
    recordMembers: { runIds: records.flatMap(record => record.childRunIds), members: records }, actions: [] });
}

function queueStory(): Story {
  const surface = members();
  return { title: "Emergency Contact people already saved or filed", render: () => <StoryFrame><main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns">
    <div className="dashboard-queue-column">
      <h1 className="sr-only">{LABEL} queue</h1>
      <QueuePanel surfaces={[surface]} day={QUEUE_STORY_DAY} isToday panelLabel={LABEL}
        state={{ openWells: NO_WELLS, nowIso: QUEUE_STORY_NOW, panelWorkflowId: "emergency-contact" }}
        handlers={{ onSelect: () => undefined }} actionsOf={row => row.actions} workflowLabelOf={() => LABEL} />
    </div>
    <div className="dashboard-log-column" />
  </div></main></StoryFrame> };
}

const UCPATH: DryRunPreviewStage = { id: "ucpath-save", label: "Save the contact set", state: "done", detail: "Already in UCPath; the form was not staged." };
const ONBASE: DryRunPreviewStage = { id: "onbase-import", label: "File the document in OnBase", state: "done", detail: "Already filed in OnBase; the import was not staged." };
const PREVIEWING: DryRunPreviewStage = { id: "onbase-import", label: "File the document in OnBase", state: "not-clicked", detail: "Import previewed; Import was not clicked." };

const preview = (title: string, stages: readonly DryRunPreviewStage[]): Story => ({
  title, ready: "[role='region'][aria-label='Full dry-run preview']",
  render: () => <StoryFrame><div className="mt-4 min-w-0 p-4"><FullDryRunPreview stages={stages} facts={[]} /></div></StoryFrame>,
});

export const ALREADY_PRESENT_STORIES = defineSurface("already-present", {
  queue: { people: queueStory() },
  logs: {
    "ucpath-done": preview("Logs: contact set already in UCPath", [UCPATH]),
    "onbase-done": preview("Logs: document already filed in OnBase", [ONBASE]),
    "ucpath-done-onbase-previews": preview("Logs: UCPath satisfied, OnBase still previews", [UCPATH, PREVIEWING]),
  },
});
