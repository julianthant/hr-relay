import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { isTerminalQueueStatus } from "../../../models/dashboard/projection.js";
import { dsStatusOf, PROPOSED_STATUS, statusText, type ProposedStatus, type QueueBusinessOutcome, type QueueStatus } from "../shared/status/status-model.js";
import { testInstanceHazardTitle, testInstanceSystems } from "../shared/status/test-instance-hazard.js";
import { plural } from "../shared/status/format.js";
import { isNeedsDuo, isStarting, NEEDS_DUO_LABEL, NEEDS_DUO_MEANING, queuePauseLabel, STARTING_LABEL, type LinkedRunWire, type QueueSurfaceWire } from "./queue-model.js";
import { rowStatus, type MemberNeed } from "./queue-bands-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { stepsPresentation } from "./queue-row-steps.js";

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

export const SENTENCE_TONE: Record<ProposedStatus, string> = {
  waiting: "text-ui-info",
  failed: "text-ui-danger",
  interrupted: "text-[color:var(--ds-status-parked-fg)]",
  parked: "text-[color:var(--ds-status-parked-fg)]",
  running: "text-[color:var(--ds-fg-muted)]",
  cancelling: "text-[color:var(--ds-fg-muted)]",
  queued: "text-[color:var(--ds-fg-muted)]",
  verifiedDone: "text-[color:var(--ds-fg-muted)]",
  doneWarnings: "text-[color:var(--ds-fg-muted)]",
  cancelled: "text-[color:var(--ds-fg-muted)]",
};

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

const MARKED: ReadonlySet<ProposedStatus> = new Set(["running", "waiting", "failed", "interrupted"]);

function badgePresentation(surface: QueueSurfaceWire, shown: ProposedStatus, batch: QueueBatch | undefined) {
  const needsDuo = isNeedsDuo(surface);
  const status = needsDuo ? "waiting" as const : shown;
  const { pauseControl } = batch ?? surface;
  return {
    status,
    pauseControl,
    hideIcon: !MARKED.has(status),
    label: needsDuo ? NEEDS_DUO_LABEL : batch === undefined && isStarting(surface) ? STARTING_LABEL : undefined,
    meaning: needsDuo ? NEEDS_DUO_MEANING : undefined,
    ...(batch === undefined ? { interrupt: surface.interrupt, cancelledBy: surface.cancelledBy } : {}),
  };
}

function badgeOutcome(outcome: QueueBusinessOutcome | undefined, status: ProposedStatus, facts: readonly RowFact[]): QueueBusinessOutcome | undefined {
  if (outcome === undefined || !facts.some(fact => fact.value === outcome.label)) return outcome;
  return { ...outcome, label: statusText(status) };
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

function warningLine(warning: ReturnType<typeof warningChip>): string | undefined {
  return warning === undefined ? undefined : `${plural(warning.count, "warning")}: ${warning.title}`;
}

function pausedLine(surface: QueueSurfaceWire, message: string | undefined): readonly (string | undefined)[] {
  const resumable = surface.pauseControl?.state === "paused" && surface.pauseControl.command === "resume";
  return [resumable ? undefined : message];
}

function statusLine(surface: QueueSurfaceWire, status: ProposedStatus, { actions, need, outcome }: {
  actions: readonly Pick<ActionDescriptorWire, "key">[]; need?: MemberNeed; outcome?: QueueBusinessOutcome;
}): readonly (string | undefined)[] {
  const message = surface.liveMessage.state === "present" ? surface.liveMessage.value : undefined;
  if (isNeedsDuo(surface)) return [NEEDS_DUO_MEANING];
  if (queuePauseLabel(surface) !== undefined) return pausedLine(surface, message);
  if (need !== undefined) return needLine(surface, status, need, outcome);
  if (status === "running") return [message];
  if (status === "verifiedDone" || status === "doneWarnings") return [warningLine(warningChip(surface, status, undefined))];
  if (status === "parked") return [message ?? (actions.some(action => PARKED_WITHHELD.has(action.key)) ? PROPOSED_STATUS.parked.meaning : PARKED_NOTE)];
  if (status === "interrupted") return [message];
  return [message ?? (status === "queued" ? undefined : PROPOSED_STATUS[status].meaning)];
}

function needLine(surface: QueueSurfaceWire, status: ProposedStatus, need: MemberNeed, outcome: QueueBusinessOutcome | undefined): readonly (string | undefined)[] {
  if (need.count > 0) return [`${plural(need.count, "person", "people")} to check`];
  const person = need.person === undefined ? [] : statusLine(need.person, status, { actions: need.person.actions });
  return [...person, outcome?.label, warningLine(warningChip(surface, status, undefined))];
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
  outcome = surface.outcome,
  facts = rowFacts(surface),
}: {
  actions?: readonly Pick<ActionDescriptorWire, "key">[];
  batch?: QueueBatch;
  bandStatus?: QueueStatus;
  need?: MemberNeed;
  outcome?: QueueBusinessOutcome;
  facts?: readonly RowFact[];
} = {}) {
  const status = batch === undefined ? rowStatus(bandStatus === undefined ? surface : { ...surface, status: bandStatus }, need) : dsStatusOf(batch.status);
  return {
    badge: { ...badgePresentation(surface, status, batch), outcome: batch === undefined ? badgeOutcome(outcome, status, facts) : undefined },
    facts,
    steps: batch === undefined && status === "running" ? stepsPresentation(need?.person ?? surface) : undefined,
    status,
    memberStatus: need === undefined ? undefined : status,
    tag: rowTag(surface, batch),
    line: batch === undefined ? statusLine(surface, status, { actions, need, outcome: facts.some(fact => fact.value === outcome?.label) ? undefined : outcome }).filter(part => part !== undefined).join(" · ") : "",
    linkedRuns: batch === undefined ? surface.linkedRuns.map(linkedRunPresentation) : [],
  };
}
