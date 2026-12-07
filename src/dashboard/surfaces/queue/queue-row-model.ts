import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import { dsClip, dsRadius, dsText } from "../../ds/theme/tokens.js";
import { formatDuration } from "../../lib/date-format.js";
import { cn } from "../../lib/utils.js";
import { dsStatusOf, type ProposedStatus } from "../shared/status/status-model.js";
import { testInstanceHazardTitle, testInstanceSystems } from "../shared/status/test-instance-hazard.js";
import {
  isNeedsDuo, isStarting, NEEDS_DUO_LABEL, NEEDS_DUO_MEANING, queueMemberRollup, STARTING_LABEL,
  type LinkedRunWire, type QueueBatch, type QueueSurfaceWire,
} from "./queue-model.js";

type PipelineStep = QueueSurfaceWire["pipeline"][number];

/** The served pipeline, one segment per step.
 * The state vocabulary is the wire's own closed enum; each state gets a token */
const STEP_TONE: Record<PipelineStep["state"], string> = {
  done: "bg-ui-info",
  active: "bg-ui-info ring-1 ring-ui-info ring-offset-1 ring-offset-[var(--ds-surface-1)]",
  pending: "bg-[var(--ds-border)]",
  failed: "bg-[var(--ds-danger)]",
  blocked: "bg-[var(--ds-status-waiting-mark)]",
  skipped: "bg-[var(--ds-border-subtle)]",
  // the pipeline's own `cancelled` arm, in the same hue the run-detail timeline
  // draws a cancelled step: one span, one word, one colour.
  cancelled: "bg-[var(--ds-status-cancelled-mark)]",
};

function stepTitle(step: PipelineStep): string {
  const duration = step.durationSec === undefined ? "" : ` ${formatDuration(step.durationSec)}`;
  const executions = step.executions === undefined ? "" : ` ×${String(step.executions)}`;
  return `${step.label}${duration}${executions} (${step.state})`;
}

type RowChipTone = "neutral" | "info" | "warning" | "rehearsal";

const ROW_CHIP_TONE: Record<RowChipTone, string> = {
  neutral: "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)] text-[color:var(--ds-recess-fg-quiet)]",
  info: "border-[color:var(--ds-info-border)] bg-[var(--ds-info-bg)] text-[color:var(--ds-info-fg)]",
  warning: "border-[color:var(--ds-status-waiting-border)] bg-[var(--ds-status-waiting-bg)] text-[color:var(--ds-status-waiting-fg)]",
  /* A rehearsal is not a status: the neutral chip box with the rehearsal's own quiet ink. */
  rehearsal: "border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)] text-[color:var(--ds-rehearsal-fg)]",
};

const rowChip = (tone: RowChipTone, extra?: string): string =>
  cn(
    // Chips truncate inside their borders; wrapping would spill values outside their track.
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

/** Render only the served live message; absence must not receive manufactured progress text. */
const SUBLINE_TONE: Record<ProposedStatus, string> = {
  waiting: "text-ui-info",
  failed: "text-ui-danger",
  parked: "text-[color:var(--ds-status-parked-fg)]",
  running: "text-[color:var(--ds-status-running-fg)]",
  cancelling: "text-[color:var(--ds-status-running-fg)]",
  queued: "text-[color:var(--ds-fg-muted)]",
  verifiedDone: "text-[color:var(--ds-fg-muted)]",
  doneWarnings: "text-[color:var(--ds-fg-muted)]",
  cancelled: "text-[color:var(--ds-fg-muted)]",
};

/** A parked write's outcome is unknown: the server withholds these until it is answered. */
const PARKED_WITHHELD: ReadonlySet<string> = new Set(["rerun", "delete", "cancel", "cancel-tree"]);
const PARKED_NOTE = "Open the run to check the write.";

/** A failed card's chip repeats the served plain sentence; the receipt's first warning carries task names and codes. */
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
const CAPPED_CHIP = cn(dsText.caps, "!uppercase tracking-[var(--ds-tracking-caps)]");
const TEST_CHIP = rowChip("info", CAPPED_CHIP);
const BATCH_TEST_CHIP = rowChip("info");
const REHEARSAL_CHIP = rowChip("rehearsal", CAPPED_CHIP);
const WARNING_CHIP = rowChip("warning");
const BATCH_COUNT_CHIP = rowChip("neutral");

function headerChips(surface: QueueSurfaceWire, status: ProposedStatus, batch: QueueBatch | undefined) {
  const testSystems = batch === undefined ? testInstanceSystems(surface.resolvedInstances)
    : [...new Set(batch.members.flatMap(member => testInstanceSystems(member.resolvedInstances)))];
  const batchWarnings = batch?.members.flatMap(member => member.warnings.state === "present" ? [member.warnings] : []) ?? [];
  const warning = batch === undefined
    ? surface.warnings.state === "present" || status === "doneWarnings"
      ? { className: WARNING_CHIP, title: queueWarningTitle(surface) ?? "Finished with warnings",
        count: surface.warnings.state === "present" ? surface.warnings.count : 1 }
      : undefined
    : batchWarnings.length === 0 ? undefined
      : { className: WARNING_CHIP, title: batchWarnings.map(value => value.first).join("; "),
        count: batchWarnings.reduce((total, value) => total + value.count, 0) };
  return {
    workflow: WORKFLOW_CHIP,
    test: testSystems.length === 0 ? undefined : {
      className: batch === undefined ? TEST_CHIP : BATCH_TEST_CHIP,
      title: testInstanceHazardTitle(testSystems),
    },
    rehearsal: (batch === undefined ? surface.dryRun : batch.members.some(member => member.dryRun)) ? {
      className: REHEARSAL_CHIP,
      title: batch === undefined ? "Dry run — this rehearsal reads the systems and writes nothing."
        : "Includes dry-run people — rehearsals read the systems and write nothing.",
    } : undefined,
    warning,
  };
}

export type RowView = ReturnType<typeof rowPresentation>;

export function rowPresentation(surface: QueueSurfaceWire, {
  actions = surface.actions,
  batch,
  membersVisible = false,
}: {
  actions?: readonly Pick<ActionDescriptorWire, "key">[];
  batch?: QueueBatch;
  membersVisible?: boolean;
} = {}) {
  const status = dsStatusOf(batch?.status ?? surface.status);
  const starting = batch === undefined && isStarting(surface);
  const needsDuo = isNeedsDuo(surface);
  const progress = status === "running" && batch === undefined && surface.surfaceKind !== "operation";
  const moving = surface.pauseControl?.state !== "paused" && !needsDuo;
  let batchCount;
  if (batch !== undefined) {
    const { terminal, failed } = queueMemberRollup(batch, []);
    batchCount = { className: BATCH_COUNT_CHIP, text: `${terminal - failed}/${batch.members.length}` };
  }
  return {
    badge: {
      status,
      pauseControl: surface.pauseControl,
      interrupt: surface.interrupt,
      cancelledBy: surface.cancelledBy,
      hideIcon: status !== "running" && status !== "waiting" && status !== "failed",
      label: needsDuo ? NEEDS_DUO_LABEL : starting ? STARTING_LABEL : undefined,
      meaning: needsDuo ? NEEDS_DUO_MEANING : undefined,
    },
    chips: headerChips(surface, status, batch),
    batchCount,
    steps: progress ? surface.pipeline.map(step => ({
      id: step.id,
      title: stepTitle(step),
      tone: STEP_TONE[step.state],
      moving: moving && step.state === "active",
    })) : [],
    stepsDone: progress ? surface.pipeline.filter(step => step.state === "done").length : 0,
    subline: {
      text: batch !== undefined || membersVisible || surface.liveMessage.state !== "present" ? undefined : surface.liveMessage.value,
      tone: SUBLINE_TONE[starting ? "running" : status],
    },
    parkedNote: status === "parked" && batch === undefined && !actions.some(action => PARKED_WITHHELD.has(action.key))
      ? PARKED_NOTE : undefined,
    linkedRuns: batch === undefined ? surface.linkedRuns.map(linkedRunPresentation) : [],
  };
}
