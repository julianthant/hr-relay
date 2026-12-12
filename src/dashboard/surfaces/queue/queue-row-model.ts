import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { dsClip, dsRadius, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/utils.js";
import { dsStatusOf, type ProposedStatus, type QueueStatus } from "../shared/status/status-model.js";
import { testInstanceHazardTitle, testInstanceSystems } from "../shared/status/test-instance-hazard.js";
import { isNeedsDuo, isStarting, NEEDS_DUO_LABEL, NEEDS_DUO_MEANING, STARTING_LABEL, type LinkedRunWire, type QueueSurfaceWire } from "./queue-model.js";
import { queueMemberRollup } from "./queue-members-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { stepsPresentation } from "./queue-row-steps.js";

const TITLE_TAIL_LENGTH = 16;

export function splitRowTitle(title: string): { head: string; tail: string } {
  if (title.length <= TITLE_TAIL_LENGTH * 2) return { head: title, tail: "" };
  return { head: title.slice(0, -TITLE_TAIL_LENGTH), tail: title.slice(-TITLE_TAIL_LENGTH) };
}

type RowChipTone = "neutral" | "info" | "warning";
const ROW_CHIP_TONE: Record<RowChipTone, string> = {
  neutral: "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)] text-[color:var(--ds-recess-fg-quiet)]",
  info: "border-[color:var(--ds-info-border)] bg-[var(--ds-info-bg)] text-[color:var(--ds-info-fg)]",
  warning: "border-[color:var(--ds-status-waiting-border)] bg-[var(--ds-status-waiting-bg)] text-[color:var(--ds-status-waiting-fg)]",
};

const rowChip = (tone: RowChipTone, extra?: string): string =>
  cn(
    "inline-flex shrink-0 items-center border text-ellipsis",
    dsClip.token,
    "h-[var(--ds-h-xs)] gap-[var(--ds-space-tight)] px-[var(--ds-space-snug)]",
    dsRadius.sm,
    dsText.micro,
    dsText.flush,
    ROW_CHIP_TONE[tone],
    extra,
  );

const PANEL_EXPLANATION: Record<QueueSurfaceWire["panelKind"], string> = {
  run: "Opening it shows the logs, recorded values, screenshots and operator decisions.",
  review: "Opening it shows the run's logs and review status.",
  group: "Opening it lists the people it holds, attention first, and you can open any one of them from there.",
  member: "Opening it walks the set — previous, next, and a checked mark so you keep your place in it.",
};

const SUBLINE_TONE: Record<ProposedStatus, string> = {
  waiting: "text-ui-info",
  failed: "text-ui-danger",
  interrupted: "text-[color:var(--ds-status-parked-fg)]",
  parked: "text-[color:var(--ds-status-parked-fg)]",
  running: "text-[color:var(--ds-status-running-fg)]",
  cancelling: "text-[color:var(--ds-status-running-fg)]",
  queued: "text-[color:var(--ds-fg-muted)]",
  verifiedDone: "text-[color:var(--ds-fg-muted)]",
  doneWarnings: "text-[color:var(--ds-fg-muted)]",
  cancelled: "text-[color:var(--ds-fg-muted)]",
};

const PARKED_WITHHELD: ReadonlySet<string> = new Set(["rerun", "delete", "cancel", "cancel-tree"]);
const PARKED_NOTE = "Open the run to check the write.";
function queueWarningTitle(surface: QueueSurfaceWire): string | undefined {
  if (surface.warnings.state !== "present") return undefined;
  return dsStatusOf(surface.status) === "failed" && surface.liveMessage.state === "present" ? surface.liveMessage.value : surface.warnings.first;
}

export function linkedRunPresentation(link: LinkedRunWire) {
  return {
    link,
    status: dsStatusOf(link.status),
    title: `${link.label} — this run delegated to it and is waiting on it. ${PANEL_EXPLANATION[link.panelKind]}`,
  };
}

const WORKFLOW_CHIP = rowChip("neutral", cn(dsText.caps, "tracking-[var(--ds-tracking-caps)]"));
const TEST_CHIP = rowChip("info", cn(dsText.caps, "!uppercase tracking-[var(--ds-tracking-caps)]"));
const BATCH_TEST_CHIP = rowChip("info");
const WARNING_CHIP = rowChip("warning");
const BATCH_COUNT_CHIP = rowChip("neutral");

function warningChip(surface: QueueSurfaceWire, status: ProposedStatus, batch: QueueBatch | undefined) {
  if (batch === undefined) {
    if (surface.warnings.state !== "present" && status !== "doneWarnings") return undefined;
    return { className: WARNING_CHIP, title: queueWarningTitle(surface) ?? "Finished with warnings",
      count: surface.warnings.state === "present" ? surface.warnings.count : 1 };
  }
  const batchWarnings = batch.members.flatMap(member => member.warnings.state === "present" ? [member.warnings] : []);
  if (batchWarnings.length === 0) return undefined;
  return { className: WARNING_CHIP, title: batchWarnings.map(value => value.first).join("; "),
    count: batchWarnings.reduce((total, value) => total + value.count, 0) };
}

function testChip(surface: QueueSurfaceWire, batch: QueueBatch | undefined) {
  const testSystems = batch === undefined ? testInstanceSystems(surface.resolvedInstances)
    : [...new Set(batch.members.flatMap(member => testInstanceSystems(member.resolvedInstances)))];
  if (testSystems.length === 0) return undefined;
  return { className: batch === undefined ? TEST_CHIP : BATCH_TEST_CHIP, title: testInstanceHazardTitle(testSystems) };
}

function rehearsalChip(surface: QueueSurfaceWire, batch: QueueBatch | undefined) {
  if (batch === undefined) {
    return surface.dryRun ? { title: "Dry run — this rehearsal reads the systems and writes nothing." } : undefined;
  }
  return batch.members.some(member => member.dryRun)
    ? { title: "Includes dry-run people — rehearsals read the systems and write nothing." } : undefined;
}

function headerChips(surface: QueueSurfaceWire, status: ProposedStatus, batch: QueueBatch | undefined) {
  return {
    workflow: WORKFLOW_CHIP,
    test: testChip(surface, batch),
    rehearsal: rehearsalChip(surface, batch),
    warning: warningChip(surface, status, batch),
  };
}

function resumeWithheld({ pauseControl }: QueueSurfaceWire): boolean {
  return (pauseControl?.state === "paused" || pauseControl?.state === "pause-pending") && pauseControl.command === undefined;
}

export type RowView = ReturnType<typeof rowPresentation>;

function batchCountPresentation(batch: QueueBatch) {
  const { total, terminal, failed, cancelled = 0 } = queueMemberRollup(batch, []);
  const done = terminal - failed - cancelled;
  return { className: BATCH_COUNT_CHIP, text: cancelled > 0 ? `${done} of ${total} done` : `${done}/${total}` };
}

function badgePresentation(surface: QueueSurfaceWire, status: ProposedStatus, starting: boolean) {
  const needsDuo = isNeedsDuo(surface);
  return {
    status,
    pauseControl: surface.pauseControl,
    interrupt: surface.interrupt,
    cancelledBy: surface.cancelledBy,
    hideIcon: status !== "running" && status !== "waiting" && status !== "failed" && status !== "interrupted",
    label: needsDuo ? NEEDS_DUO_LABEL : starting ? STARTING_LABEL : undefined,
    meaning: needsDuo ? NEEDS_DUO_MEANING : undefined,
  };
}

function parkedNoteOf(status: ProposedStatus, batch: QueueBatch | undefined, actions: readonly Pick<ActionDescriptorWire, "key">[]): string | undefined {
  return status === "parked" && batch === undefined && !actions.some(action => PARKED_WITHHELD.has(action.key)) ? PARKED_NOTE : undefined;
}

function sublineText(surface: QueueSurfaceWire, batch: QueueBatch | undefined, membersVisible: boolean): string | undefined {
  if (batch !== undefined || membersVisible && !resumeWithheld(surface)) return undefined;
  return surface.liveMessage.state === "present" ? surface.liveMessage.value : undefined;
}

export function rowPresentation(surface: QueueSurfaceWire, {
  actions = surface.actions,
  batch,
  bandStatus,
  membersVisible = false,
}: {
  actions?: readonly Pick<ActionDescriptorWire, "key">[];
  batch?: QueueBatch;
  bandStatus?: QueueStatus;
  membersVisible?: boolean;
} = {}) {
  const status = dsStatusOf(batch?.status ?? bandStatus ?? surface.status);
  const starting = batch === undefined && isStarting(surface);
  return {
    badge: badgePresentation(surface, status, starting),
    chips: headerChips(surface, status, batch),
    batchCount: batch === undefined ? undefined : batchCountPresentation(batch),
    ...stepsPresentation(surface, status, batch),
    subline: {
      text: sublineText(surface, batch, membersVisible),
      tone: SUBLINE_TONE[starting ? "running" : status],
    },
    parkedNote: parkedNoteOf(status, batch, actions),
    linkedRuns: batch === undefined ? surface.linkedRuns.map(linkedRunPresentation) : [],
  };
}
