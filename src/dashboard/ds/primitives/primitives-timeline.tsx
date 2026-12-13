import { cn } from "../../lib/class-names.js";
import { dsText } from "../theme/tokens.js";

export type DsStepState = "done" | "current" | "pending" | "failed" | "skipped";

export interface DsStep {
  label: string;
  state: DsStepState;
  detail?: string;
  trailing?: string;
  trailingTitle?: string;
}

const STEP_DOT: Record<DsStepState, string> = {
  done: "bg-[var(--ds-success-fg)] border-transparent",
  current: "bg-[var(--ds-status-running-mark)] border-transparent",
  pending: "bg-[var(--ds-surface-3)] border-[color:var(--ds-border-strong)]",
  failed: "bg-[var(--ds-status-failed-mark)] border-transparent",
  skipped: "bg-transparent border-[color:var(--ds-border-strong)]",
};

const STEP_TEXT: Record<DsStepState, string> = {
  done: "text-[color:var(--ds-fg-muted)]",
  current: "text-[color:var(--ds-fg)] font-medium",
  pending: "text-[color:var(--ds-fg-faint)]",
  failed: "text-[color:var(--ds-status-failed-fg)] font-medium",
  skipped: "text-[color:var(--ds-fg-faint)] line-through",
};

function CompactSteps({ steps, label, className }: { steps: DsStep[]; label: string; className?: string }) {
  const current = steps.find((step) => step.state === "current");
  const done = steps.filter((step) => step.state === "done").length;
  return (
    <div
      role="img"
      aria-label={`${label}: ${done} of ${steps.length} ${steps.length === 1 ? "step" : "steps"} done${current ? `, now ${current.label}` : ""}`}
      title={steps.map((step) => step.label).join(" · ")}
      className={cn("flex min-w-0 items-center", className)}
    >
      {steps.map((step, index) => (
        <span key={step.label} className="flex flex-1 items-center last:flex-none">
          <span
            aria-hidden
            className={cn("size-1.5 shrink-0 rounded-full border", STEP_DOT[step.state])}
          />
          {index < steps.length - 1 && (
            <span
              aria-hidden
              className={cn(
                "h-px min-w-[3px] flex-1",
                step.state === "done"
                  ? "bg-[var(--ds-success-border)]"
                  : "bg-[var(--ds-border)]",
              )}
            />
          )}
        </span>
      ))}
    </div>
  );
}

function FullStep({ step, last }: { step: DsStep; last: boolean }) {
  return (
    <li
      aria-current={step.state === "current" ? "step" : undefined}
      className="flex min-w-0 gap-[var(--ds-space-base)]"
    >
      <span className="flex shrink-0 flex-col items-center">
        <span className={cn("mt-1 size-2 shrink-0 rounded-full border", STEP_DOT[step.state])} />
        {!last && (
          <span
            aria-hidden
            className={cn(
              "w-px flex-1",
              step.state === "done" ? "bg-[var(--ds-success-border)]" : "bg-[var(--ds-border)]",
            )}
          />
        )}
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-[var(--ds-space-base)] pb-[var(--ds-space-base)]">
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={cn(dsText.ui, STEP_TEXT[step.state])}>{step.label}</span>
          {step.detail && (
            <span className={cn(dsText.meta, dsText.nums, "text-[color:var(--ds-fg-faint)]")}>
              {step.detail}
            </span>
          )}
        </span>
        {step.trailing !== undefined && (
          <span
            title={step.trailingTitle}
            className={cn(dsText.meta, dsText.nums, "shrink-0 text-[color:var(--ds-fg-faint)]")}
          >
            {step.trailing}
          </span>
        )}
      </span>
    </li>
  );
}

export function TimelineSteps({
  steps,
  variant = "compact",
  label = "Progress",
  className,
}: {
  steps: DsStep[];
  variant?: "compact" | "full";
  label?: string;
  className?: string;
}) {
  if (variant === "compact") return <CompactSteps steps={steps} label={label} className={className} />;
  return (
    <ol aria-label={label} className={cn("flex min-w-0 flex-col", className)}>
      {steps.map((step, index) => (
        <FullStep key={step.label} step={step} last={index === steps.length - 1} />
      ))}
    </ol>
  );
}
