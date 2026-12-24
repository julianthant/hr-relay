import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { isTerminalQueueStatus } from "../../../models/dashboard/projection.js";
import { dsStatusOf, type ProposedStatus, type QueueBusinessOutcome, type QueueStatus } from "../shared/status/status-model.js";
import { testInstanceHazardTitle, testInstanceSystems } from "../shared/status/test-instance-hazard.js";
import { plural } from "../shared/status/format.js";
import { isNeedsDuo, isStarting, NEEDS_DUO_LABEL, NEEDS_DUO_MEANING, queuePauseLabel, STARTING_LABEL, type LinkedRunWire, type QueueSurfaceWire } from "./queue-model.js";
import { rowStatus, type MemberNeed } from "./queue-bands-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { CANCELLED_TEXT, DUO_TEXT, RETRIES_TEXT, said, STATE_TEXT, stated, type CardText } from "./queue-row-text.js";

const TITLE_TAIL_LENGTH = 16;

export function splitRowTitle(title: string): { head: string; tail: string } {
  if (title.length <= TITLE_TAIL_LENGTH * 2) return { head: title, tail: "" };
  return { head: title.slice(0, -TITLE_TAIL_LENGTH), tail: title.slice(-TITLE_TAIL_LENGTH) };
}

const FACTS_SHOWN = 3;

export type RowFact = Extract<QueueSurfaceWire["facts"], { state: "present" }>["value"][number];

export function rowFacts(...surfaces: readonly (QueueSurfaceWire | undefined)[]): readonly RowFact[] {
  for (const surface of surfaces) if (surface?.facts.state === "present") return surface.facts.value.slice(0, FACTS_SHOWN);
  return [];
}

const SHORT_LABEL: Partial<Record<string, string>> = { "Employee ID": "EID", "Start date": "Starts" };

export function factLead({ label, value }: RowFact): string | undefined {
  return /\p{L}/u.test(value) ? undefined : SHORT_LABEL[label] ?? label.replace(/ date$/u, "");
}

export function queueWarningTitle(surface: QueueSurfaceWire): string | undefined {
  if (surface.warnings.state !== "present") return undefined;
  return dsStatusOf(surface.status) === "failed" && surface.liveMessage.state === "present" ? surface.liveMessage.value : surface.warnings.first;
}

export function linkedRunPresentation(link: LinkedRunWire) {
  return {
    link,
    status: dsStatusOf(link.status),
    title: isTerminalQueueStatus(link.status) ? undefined : `Waiting on ${link.label}`,
  };
}

function warningChip(surface: QueueSurfaceWire, status: ProposedStatus, batch: QueueBatch | undefined) {
  if (batch === undefined) {
    if (surface.warnings.state !== "present" && status !== "doneWarnings") return undefined;
    return { title: queueWarningTitle(surface) ?? "Done with warnings",
      count: surface.warnings.state === "present" ? surface.warnings.count : 1 };
  }
  const batchWarnings = batch.members.flatMap(member => member.warnings.state === "present" ? [member.warnings] : []);
  if (batchWarnings.length === 0) return undefined;
  return { title: batchWarnings.map(value => value.first).join("; "),
    count: batchWarnings.reduce((total, value) => total + value.count, 0) };
}

function testChip(surface: QueueSurfaceWire, batch: QueueBatch | undefined) {
  const testSystems = batch === undefined ? testInstanceSystems(surface.resolvedInstances)
    : [...new Set(batch.members.flatMap(member => testInstanceSystems(member.resolvedInstances)))];
  if (testSystems.length === 0) return undefined;
  return { title: testInstanceHazardTitle(testSystems) };
}

function rehearsalChip(surface: QueueSurfaceWire, batch: QueueBatch | undefined) {
  if (batch === undefined) {
    return surface.dryRun ? { title: "Dry run: nothing is written." } : undefined;
  }
  return batch.members.some(member => member.dryRun)
    ? { title: "Includes dry-run people. Nothing is written for them." } : undefined;
}

export type RowView = ReturnType<typeof rowPresentation>;

function markPresentation(surface: QueueSurfaceWire, shown: ProposedStatus, batch: QueueBatch | undefined) {
  const needsDuo = isNeedsDuo(surface);
  return {
    status: needsDuo ? "waiting" as const : shown,
    paused: (batch ?? surface).pauseControl?.state === "paused",
    label: needsDuo ? NEEDS_DUO_LABEL : batch === undefined && isStarting(surface) ? STARTING_LABEL : undefined,
  };
}

function stepsPresentation({ pipeline }: QueueSurfaceWire) {
  if (pipeline.length === 0) return undefined;
  const done = pipeline.filter(step => step.state === "done").length;
  return {
    count: `${String(Math.min(pipeline.length, done + 1))} of ${String(pipeline.length)}`,
    share: Math.min(1, (done + 0.5) / pipeline.length),
    current: pipeline.find(step => step.state === "active")?.label,
  };
}

export interface RowTag {
  readonly label: "Dry run" | "Test";
  readonly title: string;
}

function rowTag(surface: QueueSurfaceWire, batch: QueueBatch | undefined): RowTag | undefined {
  const test = testChip(surface, batch);
  const rehearsal = rehearsalChip(surface, batch);
  if (rehearsal !== undefined) return { label: "Dry run", title: [rehearsal.title, test?.title].filter(text => text !== undefined).join(" ") };
  return test === undefined ? undefined : { label: "Test", title: test.title };
}

function warningLine(warning: ReturnType<typeof warningChip>): readonly CardText[] {
  if (warning === undefined) return [];
  const count = plural(warning.count, "warning");
  return [said(`${count}: ${warning.title}`, count)];
}

type LineInput = Readonly<{ need?: MemberNeed; outcome?: QueueBusinessOutcome }>;

function pausedLine(surface: QueueSurfaceWire, message: string | undefined): readonly CardText[] {
  const label = queuePauseLabel(surface) ?? "Paused";
  const resumable = surface.pauseControl?.state === "paused" && surface.pauseControl.command === "resume";
  if (resumable || message === undefined) return stated(label);
  const waits = message === ERROR_CATALOG.RUN_RESUME_AWAITS_RETRIED_MEMBERS.text;
  return [...stated(label), waits ? { card: RETRIES_TEXT, full: message } : said(message, "")];
}

function statusLine(surface: QueueSurfaceWire, status: ProposedStatus, { need, outcome }: LineInput): readonly CardText[] {
  const message = surface.liveMessage.state === "present" ? surface.liveMessage.value : undefined;
  if (isNeedsDuo(surface)) return [{ card: DUO_TEXT, full: NEEDS_DUO_MEANING }];
  if (queuePauseLabel(surface) !== undefined) return pausedLine(surface, message);
  if (need !== undefined) return needLine(surface, status, need, outcome);
  if (status === "verifiedDone" || status === "doneWarnings") return [...stated(outcome?.label), ...warningLine(warningChip(surface, status, undefined))];
  if (status === "running" || status === "queued") return message === undefined ? [] : [said(message, STATE_TEXT[status])];
  const { cancelledBy } = surface;
  return [said(message, cancelledBy === undefined || cancelledBy === "operator" ? STATE_TEXT[status] : CANCELLED_TEXT[cancelledBy])];
}

function needLine(surface: QueueSurfaceWire, status: ProposedStatus, need: MemberNeed, outcome: QueueBusinessOutcome | undefined): readonly CardText[] {
  if (need.count > 0) return stated(`${plural(need.count, "person", "people")} to check`);
  const person = need.person === undefined ? [] : statusLine(need.person, status, {});
  return [...person, ...stated(outcome?.label), ...warningLine(warningChip(surface, status, undefined))];
}

type Rollup = Readonly<{ total: number; terminal: number; failed: number; interrupted?: number; cancelled?: number }>;

export function rollupLine({ total, terminal, failed, interrupted = 0, cancelled }: Rollup): { done: string; rest: readonly string[] } {
  const rest = [[failed, "failed"], [interrupted, "interrupted"], [cancelled ?? 0, "cancelled"]] as const;
  return { done: cancelled === undefined ? `${String(terminal)} of ${String(total)} finished` : `${String(terminal - failed - interrupted - cancelled)} of ${String(total)} done`,
    rest: rest.flatMap(([count, word]) => count > 0 ? [`${String(count)} ${word}`] : []) };
}

export function rowPresentation(surface: QueueSurfaceWire, {
  batch,
  bandStatus,
  need,
  outcome = surface.outcome,
  facts = rowFacts(surface),
}: {
  batch?: QueueBatch;
  bandStatus?: QueueStatus;
  need?: MemberNeed;
  outcome?: QueueBusinessOutcome;
  facts?: readonly RowFact[];
} = {}) {
  const status = batch === undefined ? rowStatus(bandStatus === undefined ? surface : { ...surface, status: bandStatus }, need) : dsStatusOf(batch.status);
  const texts = batch === undefined ? statusLine(surface, status, { need, outcome: facts.some(fact => fact.value === outcome?.label) ? undefined : outcome }) : [];
  return {
    badge: markPresentation(surface, status, batch),
    facts,
    steps: batch === undefined && status === "running" ? stepsPresentation(need?.person ?? surface) : undefined,
    status,
    memberStatus: need === undefined ? undefined : status,
    tag: rowTag(surface, batch),
    line: texts.map(text => text.card).filter(card => card !== "").join(" · "),
    full: texts.map(text => text.full).join(" · "),
    linkedRuns: batch === undefined ? surface.linkedRuns.map(linkedRunPresentation) : [],
  };
}
