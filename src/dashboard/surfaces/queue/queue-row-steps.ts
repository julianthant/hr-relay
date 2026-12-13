import { formatDuration } from "../../lib/date-format.js";
import type { ProposedStatus } from "../shared/status/status-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { isNeedsDuo, type QueueSurfaceWire } from "./queue-model.js";

type PipelineStep = QueueSurfaceWire["pipeline"][number];

const STEP_TONE: Record<PipelineStep["state"], string> = {
  done: "bg-ui-info",
  active: "bg-ui-info ring-1 ring-ui-info ring-offset-1 ring-offset-[var(--ds-surface-1)]",
  pending: "bg-[var(--ds-border)]",
  failed: "bg-[var(--ds-danger)]",
  blocked: "bg-[var(--ds-status-waiting-mark)]",
  skipped: "bg-[var(--ds-border-subtle)]",
  cancelled: "bg-[var(--ds-status-cancelled-mark)]",
};

export function stepsPresentation(surface: QueueSurfaceWire, status: ProposedStatus, batch: QueueBatch | undefined) {
  const progress = status === "running" && batch === undefined && surface.surfaceKind !== "operation";
  const moving = surface.pauseControl?.state !== "paused" && !isNeedsDuo(surface);
  return {
    steps: progress ? surface.pipeline.map(step => ({
      id: step.id,
      title: `${step.label}${step.durationSec === undefined ? "" : ` ${formatDuration(step.durationSec)}`}${step.executions === undefined ? "" : ` ×${String(step.executions)}`} (${step.state})`,
      tone: STEP_TONE[step.state],
      moving: moving && step.state === "active",
    })) : [],
    stepsDone: progress ? surface.pipeline.filter(step => step.state === "done").length : 0,
  };
}
