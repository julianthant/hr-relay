import { isTerminalQueueStatus, type QueueRecordMember } from "../../../models/dashboard/projection.js";
import { dsStatusOf, type ProposedStatus } from "../shared/status/status-model.js";
import type { MemberNeed } from "./queue-bands-model.js";
import { MEMBER_WELL_LINES } from "./layout-metrics.js";
import { memberAttempt, missingAttempts } from "./queue-items-model.js";
import { countedMember, memberLineStatus, queueMemberLines, queueMemberPresentation, queueMemberStatus, type QueueMemberLine, type RecordMember } from "./queue-members-model.js";
import { rowFacts } from "./queue-row-model.js";
import { queueRowTitle, type OperationSurfaceWire, type QueueSurfaceWire } from "./queue-model.js";

type MembersOf = ReadonlyMap<string, readonly QueueSurfaceWire[]>;

export type MembersFold = "folded" | "open" | "all";

export function canViewAllMembers(total: number, lines: readonly QueueMemberLine[]): boolean {
  return total > MEMBER_WELL_LINES || lines.filter(countedMember).length > MEMBER_WELL_LINES;
}

export function allMembersKey(key: string): string {
  return `${key}:all`;
}

export function recordOf(line: QueueMemberLine | undefined): RecordMember | undefined {
  return line?.kind === "record" && line.member.kind === "record" ? line.member : undefined;
}

export function hasDamagedFiling(line: QueueMemberLine | undefined): boolean {
  return recordOf(line)?.filing?.state === "damaged";
}

const STOPPED_STATUSES: readonly string[] = ["failed", "interrupted", "awaiting-approval", "blocked"];

export function memberTarget(member: QueueRecordMember, needsSaveAnswer = false): QueueRecordMember {
  if (needsSaveAnswer) return member;
  if (member.kind !== "record" || member.filing === undefined || STOPPED_STATUSES.includes(member.status)) return member;
  if (!STOPPED_STATUSES.includes(queueMemberStatus(member).status)) return member;
  return { ...member, target: member.filing.current };
}

export function memberRun(line: QueueMemberLine, runs: ReadonlyMap<string, QueueSurfaceWire>, selectedRunId?: string): QueueSurfaceWire | undefined {
  if (line.kind === "run") return memberAttempt(line.item, selectedRunId);
  const { member } = line;
  const owner = member.kind === "record" ? member.record.runId : member.ownerRunId;
  return member.target.runId === owner ? undefined : runs.get(member.target.runId);
}

export function memberFactLabel(lines: readonly QueueMemberLine[], runs: ReadonlyMap<string, QueueSurfaceWire>, selectedRunId?: string): string | undefined {
  return lines.map(line => rowFacts(memberRun(line, runs, selectedRunId))[0]?.label).find(label => label !== undefined);
}

function onlyPerson(surface: OperationSurfaceWire, lines: readonly QueueMemberLine[], incomplete: boolean): QueueMemberLine | undefined {
  if (surface.keepGroup || incomplete || lines.length !== 1) return undefined;
  const [line] = lines;
  return line.kind === "run" || line.member.kind === "record" ? line : undefined;
}

export function soloMember(surface: OperationSurfaceWire, members: readonly QueueSurfaceWire[], membersOf?: MembersOf): QueueMemberLine | undefined {
  const lines = queueMemberLines(surface, members, membersOf);
  if (lines.length !== 1 || (lines[0].kind === "run" && lines[0].item.attempts.length > 1 && !memberAttempt(lines[0].item).needsSaveAnswer)) return undefined;
  return onlyPerson(surface, lines, missingAttempts(surface, members, membersOf) !== undefined);
}

export function cardTitle(surface: QueueSurfaceWire, solo: QueueMemberLine | undefined, selectedRunId?: string): string {
  return solo === undefined ? queueRowTitle(surface) : queueMemberPresentation(solo, selectedRunId).title;
}

function unclearSave(line: QueueMemberLine): boolean {
  if (dsStatusOf(memberLineStatus(line)) !== "parked") return false;
  return line.kind === "run" || line.needsSaveAnswer === true || queueMemberStatus(line.member).label === line.member.statusLabel;
}

function waitsForOperator(line: QueueMemberLine): boolean {
  return ["waiting", "parked"].includes(dsStatusOf(memberLineStatus(line)));
}

function failedMember(line: QueueMemberLine): boolean {
  return ["failed", "interrupted"].includes(dsStatusOf(memberLineStatus(line)));
}

export function shownMembers(lines: readonly QueueMemberLine[], fold: MembersFold, running: boolean, isSelected: (line: QueueMemberLine) => boolean): readonly QueueMemberLine[] {
  if (fold === "all" || (fold === "open" && lines.length <= MEMBER_WELL_LINES + 1)) return lines;
  const always = (line: QueueMemberLine) => waitsForOperator(line) || isSelected(line);
  const pool = fold === "open" ? lines : lines.filter(line => always(line) || (running && failedMember(line)));
  return pool.filter((line, index) => index < MEMBER_WELL_LINES || always(line));
}

export function groupPhase(own: ProposedStatus, shown: ProposedStatus): Readonly<{ works: boolean; waits: boolean }> {
  const begun = own === "queued" || own === "running" || own === "cancelling";
  return { works: shown === "running" || shown === "cancelling" || (begun && (shown === "waiting" || shown === "parked")), waits: own === "queued" && shown === "queued" };
}

function hasPreviewOrQueuedFiling(record: RecordMember | undefined): boolean {
  return record?.previewState !== undefined || record?.filing?.state === "queued";
}

function memberDisplayStatus(line: QueueMemberLine, shown?: QueueSurfaceWire) {
  return dsStatusOf(shown?.status ?? memberLineStatus(line));
}

export function memberWord(line: QueueMemberLine, groupWaits: boolean, label: string, shown?: QueueSurfaceWire): string | undefined {
  const status = memberDisplayStatus(line, shown);
  if (shown === undefined ? unclearSave(line) : status === "parked") return "Unclear save";
  const record = recordOf(line);
  if (hasPreviewOrQueuedFiling(record)) return label;
  if (status === "waiting" || status === "parked") return record?.filing === undefined ? "Needs you" : label;
  if (shown?.warnings.state === "present") return label;
  return groupWaits && status === "queued" ? undefined : label;
}

const PEOPLE_ORDER = ["parked", "waiting", "running", "queued", "failed", "interrupted"] as const;
type PersonPhase = (typeof PEOPLE_ORDER)[number];

function endedWithoutRun(surface: OperationSurfaceWire, line: QueueMemberLine): boolean {
  return line.kind === "record" && recordOf(line)?.filing === undefined
    && isTerminalQueueStatus(surface.status) && isTerminalQueueStatus(line.member.target.status);
}

function personPhase(surface: OperationSurfaceWire, line: QueueMemberLine): PersonPhase | undefined {
  if (waitsForOperator(line)) return unclearSave(line) ? "parked" : "waiting";
  const status = dsStatusOf(memberLineStatus(line));
  if (status === "failed" || status === "interrupted") return status;
  if (status !== "queued" && status !== "running" && status !== "cancelling") return undefined;
  if (endedWithoutRun(surface, line)) return undefined;
  return status === "queued" ? "queued" : "running";
}

export function openPersonStatuses(surface: QueueSurfaceWire, members: readonly QueueSurfaceWire[]): readonly QueueSurfaceWire["status"][] {
  if (surface.surfaceKind !== "operation" || surface.recordMembers === undefined) return [];
  return queueMemberLines(surface, members).filter(line => line.kind === "record" && personPhase(surface, line) !== undefined).map(memberLineStatus);
}

function followsPeople(own: ProposedStatus, phase: PersonPhase, onlyPerson: boolean): boolean {
  if (phase === "parked" || phase === "waiting" || own === "verifiedDone" || own === "doneWarnings") return true;
  const works = phase === "running" || phase === "queued";
  if (own === "failed" || own === "interrupted" || own === "cancelled") return works;
  if (own === "queued" && phase === "running") return true;
  return onlyPerson && !works && (own === "queued" || own === "running");
}

function shownPerson(surface: OperationSurfaceWire, phase: PersonPhase, solo: QueueMemberLine | undefined): QueueSurfaceWire | undefined {
  if (solo === undefined || phase === "parked" || phase === "waiting") return undefined;
  if (solo.kind === "run") return solo.item.representative;
  const failed = phase === "failed" || phase === "interrupted";
  return isTerminalQueueStatus(surface.status) && (!failed || recordOf(solo)?.filing !== undefined) ? undefined : surface;
}

export function memberNeed(surface: QueueSurfaceWire, members: readonly QueueSurfaceWire[], membersOf?: MembersOf): MemberNeed | undefined {
  if (surface.surfaceKind !== "operation") return undefined;
  const lines = queueMemberLines(surface, members, membersOf).filter(countedMember);
  const phases = lines.map(line => personPhase(surface, line));
  const missing = missingAttempts(surface, members, membersOf);
  if (missing !== undefined && (missing.failed > 0 || surface.memberRollup.failed > 0)) phases.push("failed");
  const phase = PEOPLE_ORDER.find(state => phases.includes(state));
  const solo = onlyPerson(surface, lines, missing !== undefined);
  if (phase === undefined || !followsPeople(dsStatusOf(surface.status), phase, solo !== undefined && surface.pauseControl?.state !== "paused")) return undefined;
  const person = shownPerson(surface, phase, solo);
  const needsSaveAnswer = lines.some(line => (line.kind === "run" ? memberAttempt(line.item) : line).needsSaveAnswer);
  return { count: phases.filter(state => state === "parked" || state === "waiting").length, status: phase, needsSaveAnswer, ...(person === undefined ? {} : { person }) };
}
