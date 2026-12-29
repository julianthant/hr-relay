import type { FormEvent, ReactNode } from "react";
import { Ban, Check, RotateCcw, X } from "lucide-react";
import { Button, ChoicePicker } from "../../../ds/ui.js";
import { dsFocus } from "../../../ds/theme/tokens.js";
import { cn } from "../../../lib/class-names.js";
import { QuestionCard } from "../../shared/steps/page-card.js";

type DecisionAnswered = Readonly<{ outcome: string; kind: "done" | "retry" | "rejected" | "cancelled"; time: string; by?: string; evidenceHref?: string }>;
export type DecisionChoiceOption = Readonly<{ value: string; label: string; description?: string }>;

const answeredGlyph = {
  done: <Check aria-hidden className="size-4 shrink-0 text-ui-positive" />,
  retry: <RotateCcw aria-hidden className="size-4 shrink-0 text-ui-muted" />,
  rejected: <X aria-hidden className="size-4 shrink-0 text-ui-danger" />,
  cancelled: <Ban aria-hidden className="size-4 shrink-0 text-ui-muted" />,
} as const;

export function RunLink({ href, label }: { href: string; label: string }) {
  return <a className={cn("block w-fit font-medium text-ui-info underline underline-offset-2", dsFocus)} href={href}>{label}</a>;
}

const answeredLine = (answered: DecisionAnswered) => <p className={cn("m-0 flex gap-2 text-body text-ui-secondary", answered.evidenceHref ? "items-start [&>svg]:mt-0.5" : "items-center")} data-answered={answered.kind}>
  {answeredGlyph[answered.kind]}
  <span className="min-w-0 break-words"><span className="font-medium text-ui-primary">{answered.outcome}</span>
    <span className="whitespace-nowrap tabular-nums"> · {answered.time}</span>{answered.by && <> · {answered.by}</>}
    {answered.evidenceHref && <RunLink href={answered.evidenceHref} label="Check in UCPath" />}
  </span>
</p>;

type DecisionCardProps = {
  title: string; heading?: string; context?: string; failed?: boolean;
  confirm?: Readonly<{ label?: string; transaction?: boolean; pending?: boolean; disabled?: boolean; none?: boolean; extra?: ReactNode }>;
  answered?: DecisionAnswered; preview?: boolean;
  onConfirm?: () => void; onCancel?: () => void; children?: ReactNode;
};

export function DecisionCard({ title, heading = title, context, failed, confirm = {}, answered, preview, onConfirm, onCancel, children }: DecisionCardProps) {
  const { label = "Confirm", disabled = false, none, extra } = confirm;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!preview && !answered && !disabled) onConfirm?.();
  };
  return <form aria-label={title} tabIndex={-1} onSubmit={submit} className="rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-info">
    <QuestionCard title={heading} failed={failed} context={context}>
      {children}
      {answered ? answeredLine(answered) : !preview && <div className="flex flex-wrap items-start gap-2">
        {!none && <Button type="submit" variant="primary" disabled={disabled} loading={confirm.pending}
          className={confirm.transaction ? "w-48 max-w-full px-2" : undefined}>
          {confirm.transaction ? <span className={confirm.pending ? "sr-only" : undefined}>{label}</span> : label}
        </Button>}
        {onCancel && <Button type="button" variant="secondary" onClick={onCancel}>Cancel run</Button>}
        {extra}
      </div>}
    </QuestionCard>
  </form>;
}

const servedChoices = (label: string, options: readonly DecisionChoiceOption[]) => <>
  <span className="text-body text-ui-muted">None selected</span>
  <ul aria-label={label} className="m-0 flex list-disc flex-col gap-1.5 pl-4 text-body marker:text-ui-muted">
    {options.map(option => <li key={option.value} className="break-words">
      <span className="block">{option.label}</span>
      {option.description && <span className="block text-caption text-ui-muted">{option.description}</span>}
    </li>)}
  </ul>
</>;

export function DecisionChoice({ label, options, selected, onChange, disabled }: {
  label: string; options: readonly DecisionChoiceOption[]; selected?: { id: string; label: string; hint?: string }; onChange?: (value: string) => void; disabled?: boolean;
}) {
  return <div className="flex w-80 max-w-full flex-col gap-1 self-start">
    {onChange ? <ChoicePicker label={label} value={selected?.id} disabled={disabled} onChange={onChange} options={options} /> : <>
      <span className="ds-text-meta font-medium text-ui-secondary">{label}</span>
      {selected ? <span className="flex h-[var(--ds-row-control-h)] items-center text-body">{selected.label}</span> : servedChoices(label, options)}
    </>}
    {selected?.hint && <p className="m-0 text-caption text-ui-muted">{selected.hint}</p>}
  </div>;
}
