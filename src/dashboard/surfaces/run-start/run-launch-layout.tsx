import { useId, type ReactNode } from "react";
import { SegmentedChoice, Switch } from "../../ds/ui.js";
import { dsFg, dsText } from "../../ds/theme/tokens.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { cn } from "../../lib/class-names.js";

export function RunChoice<T extends string>({ locked, label, value, options, onChange }: {
  locked: boolean; label: string; value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void;
}) {
  return <div className="flex w-[var(--ds-w-body-control)] justify-end">{locked
    ? <span data-run-choice={label} className={cn("flex h-[var(--ds-h-md)] items-center justify-end", dsText.body, dsFg.base)}>{options.find(option => option.value === value)?.label}</span>
    : <SegmentedChoice hideLabel label={label} value={value} onChange={onChange} options={options} />}</div>;
}

export function RetryNotice({ sentence, onRetry }: { sentence: string; onRetry: (() => void) | undefined }) {
  return <FailureNotice form="row" sentence={sentence} {...(onRetry === undefined ? {} : { action: { label: "Retry", onClick: onRetry } })} />;
}

export function RunSwitchRow({ label, note, description, checked, locked, onChange }: {
  label: string; note?: string; description?: string | undefined; checked: boolean; locked: boolean; onChange: (next: boolean) => void;
}) {
  const noteId = useId();
  return <RunListRow title={<>{label}{note && <span id={noteId} className="ml-2 text-caption text-ui-muted">{note}</span>}</>} description={description}>
    <Switch hideLabel aria-describedby={note ? noteId : undefined} disabled={locked} label={label} checked={checked} onCheckedChange={onChange} className="!min-h-0 !w-auto !py-0" />
  </RunListRow>;
}

export function RunOptionsLayout({ flags, locked = false, priority, onPriorityChange, browserMode, onBrowserModeChange }: {
  flags: ReactNode; locked?: boolean; priority: "interactive" | "bulk";
  onPriorityChange: (value: "interactive" | "bulk") => void;
  browserMode: "headed" | "headless"; onBrowserModeChange: (value: "headed" | "headless") => void;
}) {
  return <RunList title="Options">
    {flags}
    <RunSwitchRow label="Priority" checked={priority === "interactive"} locked={locked} onChange={value => onPriorityChange(value ? "interactive" : "bulk")} />
    <RunListRow title="Browser"><RunChoice locked={locked} label="Browser mode" value={browserMode} onChange={onBrowserModeChange} options={[{ value: "headed", label: "Visible" }, { value: "headless", label: "Hidden" }]} /></RunListRow>
  </RunList>;
}
