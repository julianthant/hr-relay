import { RunSpreadsheets } from "../../../../../../src/dashboard/surfaces/run-start/run-start-kit.js";
import { QueuePanel } from "../../../../../../src/dashboard/surfaces/queue/queue.js";
import { queueItemKey } from "../../../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { LogPanel } from "../../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import { MemberRunControls } from "../../../../../../src/dashboard/surfaces/run-detail/logs/log-member-controls.js";
import { queueParentFixture } from "../../queue-parent-fixture.js";
import { DryRunPreviewRegion, FullDryRunPreview } from "../../../../../../src/dashboard/surfaces/run-detail/logs/full-dry-run-preview.js";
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

function exercised(id: string, label: string) {
  return { id, label, state: "exercised" as const, detail: "" };
}

function branch(id: string, label: string, skipped: boolean) {
  return skipped ? { id, label, state: "skipped" as const, detail: "Another path was selected" } : exercised(id, label);
}

function referenceSteps(source: string, excluded: boolean) {
  const detail = excluded ? "Another path was selected" : "Not needed for this run";
  return [
    { id: `reference-fields-${source}`, label: "Compare reference fields", state: "skipped" as const, detail },
    { id: `reference-field-review-${source}`, label: "Review reference spreadsheet differences", state: "skipped" as const, detail },
  ];
}

function Preview({ skipped = true, unavailable = false, solo = false }: { skipped?: boolean; unavailable?: boolean; solo?: boolean }) {
  const names = solo ? signers.slice(0, 1) : signers;
  const owner = queueStoryRow("done", 71).runId;
  const runIds = names.map((_, index) => queueStoryRow("done", 72 + index).runId);
  const members = names.map((title, index) => ({
    kind: "record", title, status: "done", childRunIds: [runIds[index]],
    record: { runId: owner, recordId: `${"a".repeat(64)}#oath#${index + 1}` },
    ...(unavailable && index === names.length - 1 ? { statusLabel: "Save preview unavailable", previewState: "unavailable" }
      : index === 0 ? { statusLabel: "Previewed", previewState: "previewed" } : { statusLabel: "Skipped", previewState: "skipped", skipReason: reason }),
    target: { section: "logs", runId: runIds[index], partitionDay: QUEUE_STORY_DAY, panelKind: "member", status: "done", workflowId: "oath-signature", label: "Oath Signature" },
  }));
  const row = queueStoryRow("done", 71, {
    workflowId: "oath-upload", surfaceKind: "operation", panelKind: "group", dryRun: true, title: "August oaths.pdf",
    subtitle: { state: "present", value: "Oath Upload" }, keepGroup: true,
    memberRunIds: runIds, memberRollup: { total: names.length, terminal: names.length, failed: 0 }, memberPreview: { state: "present", value: names.join(", ") },
    recordMembers: { members, runIds }, actions: [], pipeline: [],
  });
  return <StoryFrame><main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns">
    <div className="dashboard-queue-column">
      <QueuePanel surfaces={[row]} outcomes={new Map()} panel={{ panelLabel: "Oath Upload" }}
        state={{ openWells: new Set([queueItemKey(row)]), nowIso: QUEUE_STORY_NOW, panelWorkflowId: "oath-upload" }}
        handlers={{ onSelect: noop, onOpenMember: noop }} actionsOf={surface => surface.actions} workflowLabelOf={() => "Oath Upload"} />
    </div>
    <div className="dashboard-log-column">
      <LogPanel title={skipped && !solo ? "Oath Signature 2" : "Oath Signature 1"} timeline={[]} steps={[]} body={{ trailingContent: <div className="p-4">
        {unavailable ? <DryRunPreviewRegion preview={{ state: "unavailable", reason: "save-preview-unavailable" }} /> :
        <FullDryRunPreview facts={skipped ? [] : [{ label: "Proposed oath date", value: "2026-08-14" }]} stages={[
          ...referenceSteps("start", false),
          exercised("approved-signer", "Verify approved OCR member"),
          exercised("crm-witness", "Check CRM Oath Signature history"),
          exercised("signature-plan", "Plan verified Oath Signature date"),
          exercised("signer-route", "Choose the verified signer path"),
          branch("signer-employment", "Search employee assignments", skipped),
          branch("employment-plan", "Confirm signer employment", skipped),
          branch("skipped-signature", "Record skipped Oath Signature signer", !skipped),
          branch("signature-profile", "Read Oath Signature dates", skipped),
          ...referenceSteps("signature-profile", skipped),
          { id: "signature-save", label: "Save Oath Signature date", state: skipped ? "skipped" : "not-clicked",
            detail: skipped ? reason : "Filled, verified and captured without submitting" },
        ]} />}
      </div> }} />
    </div>
  </div></main></StoryFrame>;
}

function Running({ renamed }: { renamed: boolean }) {
  const workflowLabel = "Oath Signature 2";
  const base = queueStoryRow("running", 72);
  const row = queueStoryRow("running", 72, { workflowId: "oath-signature", title: "10000002", logTitle: workflowLabel,
    displayName: renamed ? { state: "present", value: "Jamie Lane" } : base.displayName,
    parent: queueParentFixture(queueStoryRow("running", 71).runId),
    actions: [{ key: "pause", kind: "command", command: "pause", expectedVersion: base.rowRevision,
      label: "Pause", intent: "neutral", icon: "pause", placement: ["footer"] }, ...base.actions] });
  return <StoryFrame><LogPanel title={workflowLabel} header={{ toolbar: <MemberRunControls selection={{ row, workflowLabel }} onAction={noop} /> }}
    timeline={[]} steps={[{ id: "profile", title: "Read Oath Signature dates", time: "09:32:39", entries: [] }]} /></StoryFrame>;
}

const title = "Did the HR inquiry save in ServiceNow?";
const context = "Check the inquiry and its PDF in ServiceNow";
const decision: LogDecision = {
  title, state: "parked", message: context,
  served: { type: "write-unknown", title, context, choiceLabel: "Answer", options: [
    { id: "check-again", label: "Check again", hint: "Files nothing.", recommended: true, send: { via: "action", actionKey: "check-parked-write" } },
    { id: "saved", label: "Saved in ServiceNow", hint: "Saved leaves the save unresolved", send: { via: "action", actionKey: "confirm-write-saved" } },
    { id: "mark-as-failed", label: "Mark as failed", hint: "Ends the run without resolving the save", send: { via: "action", actionKey: "fail-read-back" } },
  ] },
};

export const OATH_STORIES = defineSurface("run-panel", { oath: {
  columns: { title: "Required columns for a disabled spreadsheet", render: () => <StoryFrame><div className="mx-auto w-96 pt-12">
    <RunSpreadsheets busy={false} catalogError={null} onRefresh={noop} reference={{ requiredFields: ["Employee ID", "Legal name", "Union code"],
      sheets: [{ libraryId: "roster", name: "Roster", pinned: true, worksheets: [] }], chosenSheetIds: [], several: false,
      worksheets: [], onPick: noop, onWorksheets: noop, onRemove: noop }} />
  </div></StoryFrame> },
  release: { title: "Approve two signed oaths", ready: "section[aria-label='OCR records']", render: () => <Release /> },
  preview: { title: "One previewed signer and one unsigned oath", ready: "[data-queue-member-word]", render: () => <Preview /> },
  unavailable: { title: "One unavailable signer beside a preview", render: () => <Preview unavailable /> },
  solo: { title: "Only signer unavailable", render: () => <Preview unavailable solo /> },
  running: { title: "Running signer", render: () => <Running renamed={false} /> },
  renamed: { title: "Renamed running signer", render: () => <Running renamed /> },
  date: { title: "Proposed oath date", ready: "[data-queue-member-word]", render: () => <Preview skipped={false} /> },
  parked: panel("An inquiry without a confirmed result", { name: "Oath Upload", timeline: [],
    steps: [{ id: "inquiry", title: "File the HR inquiry", system: "ServiceNow", time: "09:32:39",
      entries: [{ id: "answer", kind: "decision", time: "09:32:39", decision }] }] }, "[data-decision-state]"),
} });
