import { useMemo, useRef, useState, type ReactNode } from "react";
import { Info, Monitor, Workflow } from "lucide-react";
import type { ExplorerReviewSpec } from "../../../models/dashboard/explorer-review-spec.js";
import { IconButton, PageHeading, Select, Tooltip } from "../../ds/ui.js";
import { isCutOff } from "../../ds/primitives/overlay-model.js";
import { dsFocus, dsIcon } from "../../ds/theme/tokens.js";
import { FieldRow, FieldRows } from "../shared/steps/field-row.js";
import { ClickLine } from "../shared/steps/click-line.js";
import { NoteLine } from "../shared/steps/note-line.js";
import { PageCard, QuestionCard } from "../shared/steps/page-card.js";
import { PickTableView } from "../shared/steps/pick-table-view.js";
import { ExplorerSource } from "./explorer-source.js";
import { explorerPicker, type ExplorerPickerEntry } from "./explorer-picker-model.js";
import { fieldSource, resolveExplorer, rowValue, systemName, visible,
  type SpecBlock, type SpecCard, type SpecDecision, type SpecOption, type SpecRow, type SpecValues } from "./explorer-spec.js";

type ExplorerWorkflowOption = Pick<ExplorerPickerEntry, "id" | "title"> & Partial<Pick<ExplorerPickerEntry, "depth">>;

function StepNotes({ title, notes }: { title: string; notes: readonly string[] }) {
  if (notes.length === 0) return null;
  return <Tooltip variant="wrap" content={<span className="flex flex-col gap-1">{notes.map(note => <span key={note}>{note}</span>)}</span>}>
    <IconButton size="xs" variant="ghost" label={`About ${title}`} title="" icon={<Info aria-hidden className={dsIcon.sm} />} />
  </Tooltip>;
}

function ExplorerStep({ number, title, system, titleId, notes = [], children }: {
  number: number; title: string; system?: string; titleId: string; notes?: readonly string[]; children: ReactNode;
}) {
  return <li aria-labelledby={titleId} className="relative border-b border-ui-stroke pb-6 pt-6 first:pt-0 last:border-b-0">
    <time className={`absolute -left-10 flex size-7 items-center justify-center rounded-full border border-ui-stroke bg-ui-panel text-caption tabular-nums text-ui-secondary ${number === 1 ? "top-0" : "top-6"}`}>{number}</time>
    <header className="mb-3 flex min-h-7 min-w-0 flex-wrap items-center gap-x-3 gap-y-1"><h3 id={titleId} tabIndex={-1} className="m-0 rounded-sm text-heading focus:outline-2 focus:outline-offset-4 focus:outline-ui-info">{title}</h3>
      {system && <span className="flex items-center gap-1.5 border-l border-ui-stroke pl-3 text-body text-ui-muted"><Monitor aria-hidden className="size-3.5" />{system}</span>}
      <StepNotes title={title} notes={notes} /></header>
    <div className="flex min-w-0 flex-col gap-3">{children}</div>
  </li>;
}

const isStepToggle = (id: string) => id.startsWith("skip-");
const TOGGLE_WORDS: Readonly<Record<string, string>> = { run: "Included", skip: "Typed by hand" };

function RunOption({ option, value, choose }: { option: SpecOption; value: string; choose: (id: string, value: string) => void }) {
  const label = useRef<HTMLSpanElement>(null);
  const [reveal, setReveal] = useState(false);
  const dismiss = () => setReveal(false);
  const step = isStepToggle(option.id);
  return <div className="flex min-w-0 flex-col justify-end gap-1.5">
    <Tooltip content={option.label} whenCut variant="wrap" open={reveal || undefined} side={reveal ? "right" : "bottom"}>
      <span ref={label} id={`option-${option.id}`} className="truncate text-body font-medium text-ui-secondary">{option.label}</span>
    </Tooltip>
    <Select className={explorerPicker} aria-labelledby={`${step ? "run-option-step " : ""}option-${option.id}`}
      onFocus={event => setReveal(event.currentTarget.matches(":focus-visible:not([data-opened-focus])") && isCutOff(label.current))}
      onBlur={dismiss} onPointerDown={dismiss} onKeyDown={dismiss}
      value={value} onChange={event => choose(option.id, event.target.value)}>
      {option.choices.map(choice => <option key={choice.value} value={choice.value}>
        {step ? TOGGLE_WORDS[choice.value] ?? choice.label : choice.label}
      </option>)}
    </Select>
  </div>;
}

type Source = Readonly<{ row: SpecRow; stepId: string; card: string }>;

function Decision({ decision, values, onChoose }: { decision: SpecDecision; values: SpecValues; onChoose: (outcome: string) => void }) {
  const outcomes = visible(decision.outcomes, values);
  const outcome = outcomes.find(item => item.value === values[decision.id]) ?? outcomes[0];
  return <div className="flex">
    <Tooltip variant="wrap" content={outcome.then}><span className="w-80 max-w-full">
      <Select aria-label={decision.label} aria-description={outcome.then} className={`w-full ${explorerPicker}`} value={outcome.value} onChange={event => onChoose(event.target.value)}>
        {outcomes.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
      </Select>
    </span></Tooltip>
  </div>;
}

function example(value: string) {
  if (value === "UC_FULL_HIRE") return "New hire";
  if (value === "UC_CONC_HIRE") return "Concurrent hire";
  return value;
}

function Card({ card, values, onSource }: { card: SpecCard; values: SpecValues; onSource: (row: SpecRow, trigger: HTMLButtonElement) => void }) {
  const rows = visible(card.rows, values);
  if (rows.length === 0) return null;
  return <PageCard title={card.title} mode={card.mode === "fill" ? "Fill" : "Read"}>
    <FieldRows padded>{rows.map(row => <FieldRow key={row.id} kind={card.mode} label={row.label} value={example(rowValue(row, values))}
      onSource={card.mode === "fill" ? trigger => onSource(row, trigger) : undefined} />)}</FieldRows>
  </PageCard>;
}

function Pick({ pick }: { pick: Extract<SpecBlock, { kind: "pick" }> }) {
  const [chosen, setChosen] = useState<string>();
  const [typed, setTyped] = useState("");
  return <QuestionCard title={pick.title}><PickTableView title={pick.title} columns={pick.columns.map((label, index) => ({ id: `column-${index}`, label }))}
    rows={pick.rows.map((row, index) => ({ id: `row-${index}`, label: row.cells[0], cells: row.cells.map((value, cell) => ({ value, attention: cell === row.warningCell })) }))}
    typed={pick.other === undefined ? undefined : { id: "typed", label: pick.other.label, placeholder: pick.other.placeholder, value: typed }}
    chosen={chosen} onChoose={setChosen} onText={value => { setTyped(value); setChosen("typed"); }} /></QuestionCard>;
}

function Starts({ block, onWorkflow, blocked }: { block: Extract<SpecBlock, { kind: "starts" }>; onWorkflow: (id: string) => void; blocked: boolean }) {
  return <p className="m-0 flex items-center gap-3 text-body text-ui-secondary"><Workflow aria-hidden className="size-3.5 shrink-0 text-ui-muted" />
    <span>{block.each} starts <button type="button" aria-disabled={blocked || undefined} className={`rounded-sm font-medium text-ui-info hover:underline ${dsFocus}`}
      onClick={() => { if (!blocked) onWorkflow(block.workflowId); }}>{block.title}</button></span></p>;
}

export function ExplorerPage({ workflowId, workflows, onWorkflow, children }: {
  workflowId?: string; workflows: readonly ExplorerWorkflowOption[]; onWorkflow: (id: string) => void; children: ReactNode;
}) {
  return <section aria-label="Workflow explorer preview" className="flex min-w-0 flex-col gap-[var(--ds-space-page-heading-content)] settings-reference-page settings-data-section text-ui-primary">
    <PageHeading title="Explorer" className="settings-heading-actions" actions={workflowId !== undefined &&
      <Select aria-label="Explorer workflow" className={`settings-heading-select ${explorerPicker}`} value={workflowId}
        onChange={event => { if (event.target.value !== workflowId) onWorkflow(event.target.value); }}>
        {workflows.map(workflow => <option key={workflow.id} value={workflow.id}>{`${"\u2003".repeat(workflow.depth ?? 0)}${workflow.title}`}</option>)}
      </Select>
    } />
    {children}
  </section>;
}

export function ExplorerSpecView({ spec, onWorkflow, blocked = false }: { spec: ExplorerReviewSpec; onWorkflow: (id: string) => void; blocked?: boolean }) {
  const [chosen, setChosen] = useState<SpecValues>({});
  const [decisions, setDecisions] = useState<SpecValues>({});
  const [source, setSource] = useState<Source>();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const resolved = useMemo(() => resolveExplorer(spec, chosen, decisions), [spec, chosen, decisions]);
  const { values, options, sessions, steps, stop } = resolved;
  const offset = sessions.length > 0 ? 1 : 0;
  const numberOf = (id: string) => { const index = steps.findIndex(step => step.id === id); return index < 0 ? undefined : index + 1 + offset; };
  const stepId = (number: number) => `explorer-step-${number}`;
  const closeSource = () => { setSource(undefined); trigger.current?.focus({ preventScroll: true }); };
  const openSource = (stepOf: string, card: string) => (row: SpecRow, opener: HTMLButtonElement) => { trigger.current = opener; setSource({ row, stepId: stepOf, card }); };
  const choose = (id: string, value: string) => { setChosen(current => ({ ...current, [id]: value })); setSource(undefined); };
  const decide = (id: string, value: string) => { setDecisions(current => ({ ...current, [id]: value })); setSource(undefined); };
  const sourceStep = source && steps.find(step => step.id === source.stepId);

  return <>
    {options.length > 0 && <section aria-labelledby="run-options">
      <h2 id="run-options" className="m-0 mb-4 text-section">Run options</h2>
      <span hidden id="run-option-step">Step:</span>
      <div className="grid grid-cols-4 gap-4">{options.map(option =>
        <RunOption key={option.id} option={option} value={values[option.id]} choose={choose} />)}</div>
    </section>}
    <ol aria-label="Workflow steps" className="relative m-0 list-none pl-10 before:absolute before:bottom-5 before:left-3.5 before:top-3 before:w-px before:bg-ui-stroke">
      {offset === 1 && <ExplorerStep number={1} title="Open browser sessions" titleId={stepId(1)}>
        <div className="flex flex-wrap gap-2">{sessions.map(system => <span key={system} className="flex h-9 items-center gap-2 rounded-md border border-ui-stroke bg-ui-table px-3 text-body"><Monitor aria-hidden className="size-4 text-ui-muted" />{systemName(system)}</span>)}</div>
      </ExplorerStep>}
      {steps.map((step, index) => {
        const number = index + 1 + offset;
        return <ExplorerStep key={step.id} number={number} title={step.title} system={step.system === undefined ? undefined : systemName(step.system)} titleId={stepId(number)}
          notes={[...new Set([...visible(step.description, values).slice(0, 1), ...visible(step.checks, values)].map(line => line.text))]}>
          {visible(step.blocks, values).map((block, position) => {
            if (block.kind === "click") return <ClickLine key={`click:${position}`} label={`Clicks ${block.target}`} />;
            if (block.kind === "starts") return <Starts key={`starts:${position}`} block={block} onWorkflow={onWorkflow} blocked={blocked} />;
            if (block.kind === "pick") return <Pick key={`pick:${position}`} pick={block} />;
            if (block.kind === "decision") return <Decision key={block.id} decision={block} values={values} onChoose={outcome => decide(block.id, outcome)} />;
            return <Card key={block.id} card={block} values={values} onSource={openSource(step.id, block.title)} />;
          })}
        </ExplorerStep>;
      })}
    </ol>
    {stop && <div className="ml-10 border-t border-ui-stroke pt-3"><NoteLine message={stop.then} tone="danger" /></div>}
    {source && sourceStep && <ExplorerSource key={source.row.id} label={source.row.label} destination={`${sourceStep.system === undefined ? "Local" : systemName(sourceStep.system)} · ${source.card}`}
      source={fieldSource(spec, source.row, numberOf)} onClose={closeSource}
      onJump={number => { setSource(undefined); const target = document.getElementById(stepId(number)); target?.scrollIntoView({ block: "start", behavior: "instant" }); target?.focus({ preventScroll: true }); }} />}
  </>;
}
