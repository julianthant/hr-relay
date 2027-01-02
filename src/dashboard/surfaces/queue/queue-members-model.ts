import { Pause } from "lucide-react";
import { DAMAGED_ENDING, isTerminalQueueStatus, type QueueMemberSelection, type QueueRecordMember } from "../../../models/dashboard/projection.js";
import { actionsAt, type ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { dsStatusOf, PROPOSED_STATUS, statusAccessibleName, statusText, type ProposedStatus } from "../shared/status/status-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { expandsMembers, hasMissingFailure, memberAttempt, memberAttempts, missingAttempts } from "./queue-items-model.js";
import { queueWarningTitle } from "./queue-row-model.js";
import { queuePauseLabel, queueRowTitle, type OperationSurfaceWire, type QueueItemGroup, type QueueSurfaceWire } from "./queue-model.js";

export type QueueActionsOf = (surface: QueueSurfaceWire) => readonly ActionDescriptorWire[];
export const NO_ACTIONS: QueueActionsOf = () => [];
export const NO_MEMBERS: readonly QueueSurfaceWire[] = [];

export type QueueMemberLine = Readonly<{ kind: "run"; key: string; item: QueueItemGroup; contextOnly?: boolean }>
  | Readonly<{ kind: "record"; key: string; member: QueueRecordMember; needsSaveAnswer?: boolean }>;

type MemberOwner = OperationSurfaceWire | QueueBatch;
type MembersOf = ReadonlyMap<string, readonly QueueSurfaceWire[]>;

const MEMBER_TIER: Record<ProposedStatus, number> = {
  failed: 0, interrupted: 0, waiting: 1, doneWarnings: 2, parked: 2,
  running: 3, cancelling: 3, queued: 4, cancelled: 5, verifiedDone: 6,
};

export function orderMembers(members: readonly QueueSurfaceWire[]): QueueSurfaceWire[] {
  return members.toSorted((a, b) => MEMBER_TIER[dsStatusOf(a.status)] - MEMBER_TIER[dsStatusOf(b.status)]);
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

export type RecordMember = Extract<QueueRecordMember, { kind: "record" }>;
type MemberFiling = NonNullable<RecordMember["filing"]>;
type MemberStatus = Readonly<{ status: QueueSurfaceWire["status"]; label: string; warning?: ProposedStatus }>;

const FILING_TROUBLE: Partial<Record<MemberFiling["state"], MemberStatus>> = {
  failed: { label: "Failed", status: "failed" },
  damaged: { label: DAMAGED_ENDING, status: "blocked" },
  review: { label: "Needs review", status: "awaiting-approval", warning: "waiting" },
  verification: { label: "Needs review", status: "blocked", warning: "parked" },
  cancelled: { label: "Stopped", status: "blocked", warning: "cancelling" },
};
const WAITING = { label: "Waiting", status: "queued" } as const;
const RUNNING = { label: "Running", status: "running" } as const;
const FILING_PROGRESS: Partial<Record<MemberFiling["state"], MemberStatus>> = {
  queued: WAITING, filing: RUNNING, "retry-queued": WAITING, retrying: RUNNING,
};
const SETTLED_SAVE: Partial<Record<QueueRecordMember["statusLabel"], string>> = {
  Saved: "Saved", Previewed: "Previewed", Done: "Done", "Done outside Relay": "Done",
};

const ENDED_WORDS: Partial<Record<QueueSurfaceWire["status"], string>> = { cancelled: "stopped", failed: "failed", interrupted: "interrupted" };
const OWN_STATUS_WINS: readonly QueueSurfaceWire["status"][] = ["cancelled", "failed", "interrupted", "blocked", "awaiting-approval"];

function settledSave({ statusLabel, filing }: RecordMember): string | undefined {
  if (filing?.saveLabel === "Saved") return "Saved";
  if (filing?.saveLabel === "Save previewed") return "Previewed";
  return SETTLED_SAVE[statusLabel] ?? (filing?.saveLabel === "Already present" ? "Saved" : undefined);
}

function filedStatus({ status, statusLabel, filing }: RecordMember, save: string | undefined): MemberStatus {
  if (status === "done") return { status, label: filing?.saveLabel === undefined ? statusLabel : save ?? statusLabel };
  if (status === "running") return { status, label: statusLabel };
  if (save !== undefined) return { status, label: `${save}, then ${ENDED_WORDS[status] ?? statusLabel.toLowerCase()}` };
  const ended = filing?.state === "previewed" ? undefined : ENDED_WORDS[status];
  return { status, label: ended === undefined ? statusLabel : `Filed, then ${ended}` };
}

export function queueMemberStatus(member: QueueRecordMember, needsSaveAnswer = false): MemberStatus {
  if (needsSaveAnswer) return { status: "blocked", label: "Unclear save" };
  const own = { status: member.status, label: member.statusLabel };
  if (member.kind !== "record" || member.filing === undefined) return own;
  const { state } = member.filing;
  const save = settledSave(member);
  const stoppedBeforeSave = save === undefined && member.status === "cancelled";
  const progress = FILING_PROGRESS[state];
  if (progress !== undefined) {
    if (save === undefined && OWN_STATUS_WINS.includes(member.status)) return own;
    return save === "Previewed" || member.statusLabel === "Previewing" ? { status: "running", label: "Previewing" } : progress;
  }
  const trouble = FILING_TROUBLE[state];
  if (trouble === undefined) return filedStatus(member, save);
  if (stoppedBeforeSave && state === "cancelled") return own;
  return trouble;
}

export function memberLineStatus(line: QueueMemberLine): QueueSurfaceWire["status"] {
  if (line.kind === "run") return memberAttempt(line.item).needsSaveAnswer ? "blocked" : line.item.representative.status;
  return queueMemberStatus(line.member, line.needsSaveAnswer).status;
}

export const countedMember = (line: QueueMemberLine): boolean => line.kind === "record" || !line.contextOnly;

const byTier = (a: QueueMemberLine, b: QueueMemberLine) =>
  MEMBER_TIER[dsStatusOf(memberLineStatus(a))] - MEMBER_TIER[dsStatusOf(memberLineStatus(b))];

export function queueMemberLines(surface: MemberOwner, members: readonly QueueSurfaceWire[], membersOf?: MembersOf): readonly QueueMemberLine[] {
  if ("kind" in surface) return surface.items.map(item => ({ kind: "run" as const, key: item.key, item })).sort(byTier);
  const runs = memberAttempts(surface, members).items.flatMap((item): QueueMemberLine[] => {
    const line = { kind: "run" as const, key: JSON.stringify([surface.runId, item.key]), item };
    const run = item.representative;
    if (!expandsMembers(run)) return [line];
    const children = membersOf?.get(run.runId) ?? [];
    const nested = queueMemberLines(run, children, membersOf);
    const statuses = nested.map(memberLineStatus);
    const problem = OWN_STATUS_WINS.includes(run.status) || run.status === "partial";
    if (memberAttempt(item).needsSaveAnswer) return [line, ...nested];
    if (problem && !statuses.includes(run.status)) return [{ ...line, contextOnly: run.status === "failed" && hasMissingFailure(run, children) }, ...nested];
    const actions = actionsAt(run.actions, "footer").length > 0 && (problem || statuses.every(status => status === "done"));
    if (item.attempts.length > 1 || run.warnings.state === "present" || actions) return [{ ...line, contextOnly: true }, ...nested];
    return [...nested];
  });
  const records = recordLines(surface, members);
  return [...new Map([...runs, ...records].map(line => [line.key, line])).values()].sort(byTier);
}

function recordLines(surface: OperationSurfaceWire, members: readonly QueueSurfaceWire[]): QueueMemberLine[] {
  const pending = surface.recordMembers && new Set(members.filter(run => run.status === "cancelled" && run.needsSaveAnswer).map(run => run.runId));
  return (surface.recordMembers?.members ?? []).map(member => ({
    kind: "record", key: queueMemberKey(queueMemberSelection(member)), member,
    needsSaveAnswer: member.kind === "record" && member.status === "cancelled" && member.statusLabel === "Save unclear"
      && member.target.section === "logs" && member.target.status === "cancelled" && pending?.has(member.target.runId),
  }));
}

const accessibleName = (name: string, workflow: string, status: string) => `${name}, ${workflow}, ${status.toLowerCase()}`;

function memberStatusPresentation(status: ProposedStatus, paused: boolean) {
  const spec = PROPOSED_STATUS[paused ? "queued" : status];
  return {
    icon: paused ? Pause : spec.icon,
    iconClass: cn(dsIcon.sm, "shrink-0", spec.iconClass, status === "running" && !paused && "animate-spin motion-reduce:animate-none"),
    tone: status === "failed" ? "text-ui-danger" : status === "waiting" || status === "parked" ? spec.soloTone : "text-ui-muted",
  };
}

function recordStatusPresentation({ status, warning }: MemberStatus) {
  if (warning === undefined) return memberStatusPresentation(dsStatusOf(status), false);
  return { icon: PROPOSED_STATUS[warning].icon, iconClass: cn(dsIcon.sm, "shrink-0 text-ui-warning"), tone: "text-ui-warning" };
}

function recordPresentation(line: Extract<QueueMemberLine, { kind: "record" }>, workflowLabel: string, run: QueueSurfaceWire | undefined) {
  const { title, status, statusLabel } = line.member;
  const shown = queueMemberStatus(line.member, line.needsSaveAnswer);
  const pause = run !== undefined && shown.status === status && shown.label === statusLabel ? queuePauseLabel(run) : undefined;
  const paused = pause === "Paused", label = pause ?? shown.label;
  return { key: line.key, title, needsSaveAnswer: line.needsSaveAnswer, preview: line.member.kind === "record" && line.member.previewState !== undefined,
    status: shown.status, ...(paused ? memberStatusPresentation("queued", true) : recordStatusPresentation(shown)),
    statusLabel: label, statusAccessibleLabel: label, paused, detail: undefined, warning: line.needsSaveAnswer && run ? queueWarningTitle(run) : undefined,
    accessibleName: accessibleName(title, workflowLabel, label), native: undefined };
}

function runPresentation(line: Extract<QueueMemberLine, { kind: "run" }>, selectedRunId: string | undefined, workflowLabel: string) {
  const surface = memberAttempt(line.item, selectedRunId);
  const pause = queuePauseLabel(surface), status = surface.needsSaveAnswer ? "parked" : dsStatusOf(surface.status), title = queueRowTitle(surface);
  const label = surface.needsSaveAnswer ? "Unclear save" : pause ?? surface.outcome?.label;
  return { key: String(surface.runId), title, needsSaveAnswer: surface.needsSaveAnswer, preview: false, status: surface.status, paused: pause === "Paused",
    ...memberStatusPresentation(status, pause === "Paused"),
    statusLabel: label ?? statusText(status), statusAccessibleLabel: label ?? statusAccessibleName(status),
    warning: queueWarningTitle(surface), detail: surface.subtitle.state === "present" ? surface.subtitle.value : undefined,
    accessibleName: accessibleName(title, workflowLabel, label ?? statusAccessibleName(status)),
    native: { surface, item: line.item } };
}

export function queueMemberPresentation(line: QueueMemberLine, selectedRunId?: string, workflowLabel = "", run?: QueueSurfaceWire) {
  return line.kind === "record" ? recordPresentation(line, workflowLabel, run) : runPresentation(line, selectedRunId, workflowLabel);
}
export function queueMemberRollup(surface: MemberOwner, members: readonly QueueSurfaceWire[], membersOf?: MembersOf):
  OperationSurfaceWire["memberRollup"] & { failedRecords?: number; cancelled?: number; interrupted?: number;
    partial?: boolean; skipped?: number; unavailable?: number; missing?: ReturnType<typeof missingAttempts> } {
  const missing = "kind" in surface ? undefined : missingAttempts(surface, members, membersOf);
  const lines = queueMemberLines(surface, members, membersOf).filter(countedMember);
  const statuses = lines.map(line => {
    if (line.kind === "run") return isTerminalQueueStatus(line.item.representative.status) ? memberAttempt(line.item).status : line.item.representative.status;
    return line.needsSaveAnswer ? line.member.target.status : queueMemberStatus(line.member).status;
  });
  const terminal = statuses.filter(isTerminalQueueStatus).length, failed = statuses.filter(status => status === "failed").length;
  if (missing !== undefined) {
    const failedRecords = lines.filter((line, index) => line.kind === "record" && statuses[index] === "failed").length;
    return { total: lines.length + missing.count, terminal: terminal + missing.terminal,
      failed: missing.failed + failed - failedRecords, missing, failedRecords };
  }
  const count = (state: "skipped" | "unavailable") => lines.filter(line =>
    line.kind === "record" && line.member.kind === "record" && line.member.previewState === state).length;
  return { missing, total: statuses.length, terminal,
    partial: statuses.includes("partial"), skipped: count("skipped"), unavailable: count("unavailable"),
    failed, interrupted: statuses.filter(status => status === "interrupted").length,
    cancelled: statuses.filter(status => status === "cancelled").length };
}
