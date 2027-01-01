import type { RunDetailWire } from "../../models/dashboard/run-detail.js";
import type { DashboardClient } from "../client/index.js";
import { formatDuration, formatTimeWithSeconds } from "../lib/date-format.js";
import type { LogDecision } from "../surfaces/run-detail/logs/log-decision-model.js";
import type { LogEntry, LogStep } from "../surfaces/run-detail/logs/log-feed-model.js";
import type { LogTimelineStage } from "../surfaces/run-detail/logs/log-timeline-model.js";
import { REPLACED_READING, typedValuesEntry, usesTypedEntry } from "../surfaces/run-detail/logs/typed-values-model.js";
import { ucpathFoundPresentation, type UcpathFoundPresentation } from "../surfaces/run-detail/logs/ucpath-found-model.js";
import { plainStepLabel } from "./log-display.js";
import { decisionEventIds, decisionSteps, unansweredParkedWrite } from "./run-log-decisions.js";
import { endedStages } from "./run-log-ended-stages.js";
import { requireNative, RunLogIdentityError, validateRunLogSnapshot, type CategoryOf, type RunLogSnapshot, type TimelineCategory, type TimelineEvent } from "./run-log-identity.js";
import { cancelledEnding, entryWithSystem, heldSteps, reasoned, runDecisionStep, systemName, timelineState } from "./run-log-notes.js";
import { passedStages } from "./run-log-passed-stages.js";
import { rowSteps, type PlacedStep } from "./run-log-rows.js";

const EVENT_STATE_WORD = { done: "Done", active: "Running", failed: "Failed", blocked: "Waiting", cancelled: "Cancelled", skipped: "Skipped" } as const;

function gateCard(gate: RunDetailWire["gate"], event: TimelineEvent): LogDecision | undefined {
  if (gate.state === "absent" || gate.nodeId === undefined || requireNative(event.native).nodeId !== gate.nodeId) return undefined;
  if (gate.state === "open") return event.state === "blocked" && gate.decision !== undefined ? { state: "review", title: gate.decision.title, served: gate.decision } : undefined;
  return gate.answer === undefined ? undefined : { state: "review", title: plainStepLabel(gate.label), answered: gate.answer };
}

function skippedMessage(event: TimelineEvent, category: TimelineCategory | undefined, word: string): string {
  const reason = event.notRun.state === "present" ? event.notRun.reason : undefined;
  const typed = category?.typedValues;
  if (typed === undefined || typed.fields.length === 0) return reasoned(word, reason);
  if (event.state === "skipped" && reason === "operator-asserted") return REPLACED_READING;
  const byHand = typed.doneByHand?.some(nodeId => nodeId === requireNative(event.native).nodeId) === true;
  return reasoned(word, reason === "step-omitted" && !byHand ? "operator-asserted" : reason);
}

function actionLabel(label: string): string {
  if (label === "Read Exact Pending Set") return "Check pending terminations";
  if (label === "Bind the selected roster rows") return "Match selected roster rows";
  return plainStepLabel(label);
}

function eventEntry(event: TimelineEvent, detail: RunDetailWire, time: string, label: string): LogEntry | undefined {
  if (event.state === "pending") return undefined;
  const id = event.noteId, word = EVENT_STATE_WORD[event.state];
  if (detail.header.status === "interrupted" && (event.state === "active" || event.state === "blocked")) {
    return { kind: "note", id, time, message: `${label} · Interrupted here. The run stopped before this step finished.` };
  }
  if (detail.outcome.state === "terminal" && event.state === "active") {
    return { kind: "note", id, time, message: `${label} · Partly recorded` };
  }
  if (event.state === "done" || event.state === "active" || event.state === "failed") {
    return { kind: "note", id, time, message: `${label} · ${word}`, state: event.state, ...(event.state === "failed" ? { tone: "danger" } : {}) };
  }
  const category = detail.timeline.steps?.find(step => step.key === event.categoryKey);
  const reason = event.notRun.state === "present" ? event.notRun.reason : undefined;
  const message = skippedMessage(event, category, word);
  return { kind: "note", id, time, message: reason === "condition-false" || reason === "branch-not-selected" ? `${label} · ${message}` : message };
}

function parkedEvent({ detail, sections }: RunLogSnapshot): TimelineEvent | undefined {
  const parked = unansweredParkedWrite(detail, sections);
  if (parked === undefined) return undefined;
  const newest = detail.timeline.events.filter(event => event.native?.nodeId === parked.nodeId && event.native?.attempt === parked.attempt)
    .toSorted((left, right) => requireNative(left.native).order - requireNative(right.native).order).at(-1);
  return newest?.state === "active" ? newest : undefined;
}

function eventSteps(snapshot: RunLogSnapshot): PlacedStep[] {
  const { detail, sections } = snapshot, parked = parkedEvent(snapshot);
  const { gate } = detail;
  const shown = decisionEventIds(detail, sections);
  const events = detail.timeline.events.filter(event => !shown.has(requireNative(event.native).eventId));
  const gateEvent = events.find(event => gateCard(gate, event) !== undefined);
  return events.flatMap((event): PlacedStep[] => {
    const { order, nodeId } = requireNative(event.native);
    const time = formatTimeWithSeconds(event.at);
    const decision = event === gateEvent ? gateCard(gate, event) : undefined;
    if (decision !== undefined && gate.state !== "absent") {
      const id = gate.gateId;
      return [{ step: { id, time, title: plainStepLabel(gate.label), entries: [{ kind: "decision", id, time, decision }] }, order, nodeId }];
    }
    const title = actionLabel(event.label);
    const entry: LogEntry | undefined = event === parked ? { kind: "note", id: event.noteId, time, message: `${title} · Write parked` } : eventEntry(event, detail, time, title);
    return entry === undefined ? [] : [{ step: { id: event.noteId, time, title, entries: [entry] }, order, nodeId, groupable: true }];
  });
}

function stepHeading(step: LogStep, category: TimelineCategory | undefined, sameStep: boolean): Pick<LogStep, "title" | "header"> {
  const title = category === undefined ? step.title : plainStepLabel(category.label);
  const first = step.entries[0];
  const repeated = first?.kind === "decision" && first.decision.state !== "recorded" && (sameStep || first.decision.title === title);
  return repeated ? { title, header: false } : { title };
}

function groupSteps(placed: readonly PlacedStep[], categoryOf: CategoryOf): readonly PlacedStep[] {
  if (new Set(placed.map(({ step }) => step.id)).size !== placed.length) throw new RunLogIdentityError("RUN_LOG_ROW_IDENTITY_DUPLICATE");
  const ordered = placed.toSorted((left, right) => left.order - right.order);
  const systemOf = new Map(ordered.flatMap(({ step, nodeId }) => step.system === undefined || nodeId === undefined ? [] : [[nodeId, step.system] as const]));
  const grouped: PlacedStep[] = [];
  let previousKey: string | undefined;
  let entries: LogEntry[] = [];
  for (const current of ordered) {
    const { step, nodeId } = current;
    const category = categoryOf(nodeId);
    const system = step.system ?? category?.system ?? (nodeId === undefined ? undefined : systemOf.get(nodeId));
    const key = JSON.stringify([category?.key ?? step.id, system]);
    if (grouped.at(-1)?.groupable === true && current.groupable === true && key === previousKey) entries.push(...step.entries);
    else {
      entries = [...step.entries];
      grouped.push({ ...current, step: { ...step, entries, ...stepHeading(step, category, key === previousKey), ...(system === undefined ? {} : { system }) } });
    }
    previousKey = key;
  }
  return grouped;
}

function namedStep({ step, nodeId }: PlacedStep, categoryOf: CategoryOf): LogStep {
  const category = categoryOf(nodeId);
  const { system: raw, ...rest } = step;
  const entries = [...(category?.typedValues === undefined ? [] : [typedValuesEntry(step.id, step.time, category.typedValues)]),
    ...(category?.usesTyped === undefined ? [] : [usesTypedEntry(step.id, step.time, category.usesTyped)]), ...step.entries];
  const system = systemName(raw);
  return system === undefined ? { ...rest, entries } : { ...rest, system, entries: entries.map(entry => entryWithSystem(entry, system)) };
}

function timelineSubstep(member: TimelineCategory["members"][number]): LogTimelineStage["substeps"][number] {
  if (member.nodeId === undefined) throw new RunLogIdentityError("RUN_LOG_CATEGORY_MEMBER_IDENTITY_MISMATCH");
  return { id: member.nodeId, label: actionLabel(member.label), state: member.state === "replayed" ? "completed" : timelineState(member.state),
    ...(member.durationSec === undefined ? {} : { durationLabel: formatDuration(member.durationSec) }) };
}

function timelineStage(category: TimelineCategory, first: LogStep | undefined): LogTimelineStage {
  const system = systemName(category.system);
  if (category.key === undefined) throw new RunLogIdentityError("RUN_LOG_CATEGORY_IDENTITY_MISSING");
  return { id: category.key, label: plainStepLabel(category.label), state: category.state === "replayed" ? "completed" : timelineState(category.state),
    ...(first === undefined ? {} : { stepId: first.id, time: first.time }),
    ...(system === undefined ? {} : { system }),
    ...(category.durationSec === undefined ? {} : { durationLabel: formatDuration(category.durationSec) }),
    substeps: category.members.map(timelineSubstep) };
}

function lastRecordedTime(steps: readonly LogStep[]): string | undefined {
  const last = steps.at(-1), entry = last?.entries.at(-1);
  return entry !== undefined && "time" in entry && typeof entry.time === "string" ? entry.time : last?.time;
}

function lastEventTime(events: readonly TimelineEvent[]): string | undefined {
  if (events.length === 0) return undefined;
  return formatTimeWithSeconds(events.reduce((latest, event) => event.at > latest ? event.at : latest, events[0].at));
}

function closingSteps(detail: RunDetailWire, recorded: readonly LogStep[]): readonly LogStep[] {
  const time = detail.decision?.type === "paused" && detail.pausedAt !== undefined ? formatTimeWithSeconds(detail.pausedAt)
    : lastRecordedTime(recorded) ?? lastEventTime(detail.timeline.events);
  return [...runDecisionStep(detail.decision, time), ...cancelledEnding(detail.cancellation)];
}

type UcpathFindings = Readonly<{ stepId: string; presentation: UcpathFoundPresentation }>;
function ucpathFindingsOf({ sections }: RunLogSnapshot): UcpathFindings | undefined {
  for (const section of sections) {
    if (section.section !== "parked-write" || section.payload.ucpathFindings === undefined) continue;
    const { writeIntentId, ucpathFindings } = section.payload;
    return { stepId: writeIntentId, presentation: ucpathFoundPresentation(ucpathFindings) };
  }
  return undefined;
}

function failedStageLabels(stages: readonly LogTimelineStage[], status: RunDetailWire["header"]["status"]): readonly LogTimelineStage[] {
  if (status !== "failed") return stages;
  const lastReached = stages.findLastIndex(stage => stage.state !== "pending"
    || stage.substeps.some(step => step.state !== "pending"));
  const stoppedAtFailure = stages[lastReached]?.state === "failed";
  return stages.map((stage, index) => {
    if (stoppedAtFailure && index > lastReached) return { ...stage, statusLabel: "Not reached" };
    if (stage.state !== "failed") return stage;
    const lastMember = stage.substeps.findLastIndex(step => step.state !== "pending");
    return { ...stage, substeps: stage.substeps.map((step, position) => position > lastMember
      ? { ...step, statusLabel: "Not reached" } : step) };
  });
}

export type RunLogProjection = Readonly<{ steps: readonly LogStep[]; timeline: readonly LogTimelineStage[]; ucpathFindings?: UcpathFindings }>;

export function projectRunLogs(snapshot: RunLogSnapshot, client: Pick<DashboardClient, "artifactUrl">): RunLogProjection {
  const { categories, categoryOf } = validateRunLogSnapshot(snapshot);
  const { detail, sections } = snapshot;
  const grouped = groupSteps([...rowSteps(snapshot, client), ...decisionSteps(detail, sections), ...eventSteps(snapshot)], categoryOf);
  const served = categories.map(category => timelineStage(category, grouped.find(({ nodeId }) => categoryOf(nodeId) === category)?.step));
  const stages = passedStages(served, detail, unansweredParkedWrite(detail, sections)?.nodeId);
  const labels = failedStageLabels(stages, detail.header.status);
  const { outcome } = detail;
  const preview = outcome.state === "terminal" && outcome.rehearsal === true ? snapshot.logs.dryRunPreview : undefined;
  const timeline = outcome.state === "terminal" ? endedStages(labels, categories, preview) : labels;
  const recorded = grouped.length > 0 ? grouped.map(placed => namedStep(placed, categoryOf)) : heldSteps(detail.heldBeforeStart);
  const ucpathFindings = ucpathFindingsOf(snapshot);
  return { steps: [...recorded, ...closingSteps(detail, recorded)], timeline, ...(ucpathFindings === undefined ? {} : { ucpathFindings }) };
}
