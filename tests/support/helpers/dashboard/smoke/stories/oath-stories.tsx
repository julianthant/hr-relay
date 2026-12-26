import { QueuePanel } from "../../../../../../src/dashboard/surfaces/queue/queue.js";
import { queueItemKey } from "../../../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { LogPanel } from "../../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import { FullDryRunPreview } from "../../../../../../src/dashboard/surfaces/run-detail/logs/full-dry-run-preview.js";
import type { LogDecision } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import { RecordReview } from "../../../../../../src/dashboard/surfaces/run-detail/review/review.js";
import { ReviewDialog } from "../../../../../../src/dashboard/surfaces/run-detail/review/review-dialog.js";
import type { RecordReviewCard } from "../../../../../../src/dashboard/surfaces/run-detail/review/review-record-model.js";
import { QUEUE_STORY_DAY, QUEUE_STORY_NOW, queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { captureOf } from "../../../../fixtures/dashboard/run-panel-story-fixtures.js";
import { defineSurface } from "../story-catalogue.js";
import { noop, panel } from "./run-panel-host.js";
import { StoryFrame } from "./story-frame.js";

const signers = ["Avery Reed", "Jamie Lane"];
const reason = "Oath not signed in CRM";
const cards: RecordReviewCard[] = signers.map((name, index) => {
  const page = index + 1;
  const label = `Page ${page}`;
  return { name, pages: [{ page, label, imageUrl: captureOf("form", `Oath of allegiance · ${name}`, 1050).src }],
    record: { id: `oath-${page}`, page, kind: "oath", selected: true, warnings: [], fields: [
      { key: "printedName", label: "Printed name", value: name },
      { key: "employeeId", label: "Employee ID", value: `1000000${page}` },
      { key: "signatureDate", label: "Signature date", kind: "date", value: "2026-08-14" },
      { key: "employeeSigned", label: "Employee signed", kind: "boolean", value: "true" },
      { key: "officerSigned", label: "Officer signed", kind: "boolean", value: "true" },
    ] } };
});

function Release() {
  return <StoryFrame><ReviewDialog open onOpenChange={noop} subject="Oath Upload">
    <RecordReview runId="oaths" subject="August oaths.pdf" cards={cards} readOnly={false} discarded={false} disabled={false}
      approval={{ selectedCount: cards.length }} actions={{ onChange: noop, onCommit: noop, onEditField: noop, onApprove: noop, onDiscard: noop }} />
  </ReviewDialog></StoryFrame>;
}

function Preview() {
  const owner = queueStoryRow("failed", 71).runId;
  const runIds = signers.map((_, index) => queueStoryRow("done", 72 + index).runId);
  const members = signers.map((title, index) => ({
    kind: "record", title, status: "done", childRunIds: [runIds[index]],
    record: { runId: owner, recordId: `${"a".repeat(64)}#oath#${index + 1}` },
    ...(index === 0 ? { statusLabel: "Previewed" } : { statusLabel: "Skipped", skipReason: reason }),
    target: { section: "logs", runId: runIds[index], partitionDay: QUEUE_STORY_DAY, panelKind: "member", status: "done", workflowId: "oath-signature", label: "Oath Signature" },
  }));
  const row = queueStoryRow("failed", 71, {
    workflowId: "oath-upload", surfaceKind: "operation", panelKind: "group", dryRun: true, title: "August oaths.pdf",
    subtitle: { state: "present", value: "Oath Upload" }, cardLine: "A required result is unavailable",
    memberRunIds: runIds, memberRollup: { total: 2, terminal: 2, failed: 0 }, memberPreview: { state: "present", value: signers.join(", ") },
    recordMembers: { members, runIds }, actions: [], pipeline: [],
  });
  return <StoryFrame><main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns">
    <div className="dashboard-queue-column">
      <QueuePanel surfaces={[row]} outcomes={new Map()} panel={{ panelLabel: "Oath Upload" }}
        state={{ openWells: new Set([queueItemKey(row)]), nowIso: QUEUE_STORY_NOW, panelWorkflowId: "oath-upload" }}
        handlers={{ onSelect: noop, onOpenMember: noop }} actionsOf={surface => surface.actions} workflowLabelOf={() => "Oath Upload"} />
    </div>
    <div className="dashboard-log-column">
      <LogPanel title="Oath Signature" timeline={[]} steps={[]} body={{ trailingContent: <div className="p-4">
        <FullDryRunPreview facts={[]} stages={[
          { id: "approved-signer", label: "Read approved signer", state: "exercised", detail: "" },
          { id: "signature-plan", label: "Plan verified Oath Signature date", state: "exercised", detail: "" },
          { id: "crm-witness", label: "Check CRM Oath Signature history", state: "exercised", detail: "" },
          { id: "signature-profile", label: "Read Oath Signature dates", state: "skipped", detail: "Another path was selected" },
          { id: "signature-save", label: "Save Oath Signature date", state: "skipped", detail: reason },
        ]} />
      </div> }} />
    </div>
  </div></main></StoryFrame>;
}

const title = "Did the HR inquiry save in ServiceNow?";
const context = "Submit did not confirm. Check the saved inquiry and its attached PDF in ServiceNow.";
const decision: LogDecision = {
  title, state: "parked", message: context,
  served: { type: "write-unknown", title, context, choiceLabel: "Answer", options: [
    { id: "check-again", label: "Check again", hint: "Files nothing.", recommended: true, send: { via: "action", actionKey: "check-parked-write" } },
    { id: "saved", label: "Saved in ServiceNow", hint: "Relay cannot confirm this one. It stays parked.", send: { via: "action", actionKey: "confirm-write-saved" } },
    { id: "mark-as-failed", label: "Mark as failed", hint: "Ends the run. The save stays unresolved.", send: { via: "action", actionKey: "fail-read-back" } },
  ] },
};

export const OATH_STORIES = defineSurface("run-panel", { oath: {
  release: { title: "Approve two signed oaths", ready: "section[aria-label='OCR records']", render: () => <Release /> },
  preview: { title: "One previewed signer and one unsigned oath", ready: "[data-queue-member-word]", render: () => <Preview /> },
  parked: panel("An inquiry without a confirmed result", { name: "Oath Upload", timeline: [],
    steps: [{ id: "inquiry", title: "File the HR inquiry", system: "ServiceNow", time: "09:32:39",
      entries: [{ id: "answer", kind: "decision", time: "09:32:39", decision }] }] }, "[data-decision-state]"),
} });
