import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { dsStatusOf, statusText, type ProposedStatus, type QueueBusinessOutcome, type QueueStatus } from "../shared/status/status-model.js";
import { testInstanceHazardTitle, testInstanceSystems } from "../shared/status/test-instance-hazard.js";
import { plural } from "../shared/status/format.js";
import { isNeedsDuo, isStarting, NEEDS_DUO_LABEL, NEEDS_DUO_MEANING, queuePauseLabel, STARTING_LABEL, type LinkedRunWire, type QueueSurfaceWire } from "./queue-model.js";
import { rowStatus, type MemberNeed } from "./queue-bands-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { CANCELLED_TEXT, DUO_TEXT, RETRIES_TEXT, said, STATE_TEXT, stated, type CardRollup, type CardText } from "./queue-row-text.js";

const FACTS_SHOWN = 3;
export type RowFact = Extract<QueueSurfaceWire["facts"], { state: "present" }>["value"][number];

export function rowFacts(...surfaces: readonly (QueueSurfaceWire | undefined)[]): readonly RowFact[] {
  for (const surface of surfaces) if (surface?.facts.state === "present") return surface.facts.value.slice(0, FACTS_SHOWN);
  return [];
}

export function factsText(facts: readonly RowFact[]): string {
  return facts.map(({ label, value }) => `${label}: ${value}`).join(" · ");
}

export function factLead({ label, value }: RowFact): string | undefined {
  return /\p{L}/u.test(value) ? undefined : label === "Start date" ? "Starts" : label.replace(/ date$/u, "");
}

export function queueWarningTitle(surface: QueueSurfaceWire): string | undefined {
  if (surface.warnings.state !== "present") return undefined;
  return dsStatusOf(surface.status) === "failed" && surface.liveMessage.state === "present" ? surface.liveMessage.value : surface.warnings.first;
}

export type RunLink = Readonly<{ key: string; name: string; onOpen: () => void }>;

export function openRunName(what: string, status: QueueSurfaceWire["status"]): string {
  return `Open ${what}, ${statusText(dsStatusOf(status)).toLowerCase()}`;
}

export function linkedRunLinks(runs: readonly LinkedRunWire[], onOpen: ((link: LinkedRunWire) => void) | undefined): readonly RunLink[] {
  return runs.map(link => ({ key: link.runId, name: openRunName(`${link.label} run`, link.status), onOpen: () => onOpen?.(link) }));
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

const ENDED_TIMING: Partial<Record<ProposedStatus, string>> = { verifiedDone: "in", doneWarnings: "in", failed: "after", interrupted: "after", cancelled: "after" };
export function markTiming({ status, paused }: ReturnType<typeof markPresentation>, ended: boolean, duration: string | undefined): string | undefined {
  const word = ENDED_TIMING[status];
  if (duration === undefined || ended !== (word !== undefined)) return undefined;
  if (word !== undefined) return ` ${word} ${duration}`;
  return status === "running" && !paused ? ` for ${duration}` : `, open for ${duration}`;
}

function stepsPresentation({ pipeline, childrenReady }: QueueSurfaceWire) {
  if (pipeline.length === 0) return undefined;
  const done = pipeline.filter(step => step.state === "done").length;
  return {
    count: `${String(Math.min(pipeline.length, done + 1))} of ${String(pipeline.length)}`,
    share: Math.min(1, (done + 0.5) / pipeline.length),
    current: childrenReady === true ? undefined : pipeline.find(step => step.state === "active")?.label,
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

function saveLine(surface: QueueSurfaceWire, status: ProposedStatus, message: string | undefined, people: readonly CardText[]): readonly CardText[] {
  const label = people[0]?.card;
  if (surface.cardLine !== undefined && surface.cardLine !== label) return [...plainLine(surface, status, message), ...people];
  if (message === undefined || message === label) return people;
  return surface.cardLine === undefined ? [said(message, ""), ...people] : [...people, { card: "", full: message }];
}

function statusLine(surface: QueueSurfaceWire, status: ProposedStatus, { need, outcome }: LineInput): readonly CardText[] {
  const message = surface.liveMessage.state === "present" ? surface.liveMessage.value : undefined;
  if (isNeedsDuo(surface)) return [{ card: DUO_TEXT, full: NEEDS_DUO_MEANING }];
  if (queuePauseLabel(surface) !== undefined) return pausedLine(surface, message);
  if (need !== undefined) {
    const people = needLine(surface, status, need, outcome);
    if (need.person?.runId === surface.runId) return people;
    if (need.needsSaveAnswer) return saveLine(surface, status, message, people);
    return surface.cardLine === undefined ? people : [...plainLine(surface, status, message), ...people.map(({ full }) => ({ card: "", full }))];
  }
  if (status === "verifiedDone" || status === "doneWarnings") {
    return [...stated(surface.cardLine ?? outcome?.label), ...warningLine(warningChip(surface, status, undefined))];
  }
  return plainLine(surface, status, message);
}

const WORKING: ReadonlySet<ProposedStatus> = new Set(["queued", "running", "cancelling"]);
function plainLine(surface: QueueSurfaceWire, status: ProposedStatus, message: string | undefined): readonly CardText[] {
  const word = stateText(surface, status);
  if (surface.cardLine === undefined && message !== undefined && WORKING.has(status)) return [said(message, word ?? "")];
  const card = surface.cardLine ?? word;
  return card === undefined ? [] : [{ card, full: message ?? card }];
}

function stateText({ cancelledBy = "operator" }: QueueSurfaceWire, status: ProposedStatus): string | undefined {
  if (status === "cancelled" && cancelledBy !== "operator") return CANCELLED_TEXT[cancelledBy];
  return status === "cancelled" || status === "interrupted" || status === "cancelling" ? STATE_TEXT[status] : undefined;
}

function needLine(surface: QueueSurfaceWire, status: ProposedStatus, need: MemberNeed, outcome: QueueBusinessOutcome | undefined): readonly CardText[] {
  if (need.needsSaveAnswer) {
    const count = `${plural(need.count, "person", "people")} to check`;
    return [{ card: "Save unclear", full: `Save unclear · ${count}` }, ...warningLine(warningChip(surface, status, undefined))];
  }
  if (need.count > 0) return stated(`${plural(need.count, "person", "people")} to check`);
  const person = need.person === undefined ? [] : statusLine(need.person, status, {});
  return [...person, ...stated(outcome?.label), ...warningLine(warningChip(surface, status, undefined))];
}

type Rollup = Readonly<{ total: number; terminal: number; failed: number; failedRecords?: number;
  interrupted?: number; cancelled?: number; partial?: boolean; skipped?: number; unavailable?: number }>;
export function rollupLine({ total, terminal, failed, failedRecords = 0, interrupted = 0, cancelled, partial, skipped = 0, unavailable = 0 }: Rollup): CardRollup {
  const rest = [[failed, "failed"], [interrupted, "interrupted"], [cancelled ?? 0, "cancelled"], [skipped, "skipped"], [unavailable, "unavailable"]] as const;
  const done = cancelled === 0 && !failed && !interrupted && !partial;
  return { done: done ? `${String(terminal - skipped - unavailable)} of ${String(total)} done` : `${String(terminal)} of ${String(total)} ended`,
    rest: rest.flatMap(([count, word]) => count > 0 ? [`${String(count)} ${word}`] : []).concat(failedRecords > 0 ? [plural(failedRecords, "failed record")] : []) };
}

export function rowPresentation(surface: QueueSurfaceWire, {
  batch, bandStatus, need, outcome = surface.outcome, facts = rowFacts(surface),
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
  };
}
