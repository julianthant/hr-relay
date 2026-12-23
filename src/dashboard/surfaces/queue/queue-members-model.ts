import { Pause } from "lucide-react";
import type { QueueMemberSelection, QueueRecordMember } from "../../../models/dashboard/projection.js";
import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { dsStatusOf, PROPOSED_STATUS, statusAccessibleName, statusText, type ProposedStatus } from "../shared/status/status-model.js";
import type { MemberNeed } from "./queue-bands-model.js";
import { MEMBER_WELL_LINES } from "./layout-metrics.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { groupQueueAttempts } from "./queue-items-model.js";
import { queueWarningTitle } from "./queue-row-model.js";
import { queuePauseLabel, queueRowTitle, type OperationSurfaceWire, type QueueItemGroup, type QueueSurfaceWire } from "./queue-model.js";

export type QueueActionsOf = (surface: QueueSurfaceWire) => readonly ActionDescriptorWire[];

export const NO_ACTIONS: QueueActionsOf = () => [];
export const NO_MEMBERS: readonly QueueSurfaceWire[] = [];

export type QueueMemberLine = Readonly<{ kind: "run"; key: string; item: QueueItemGroup }>
  | Readonly<{ kind: "record"; key: string; member: QueueRecordMember }>;

type MemberOwner = OperationSurfaceWire | QueueBatch;
type MembersOf = ReadonlyMap<string, readonly QueueSurfaceWire[]>;

const MEMBER_TIER: Record<ProposedStatus, number> = {
  failed: 0,
  interrupted: 0,
  waiting: 1,
  doneWarnings: 2,
  parked: 2,
  running: 3,
  cancelling: 3,
  queued: 4,
  cancelled: 5,
  verifiedDone: 6,
};

export function canViewAllMembers(memberCount: number): boolean {
  return memberCount > MEMBER_WELL_LINES;
}

export function orderMembers(members: readonly QueueSurfaceWire[]): QueueSurfaceWire[] {
  return [...members]
    .map((surface, index) => ({ surface, index }))
    .sort((a, b) => {
      const tier = MEMBER_TIER[dsStatusOf(a.surface.status)] - MEMBER_TIER[dsStatusOf(b.surface.status)];
      return tier !== 0 ? tier : a.index - b.index;
    })
    .map(({ surface }) => surface);
}

export function queueMemberSelection(member: QueueRecordMember): QueueMemberSelection {
  if (member.kind === "record") return { kind: member.kind, record: member.record };
  if (member.kind === "reading") return { kind: member.kind, ownerRunId: member.ownerRunId };
  return { kind: member.kind, ownerRunId: member.ownerRunId, sourcePage: member.sourcePage };
}

export function queueMemberKey(selection: QueueMemberSelection): string {
  if (selection.kind === "record") return JSON.stringify([selection.kind, selection.record.runId, selection.record.recordId]);
  if (selection.kind === "reading") return JSON.stringify([selection.kind, selection.ownerRunId]);
  return JSON.stringify([selection.kind, selection.ownerRunId, selection.sourcePage]);
}

function lineStatus(line: QueueMemberLine): QueueSurfaceWire["status"] {
  return line.kind === "run" ? line.item.representative.status : line.member.status;
}

function filingState(line: QueueMemberLine) {
  return recordOf(line)?.filing?.state;
}

function lineTier(line: QueueMemberLine): number {
  const own = MEMBER_TIER[dsStatusOf(lineStatus(line))];
  const filing = filingState(line);
  if (filing === "failed") return MEMBER_TIER.failed;
  return filing === "review" || filing === "verification" ? Math.min(own, MEMBER_TIER.waiting) : own;
}

function byTier(a: QueueMemberLine, b: QueueMemberLine): number {
  return lineTier(a) - lineTier(b);
}

export function queueMemberLines(surface: MemberOwner, members: readonly QueueSurfaceWire[], membersOf?: MembersOf): readonly QueueMemberLine[] {
  if ("kind" in surface) return surface.items.map(item => ({ kind: "run" as const, key: item.key, item })).sort(byTier);
  const open = members.filter(member => !surface.recordMembers?.runIds.includes(member.runId));
  const runs: QueueMemberLine[] = groupQueueAttempts(open.filter(member => member.surfaceKind !== "operation")).map(item => ({ kind: "run", key: item.key, item }));
  const nested = open.flatMap(member => member.surfaceKind === "operation" ? queueMemberLines(member, membersOf?.get(member.runId) ?? [], membersOf) : []);
  const records: QueueMemberLine[] = (surface.recordMembers?.members ?? []).map(member => ({ kind: "record", key: queueMemberKey(queueMemberSelection(member)), member }));
  return [...new Map([...runs, ...nested, ...records].map(line => [line.key, line])).values()].sort(byTier);
}

function accessibleName(name: string, workflow: string, status: string): string {
  return `${name}, ${workflow}, ${status.toLowerCase()}`;
}

function memberStatusPresentation(status: ProposedStatus, paused: boolean) {
  const spec = PROPOSED_STATUS[paused ? "queued" : status];
  return {
    icon: paused ? Pause : spec.icon,
    iconClass: cn(dsIcon.sm, "shrink-0", spec.iconClass, status === "running" && !paused && "animate-spin motion-reduce:animate-none"),
    tone: status === "failed" ? "text-ui-danger" : status === "waiting" || status === "parked" ? spec.soloTone : "text-ui-muted",
  };
}

function recordPresentation(line: Extract<QueueMemberLine, { kind: "record" }>, workflowLabel: string) {
  return { key: line.key, title: line.member.title, status: line.member.status,
    ...memberStatusPresentation(dsStatusOf(line.member.status), false),
    statusLabel: line.member.statusLabel, statusAccessibleLabel: line.member.statusLabel, paused: false, buttonTitle: line.member.title, warning: undefined,
    accessibleName: accessibleName(line.member.title, workflowLabel, line.member.statusLabel), native: undefined };
}

function runPresentation(line: Extract<QueueMemberLine, { kind: "run" }>, selectedRunId: string | undefined, workflowLabel: string) {
  const item = line.item;
  const surface = item.attempts.find(attempt => attempt.runId === selectedRunId) ?? item.representative;
  const pause = queuePauseLabel(surface), status = dsStatusOf(surface.status), title = queueRowTitle(surface);
  return { key: String(surface.runId), title, status: surface.status, paused: pause === "Paused",
    ...memberStatusPresentation(status, pause === "Paused"),
    statusLabel: pause ?? surface.outcome?.label ?? statusText(status), statusAccessibleLabel: pause ?? surface.outcome?.label ?? statusAccessibleName(status),
    warning: queueWarningTitle(surface), buttonTitle: surface.subtitle.state === "present" ? surface.subtitle.value : surface.subtitle.reason,
    accessibleName: accessibleName(title, workflowLabel, pause ?? surface.outcome?.label ?? statusAccessibleName(status)),
    native: { surface, item } };
}

export function queueMemberPresentation(line: QueueMemberLine, selectedRunId?: string, workflowLabel = "") {
  return line.kind === "record" ? recordPresentation(line, workflowLabel) : runPresentation(line, selectedRunId, workflowLabel);
}

export function soloMember(surface: OperationSurfaceWire, members: readonly QueueSurfaceWire[], membersOf?: MembersOf): QueueMemberLine | undefined {
  const [line, ...others] = queueMemberLines(surface, members, membersOf);
  if (line === undefined || others.length > 0 || queueMemberRollup(surface, members, membersOf).total !== 1) return undefined;
  return line.kind === "run" || line.member.kind === "record" ? line : undefined;
}

export type RecordMember = Extract<QueueRecordMember, { kind: "record" }>;

export function recordOf(line: QueueMemberLine | undefined): RecordMember | undefined {
  return line?.kind === "record" && line.member.kind === "record" ? line.member : undefined;
}

function unclearSave(line: QueueMemberLine): boolean {
  return dsStatusOf(lineStatus(line)) === "parked" || filingState(line) === "verification";
}

function waitsForReview(line: QueueMemberLine): boolean {
  return dsStatusOf(lineStatus(line)) === "waiting" || filingState(line) === "review";
}

export type MembersFold = "folded" | "open" | "all";

export function allMembersKey(key: string): string {
  return `${key}:all`;
}

export function shownMembers(lines: readonly QueueMemberLine[], fold: MembersFold, running: boolean, isSelected: (line: QueueMemberLine) => boolean): readonly QueueMemberLine[] {
  if (fold === "all" || (fold === "open" && lines.length <= MEMBER_WELL_LINES + 1)) return lines;
  const failed = (line: QueueMemberLine) => filingState(line) === "failed" || ["failed", "interrupted"].includes(dsStatusOf(lineStatus(line)));
  const always = (line: QueueMemberLine) => unclearSave(line) || isSelected(line);
  const pool = fold === "open" ? lines : lines.filter(line => always(line) || waitsForReview(line) || (running && failed(line)));
  return pool.filter((line, index) => index < MEMBER_WELL_LINES || always(line));
}

export function memberWord(line: QueueMemberLine, groupWaits: boolean, label: string): string | undefined {
  if (unclearSave(line)) return "Unclear save";
  if (waitsForReview(line)) return "Needs you";
  const status = dsStatusOf(lineStatus(line));
  const outcome = line.kind === "run" ? line.item.representative.outcome : undefined;
  if (status === "verifiedDone" && outcome !== undefined && outcome.tone !== "success") return label;
  return status === (groupWaits ? "queued" : "verifiedDone") ? undefined : label;
}

export function memberNeed(surface: QueueSurfaceWire, members: readonly QueueSurfaceWire[], membersOf?: MembersOf): MemberNeed | undefined {
  if (surface.surfaceKind !== "operation") return undefined;
  const lines = queueMemberLines(surface, members, membersOf);
  const unclear = lines.filter(unclearSave).length;
  const count = unclear + lines.filter(line => !unclearSave(line) && waitsForReview(line)).length;
  return count === 0 ? undefined : { count, status: unclear > 0 ? "parked" : "waiting" };
}

export function queueMemberRollup(surface: MemberOwner, members: readonly QueueSurfaceWire[], membersOf?: MembersOf): OperationSurfaceWire["memberRollup"] & { cancelled?: number } {
  const statuses = queueMemberLines(surface, members, membersOf).map(lineStatus);
  if (!("kind" in surface) && surface.recordMembers === undefined && statuses.length !== surface.memberRollup.total) return surface.memberRollup;
  return { total: statuses.length, terminal: statuses.filter(status => ["done", "failed", "cancelled", "partial"].includes(status)).length,
    failed: statuses.filter(status => status === "failed").length,
    cancelled: statuses.filter(status => status === "cancelled").length };
}
