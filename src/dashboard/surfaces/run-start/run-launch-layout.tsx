import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { BareButton, SegmentedChoice, Switch } from "../../ds/ui.js";
import { dsFg, dsFocus, dsIcon, dsText } from "../../ds/theme/tokens.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { cn } from "../../lib/class-names.js";

export function LaunchStageBar<T extends string>({ label, stages, current, onGo }: {
  label: string; stages: readonly { label: T; done: boolean; locked: boolean }[]; current: T; onGo: (stage: T) => void;
}) {
  return <ol aria-label={label} className="launch-stagebar">
    {stages.map((stage, index) => {
      const active = stage.label === current;
      const done = stage.done && !active;
      return <li key={stage.label} aria-current={active ? "step" : undefined}>
        <BareButton disabled={stage.locked} aria-label={`${index + 1} ${stage.label}`} className={dsFocus} onClick={() => onGo(stage.label)}>
          <span aria-hidden className="launch-stage-marker" data-current={active || undefined} data-completed={done || undefined}>
            {done ? <Check aria-hidden className={dsIcon.sm} /> : index + 1}
          </span>
          <span className={cn("text-body", active ? "font-medium" : "text-ui-secondary")}>{stage.label}</span>
        </BareButton>
      </li>;
    })}
  </ol>;
}

export function RunChoice<T extends string>({ locked, label, value, options, onChange }: {
  locked: boolean; label: string; value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void;
}) {
  return <div className="flex w-[var(--ds-w-body-control)] justify-end">{locked
    ? <span data-run-choice={label} className={cn("flex h-[var(--ds-h-md)] items-center justify-end", dsText.body, dsFg.base)}>{options.find(option => option.value === value)?.label}</span>
    : <SegmentedChoice hideLabel label={label} value={value} onChange={onChange} options={options} />}</div>;
}

export function RetryNotice({ sentence, onRetry }: { sentence: string; onRetry: (() => void) | undefined }) {
  return <FailureNotice sentence={sentence} {...(onRetry === undefined ? {} : { action: { label: "Retry", onClick: onRetry } })} />;
}

export function RunSwitchRow({ label, description, checked, locked, onChange }: {
  label: string; description?: string | undefined; checked: boolean; locked: boolean; onChange: (next: boolean) => void;
}) {
  return <RunListRow title={label} description={description}><Switch hideLabel disabled={locked} label={label} checked={checked} onCheckedChange={onChange} className="!min-h-0 !w-auto !py-0" /></RunListRow>;
}

export function RunOptionsLayout({ flags, locked = false, priority, onPriorityChange, browserMode, onBrowserModeChange }: {
  flags: ReactNode; locked?: boolean; priority: "interactive" | "bulk";
  onPriorityChange: (value: "interactive" | "bulk") => void;
  browserMode: "headed" | "headless"; onBrowserModeChange: (value: "headed" | "headless") => void;
}) {
  return <RunList title="Options">
    {flags}
    <RunSwitchRow label="Priority" description="Runs before bulk batches." checked={priority === "interactive"} locked={locked} onChange={value => onPriorityChange(value ? "interactive" : "bulk")} />
    <RunListRow title="Browser" description="Hidden runs in the background."><RunChoice locked={locked} label="Browser mode" value={browserMode} onChange={onBrowserModeChange} options={[{ value: "headed", label: "Visible" }, { value: "headless", label: "Hidden" }]} /></RunListRow>
  </RunList>;
}
