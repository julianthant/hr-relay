import { useMemo, useState } from "react";
import { IsoInstantSchema } from "../../../../../src/rules/identity/ids.js";
import type { DashboardActionHandler } from "../../../../../src/dashboard/surfaces/shared/actions/actions.js";
import { LogPanel } from "../../../../../src/dashboard/surfaces/run-detail/log-panel.js";
import { RunStateChips } from "../../../../../src/dashboard/surfaces/run-detail/run-state-chips.js";
import { Pause, Square } from "lucide-react";
import { ConfirmDialog } from "../../../../../src/dashboard/ds/ui.js";
import { queueRowTitle } from "../../../../../src/dashboard/surfaces/queue/queue-model.js";
import { LogHeaderButton } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-action-button.js";
import { rerunAction } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { answeredRow, type LogDecision } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import type { LogDecisionHandler } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-entry.js";
import type { LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import type { LogSelection } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import type { LogTimelineStage } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-timeline-model.js";
import { decisionScenarios, previewScenarios } from "./log-fixture.js";
import { continuedLookupTimeline, selectedLogPresentation, selectedLogSample } from "./log-selected-fixture.js";

function resolveScenario(id: string, preview?: ReturnType<typeof selectedLogSample>, selected?: ReturnType<typeof selectedLogPresentation>) {
  if (id === "preview" && preview) return preview;
  if (id === "selected" && selected) return { ...selected, id, label: "Queue facts", subject: "" };
  return [...previewScenarios, ...decisionScenarios].find(item => item.id === id);
}

function previewId(selection?: LogSelection) {
  return new URLSearchParams(typeof window === "undefined" ? "" : window.location.search).get("logPreview") ?? (selection ? "preview" : "separation");
}

export function LogPreview({ selection, onAction }: { selection?: LogSelection; onAction?: DashboardActionHandler }) {
  const scenarioId = previewId(selection);
  const [edited, setEdited] = useState<{ basis: string; steps: readonly LogStep[]; timeline: readonly LogTimelineStage[] }>();
  const row = selection?.row, workflowLabel = selection?.workflowLabel;
  const selected = useMemo(() => row && workflowLabel !== undefined ? selectedLogPresentation({ row, workflowLabel }) : undefined, [row, workflowLabel]);
  const preview = useMemo(() => row && workflowLabel !== undefined ? selectedLogSample({ row, workflowLabel }) : undefined, [row, workflowLabel]);
  const scenario = resolveScenario(scenarioId, preview, selected);
  if (!scenario) throw new Error("log-sample-scenario-missing");
  const basis = scenarioId === "preview" && selection ? `${scenarioId}:${selection.row.updatedAt}:${selection.row.status}` : scenarioId;
  const { steps, timeline } = edited?.basis === basis ? edited : scenario;
  const answerSteps = (current: typeof edited, id: string, { optionId, label, answeredInput }: { optionId: string;
    label: string; answeredInput?: string }) => (current?.basis === basis ? current.steps : scenario.steps).map(step =>
    ({ ...step, entries: step.entries.map(entry => entry.id !== id || entry.kind !== "decision" ? entry
    : { ...entry, decision: { ...withoutServed(entry.decision), ...(answeredInput ? { answeredInput } : {}), answered: { optionId, label, at: PREVIEW_ANSWERED_AT, actor: { kind: "person" as const, name: "Alex Rivera" } } } }) }));
  const decide: LogDecisionHandler = (id, option, answer) => {
    const label = answeredRow(option, answer)?.name ?? option.label;
    setEdited(current => {
      const nextSteps = answerSteps(current, id, { optionId: option.id, label, answeredInput: option.input?.kind === "text" ? answer.text?.trim() : undefined });
      if (scenarioId === "preview" && option.id === "approve-lookup-match" && !nextSteps.some(step => step.id === "lookup-job")) {
        nextSteps.push({ id: "lookup-job", time: "09:40:20", title: "Read employment record", system: "UCPath", entries: [{ kind: "note", id: "lookup-job-started", time: "09:40:20", message: `Reading the employment record for ${preview?.subject}.`, tone: "info" }] });
      }
      return { basis, timeline: scenarioId === "preview" ? continuedLookupTimeline(current?.basis === basis ? current.timeline : scenario.timeline, option.id) : scenario.timeline, steps: nextSteps };
    });
  };
  const cancelPreview = (id: string) => setEdited(current => ({ basis, timeline: current?.basis === basis ?
    current.timeline : scenario.timeline, steps: answerSteps(current, id, { optionId: "cancel-run", label: "Cancel run" }) }));
  const title = scenarioTitle(scenarioId, selected, scenario.subject);
  const controls = previewControls(scenarioId, selection, onAction);
  return <LogPanel key={basis} title={title} steps={steps} timeline={timeline}
    onDecision={scenarioId === "selected" ? undefined : decide}
    onCancelRun={scenarioId === "selected" ? undefined : cancelPreview}
    header={{ status: selection === undefined ? undefined : <RunStateChips row={selection.row} />, ...controls }}
    body={{ initialStepId: scenarioId === "preview" ? preview?.initialStepId : undefined }} />;
}

const PREVIEW_ANSWERED_AT = IsoInstantSchema.parse("2026-08-03T16:41:05.000Z");

const withoutServed = ({ served: _served, ...rest }: LogDecision): LogDecision => rest;

function PreviewMemberControls({ selection, onAction }: { selection: LogSelection; onAction?: DashboardActionHandler }) {
  const [confirming, setConfirming] = useState(false);
  const { row } = selection;
  if (row.parent === null || row.status !== "running") return null;
  const title = queueRowTitle(row);
  const target = { runId: row.runId, expectedVersion: row.rowRevision };
  const pause = row.actions.find(action => action.kind === "command" && action.command === "pause");
  const stop = row.actions.find(action => action.kind === "command" && action.command === "cancel");
  const run = (action: typeof pause) => { if (action !== undefined) void onAction?.(action, target); };
  return <>
    <LogHeaderButton label={`Pause ${title}`} icon={<Pause aria-hidden className="size-4" />} onClick={() => run(pause)} />
    <LogHeaderButton label={`Stop ${title}`} icon={<Square aria-hidden className="size-4" />} onClick={() => setConfirming(true)} />
    <ConfirmDialog open={confirming} onOpenChange={setConfirming} title={`Stop ${title}?`} description="Relay stops this run after its current step. Nothing already saved is undone." confirmLabel="Stop" destructive
      onConfirm={() => { setConfirming(false); run(stop); }} />
  </>;
}

function scenarioTitle(id: string, selected: ReturnType<typeof selectedLogPresentation> | undefined, subject: string) {
  return id === "selected" && selected ? selected.title : subject;
}

function previewControls(id: string, selection?: LogSelection, onAction?: DashboardActionHandler) {
  const controls = id === "preview" || id === "selected";
  return {
    toolbar: controls ? selection && <PreviewMemberControls selection={selection} onAction={onAction} /> : undefined,
    rerun: controls ? rerunAction(selection, onAction) : undefined,
  };
}
