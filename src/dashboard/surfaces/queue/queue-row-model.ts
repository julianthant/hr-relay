import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { isTerminalQueueStatus } from "../../../models/dashboard/projection.js";
import { dsStatusOf, PROPOSED_STATUS, type ProposedStatus, type QueueBusinessOutcome, type QueueStatus } from "../shared/status/status-model.js";
import { testInstanceHazardTitle, testInstanceSystems } from "../shared/status/test-instance-hazard.js";
import { plural } from "../shared/status/format.js";
import { isNeedsDuo, isStarting, NEEDS_DUO_LABEL, NEEDS_DUO_MEANING, queuePauseLabel, STARTING_LABEL, type LinkedRunWire, type QueueSurfaceWire } from "./queue-model.js";
import { rowStatus, type MemberNeed } from "./queue-bands-model.js";
import type { QueueBatch } from "./queue-batches-model.js";

const TITLE_TAIL_LENGTH = 16;

export function splitRowTitle(title: string): { head: string; tail: string } {
  if (title.length <= TITLE_TAIL_LENGTH * 2) return { head: title, tail: "" };
  return { head: title.slice(0, -TITLE_TAIL_LENGTH), tail: title.slice(-TITLE_TAIL_LENGTH) };
}

const PARKED_WITHHELD: ReadonlySet<string> = new Set(["rerun", "delete", "cancel", "cancel-tree"]);
const PARKED_NOTE = "Open the run to check the write.";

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

function badgePresentation(surface: QueueSurfaceWire, status: ProposedStatus, starting: boolean, paused: boolean) {
  const needsDuo = isNeedsDuo(surface);
  return {
    status: needsDuo ? "waiting" as const : status,
    paused,
    label: needsDuo ? NEEDS_DUO_LABEL : starting ? STARTING_LABEL : undefined,
    meaning: needsDuo ? NEEDS_DUO_MEANING : undefined,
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

function stepPrefix(surface: QueueSurfaceWire): string | undefined {
  const total = surface.pipeline.length;
  if (total === 0) return undefined;
  const current = Math.min(total, surface.pipeline.filter(step => step.state === "done").length + 1);
  return `Step ${String(current)} of ${String(total)}`;
}

function finishedLine(surface: QueueSurfaceWire, warning: ReturnType<typeof warningChip>, outcome: QueueBusinessOutcome | undefined): readonly (string | undefined)[] {
  return [(outcome ?? surface.outcome)?.label, warning === undefined ? undefined : `${plural(warning.count, "warning")}: ${warning.title}`];
}

function pausedLine(surface: QueueSurfaceWire, message: string | undefined): readonly (string | undefined)[] {
  const resumable = surface.pauseControl?.state === "paused" && surface.pauseControl.command === "resume";
  return [queuePauseLabel(surface), resumable ? undefined : message];
}

function statusLine(surface: QueueSurfaceWire, status: ProposedStatus, { actions, need, outcome }: {
  actions: readonly Pick<ActionDescriptorWire, "key">[]; need?: MemberNeed; outcome?: QueueBusinessOutcome;
}): readonly (string | undefined)[] {
  const message = surface.liveMessage.state === "present" ? surface.liveMessage.value : undefined;
  if (isNeedsDuo(surface)) return [NEEDS_DUO_MEANING];
  if (queuePauseLabel(surface) !== undefined) return pausedLine(surface, message);
  if (need !== undefined) return needLine(surface, status, need, outcome);
  if (status === "running") return [stepPrefix(surface), message];
  if (status === "verifiedDone" || status === "doneWarnings") return finishedLine(surface, warningChip(surface, status, undefined), outcome);
  if (status === "parked") return [message ?? (actions.some(action => PARKED_WITHHELD.has(action.key)) ? PROPOSED_STATUS.parked.meaning : PARKED_NOTE)];
  if (status === "interrupted") return ["Interrupted", message];
  return [message ?? (status === "queued" ? undefined : PROPOSED_STATUS[status].meaning)];
}

function needLine(surface: QueueSurfaceWire, status: ProposedStatus, need: MemberNeed, outcome: QueueBusinessOutcome | undefined): readonly (string | undefined)[] {
  if (need.count > 0) return [`${plural(need.count, "person", "people")} to check`];
  const person = need.person === undefined ? [] : statusLine(need.person, status, { actions: need.person.actions });
  return [...person, ...finishedLine(surface, warningChip(surface, status, undefined), outcome)];
}

type Rollup = Readonly<{ total: number; terminal: number; failed: number; interrupted?: number; cancelled?: number }>;

export function rollupLine({ total, terminal, failed, interrupted = 0, cancelled }: Rollup): { done: string; rest: readonly string[] } {
  const rest = [[failed, "failed"], [interrupted, "interrupted"], [cancelled ?? 0, "cancelled"]] as const;
  return { done: cancelled === undefined ? `${String(terminal)} of ${String(total)} finished` : `${String(terminal - failed - interrupted - cancelled)} of ${String(total)} done`,
    rest: rest.flatMap(([count, word]) => count > 0 ? [`${String(count)} ${word}`] : []) };
}

export function rowPresentation(surface: QueueSurfaceWire, {
  actions = surface.actions,
  batch,
  bandStatus,
  need,
  outcome,
}: {
  actions?: readonly Pick<ActionDescriptorWire, "key">[];
  batch?: QueueBatch;
  bandStatus?: QueueStatus;
  need?: MemberNeed;
  outcome?: QueueBusinessOutcome;
} = {}) {
  const status = batch === undefined ? rowStatus(bandStatus === undefined ? surface : { ...surface, status: bandStatus }, need) : dsStatusOf(batch.status);
  const starting = batch === undefined && isStarting(surface);
  return {
    badge: badgePresentation(surface, status, starting, (batch ?? surface).pauseControl?.state === "paused"),
    status,
    memberStatus: need === undefined ? undefined : status,
    tag: rowTag(surface, batch),
    line: batch === undefined ? statusLine(surface, status, { actions, need, outcome }).filter(part => part !== undefined).join(" · ") : "",
    linkedRuns: batch === undefined ? surface.linkedRuns.map(linkedRunPresentation) : [],
  };
}
