import { formatDuration } from "../../lib/date-format.js";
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

function stepTitle({ label, state, durationSec, executions }: PipelineStep): string {
  const time = durationSec === undefined ? "" : ` ${formatDuration(durationSec)}`;
  const times = executions === undefined ? "" : ` ×${String(executions)}`;
  return `${label}${time}${times} (${state})`;
}

export function stepsPresentation(surface: QueueSurfaceWire) {
  const { pipeline, pauseControl } = surface;
  const moving = pauseControl?.state !== "paused" && !isNeedsDuo(surface);
  return {
    bars: pipeline.map(step => ({ id: step.id, title: stepTitle(step), tone: STEP_TONE[step.state], moving: moving && step.state === "active" })),
    done: pipeline.filter(step => step.state === "done").length,
    current: pipeline.find(step => step.state === "active")?.label,
  };
}

export type RowSteps = ReturnType<typeof stepsPresentation>;
