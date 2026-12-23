import { dsStatusOf, type ProposedStatus } from "../shared/status/status-model.js";
import type { MemberNeed } from "./queue-bands-model.js";
import { MEMBER_WELL_LINES } from "./layout-metrics.js";
import { memberLineStatus, queueMemberLines, queueMemberRollup, queueMemberStatus, type QueueMemberLine, type RecordMember } from "./queue-members-model.js";
import type { OperationSurfaceWire, QueueSurfaceWire } from "./queue-model.js";

type MembersOf = ReadonlyMap<string, readonly QueueSurfaceWire[]>;

export type MembersFold = "folded" | "open" | "all";

export function allMembersKey(key: string): string {
  return `${key}:all`;
}

export function recordOf(line: QueueMemberLine | undefined): RecordMember | undefined {
  return line?.kind === "record" && line.member.kind === "record" ? line.member : undefined;
}

export function soloMember(surface: OperationSurfaceWire, members: readonly QueueSurfaceWire[], membersOf?: MembersOf): QueueMemberLine | undefined {
  const [line, ...others] = queueMemberLines(surface, members, membersOf);
  if (line === undefined || others.length > 0 || queueMemberRollup(surface, members, membersOf).total !== 1) return undefined;
  return line.kind === "run" || line.member.kind === "record" ? line : undefined;
}

function unclearSave(line: QueueMemberLine): boolean {
  if (dsStatusOf(memberLineStatus(line)) !== "parked") return false;
  return line.kind === "run" || queueMemberStatus(line.member).label === line.member.statusLabel;
}

function waitsForOperator(line: QueueMemberLine): boolean {
  return ["waiting", "parked"].includes(dsStatusOf(memberLineStatus(line)));
}

function failedMember(line: QueueMemberLine): boolean {
  return ["failed", "interrupted"].includes(dsStatusOf(memberLineStatus(line)));
}

export function shownMembers(lines: readonly QueueMemberLine[], fold: MembersFold, running: boolean, isSelected: (line: QueueMemberLine) => boolean): readonly QueueMemberLine[] {
  if (fold === "all" || (fold === "open" && lines.length <= MEMBER_WELL_LINES + 1)) return lines;
  const always = (line: QueueMemberLine) => unclearSave(line) || isSelected(line);
  const pool = fold === "open" ? lines : lines.filter(line => always(line) || waitsForOperator(line) || (running && failedMember(line)));
  return pool.filter((line, index) => index < MEMBER_WELL_LINES || always(line));
}

export function groupPhase(own: ProposedStatus, shown: ProposedStatus): Readonly<{ works: boolean; waits: boolean }> {
  const begun = own === "queued" || own === "running" || own === "cancelling";
  return { works: shown === "running" || shown === "cancelling" || (begun && (shown === "waiting" || shown === "parked")), waits: own === "queued" && shown === "queued" };
}

export function memberWord(line: QueueMemberLine, groupWaits: boolean, label: string): string | undefined {
  if (unclearSave(line)) return "Unclear save";
  if (waitsForOperator(line)) return recordOf(line)?.filing === undefined ? "Needs you" : label;
  const status = dsStatusOf(memberLineStatus(line));
  const outcome = line.kind === "run" ? line.item.representative.outcome : undefined;
  if (status === "verifiedDone" && (label === "Done outside Relay" || (outcome !== undefined && outcome.tone !== "success"))) return label;
  return status === (groupWaits ? "queued" : "verifiedDone") ? undefined : label;
}

function openFiling(surface: OperationSurfaceWire, lines: readonly QueueMemberLine[]): MemberNeed | undefined {
  if (!["verifiedDone", "doneWarnings"].includes(dsStatusOf(surface.status))) return undefined;
  const filings = new Set(lines.filter(line => recordOf(line)?.filing !== undefined).map(line => dsStatusOf(memberLineStatus(line))));
  const status = (["running", "queued", "failed"] as const).find(state => filings.has(state));
  return status === undefined ? undefined : { count: 0, status };
}

const FOLLOWS_ONLY_PERSON: ReadonlySet<string> = new Set(["queued", "running", "verifiedDone", "doneWarnings"]);

function personNeed(surface: OperationSurfaceWire, lines: readonly QueueMemberLine[], solo: QueueMemberLine | undefined): MemberNeed | undefined {
  const own = dsStatusOf(surface.status);
  const person = solo?.kind === "run" ? solo.item.representative : surface;
  if (solo !== undefined && FOLLOWS_ONLY_PERSON.has(own) && surface.pauseControl?.state !== "paused") {
    const status = dsStatusOf(memberLineStatus(solo));
    if (status === "failed" || status === "interrupted") return { count: 0, status, person };
  }
  if (own !== "queued" || !lines.some(line => dsStatusOf(memberLineStatus(line)) === "running")) return undefined;
  return { count: 0, status: "running", ...(solo === undefined ? {} : { person }) };
}

export function memberNeed(surface: QueueSurfaceWire, members: readonly QueueSurfaceWire[], membersOf?: MembersOf): MemberNeed | undefined {
  if (surface.surfaceKind !== "operation") return undefined;
  const lines = queueMemberLines(surface, members, membersOf);
  const waiting = lines.filter(waitsForOperator);
  if (waiting.length === 0) return openFiling(surface, lines) ?? personNeed(surface, lines, soloMember(surface, members, membersOf));
  return { count: waiting.length, status: waiting.some(unclearSave) ? "parked" : "waiting" };
}
