import type { FormEvent, ReactNode } from "react";
import { Ban, Check, CircleHelp, RotateCcw, X } from "lucide-react";
import { Badge, Button, Panel, ChoicePicker } from "../../../ds/ui.js";
import { dsFocus } from "../../../ds/theme/tokens.js";
import { cn } from "../../../lib/class-names.js";

type DecisionAnswered = Readonly<{ outcome: string; kind: "done" | "retry" | "rejected" | "cancelled"; time: string; by?: string; evidenceHref?: string }>;
export type DecisionChoiceOption = Readonly<{ value: string; label: string; hint?: string }>;

const answeredGlyph = {
  done: <Check aria-hidden className="size-4 shrink-0 text-ui-positive" />,
  retry: <RotateCcw aria-hidden className="size-4 shrink-0 text-ui-muted" />,
  rejected: <X aria-hidden className="size-4 shrink-0 text-ui-danger" />,
  cancelled: <Ban aria-hidden className="size-4 shrink-0 text-ui-muted" />,
} as const;

const runLink = (href: string, label: string) => <a className={cn("block w-fit font-medium text-ui-info underline underline-offset-2", dsFocus)} href={href}>{label}</a>;

const answeredLine = (answered: DecisionAnswered) => <p className={cn("m-0 flex gap-2 text-body text-ui-secondary", answered.evidenceHref ? "items-start [&>svg]:mt-0.5" : "items-center")} data-answered={answered.kind}>
  {answeredGlyph[answered.kind]}
  <span><span className="font-medium text-ui-primary">{answered.outcome}</span> · <span className="tabular-nums">{answered.time}</span>{answered.by && <> · {answered.by}</>}
    {answered.evidenceHref && runLink(answered.evidenceHref, "Check in UCPath")}
  </span>
</p>;

type DecisionCardProps = {
  title: string; context?: string; earlierRunHref?: string; state?: string;
  confirm?: Readonly<{ label?: string; disabled?: boolean; none?: boolean; extra?: ReactNode }>;
  answered?: DecisionAnswered; preview?: boolean; inline?: boolean;
  onConfirm?: () => void; onCancel?: () => void; children?: ReactNode;
};

export function DecisionCard({ title, context, earlierRunHref, state, confirm = {}, answered, preview, inline, onConfirm, onCancel, children }: DecisionCardProps) {
  const { label = "Confirm", disabled = false, none, extra } = confirm;
  const actions = answered ? answeredLine(answered) : !preview && <div className="flex flex-wrap gap-2">
    {!none && <Button type="submit" variant="primary" disabled={disabled}>{label}</Button>}
    {extra}
    {onCancel && <Button type="button" variant="secondary" onClick={onCancel}>Cancel run</Button>}
  </div>;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!preview && !answered && !disabled) onConfirm?.();
  };
  if (inline) return <form aria-label={title} tabIndex={-1} onSubmit={submit} className="flex flex-col gap-3 rounded-lg focus:outline-2 focus:outline-offset-2 focus:outline-ui-info">
    {children}
    <p className="m-0 flex items-center gap-2.5 text-body">
      <CircleHelp aria-hidden className="size-3.5 shrink-0 text-ui-muted" />
      <span><span className="font-medium">{title}</span>{context && <span className="text-ui-secondary"> {context}</span>}</span>
    </p>
    {actions}
  </form>;
  return <Panel variant="card" className="gap-3 p-4">
    <form aria-label={title} tabIndex={-1} onSubmit={submit} className="flex flex-col gap-3 rounded-lg focus:outline-2 focus:outline-offset-2 focus:outline-ui-info">
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2"><h4 className={cn("m-0 text-heading", state === "failed" && "text-ui-danger")}>{title}</h4>{state === "held" && <Badge tone="warning">Held</Badge>}</div>
        {context && <p className="m-0 text-body text-ui-secondary">{context}</p>}
        {earlierRunHref && <p className="m-0 text-body">{runLink(earlierRunHref, "Open the earlier run")}</p>}
      </div>
      {children}
      {actions}
    </form>
  </Panel>;
}

export function DecisionChoice({ label, options, value, onChange, disabled }: {
  label: string; options: readonly DecisionChoiceOption[]; value: string | undefined; onChange: (value: string) => void; disabled?: boolean;
}) {
  const selected = options.find(option => option.value === value);
  return <div className="flex w-80 max-w-full flex-col gap-1 self-start">
    <ChoicePicker label={label} value={value} disabled={disabled} onChange={onChange} options={options.map(option => ({ value: option.value, label: option.label, description: option.hint }))} />
    {selected?.hint && <p className="m-0 text-caption text-ui-muted">{selected.hint}</p>}
  </div>;
}
