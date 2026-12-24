import { cn } from "../../lib/class-names.js";
import { dsText } from "../../ds/theme/tokens.js";
import { Tooltip } from "../../ds/ui.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { OutcomeActionButton } from "../shared/actions/actions.js";
import { LinkedRunChip, OpenRunChip, ParentBackChip } from "./queue-chips.js";
import { GroupMemberList, SoloWord } from "./queue-members.js";
import { queueRowTitle } from "./queue-model.js";
import { SENTENCE_TONE } from "./queue-row-model.js";
import type { RowSteps } from "./queue-row-steps.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";

const OMIT_KEYS: Partial<Record<string, string[]>> = { failed: ["open-failure", "reupload"], parked: ["open-park"], waiting: ["open-gate"] };

function StepBar({ steps }: { steps: RowSteps }) {
  return <div data-queue-progress role="img" className="flex min-w-0 items-center gap-[var(--ds-space-tight)]" aria-label={`Steps: ${steps.bars.map(step => step.title).join(", ")}`}>
    {steps.bars.map(step => <Tooltip key={step.id} content={step.title}>
      <span className={cn("h-1.5 min-w-0 flex-1 rounded-full", step.tone, step.moving && "relative overflow-hidden bg-ui-info/25")}>
        {step.moving && <span aria-hidden data-queue-step-running className="absolute inset-y-0 left-0 w-1/2 animate-pulse bg-ui-info motion-reduce:animate-none" />}
      </span>
    </Tooltip>)}
  </div>;
}

function elsewhereLabel({ surface, batch, state }: QueueRowProps, workflowLabel: string): string | undefined {
  if (surface.workflowUnavailable === true) return UNAVAILABLE_WORKFLOW_LABEL;
  return surface.workflowId === state.panelWorkflowId || batch !== undefined ? undefined : workflowLabel;
}

function Sentence({ parts, derived }: { parts: readonly string[]; derived: RowDerived }) {
  const { rollup, group, view } = derived;
  const rest = [...parts, ...rollup?.rest ?? []].join(" · ");
  const tone = group === undefined || rollup === undefined ? SENTENCE_TONE[view.badge.status] : undefined;
  if (rest === "" && rollup === undefined) return null;
  return <Tooltip content={[rollup?.done, rest].filter(part => part !== undefined && part !== "").join(" · ")} whenCut variant="wrap">
    <span data-queue-line className="line-clamp-2 min-w-0 flex-1 break-words">
      {rollup !== undefined && <span data-queue-member-count>{rollup.done}</span>}
      {rollup !== undefined && rest !== "" && " · "}
      {rest !== "" && <span className={tone}>{rest}</span>}
    </span>
  </Tooltip>;
}

export function RowProgress({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, handlers: { onAction } } = row;
  const { view, group, actions } = derived;
  const steps = group === undefined && view.steps !== undefined && view.steps.bars.length > 0 ? view.steps : undefined;
  const text = derived.line === "" ? steps?.current : derived.line;
  const parts = [elsewhereLabel(row, derived.workflowLabel), text].filter(part => part !== undefined && part !== "");
  return <>
    {steps !== undefined && <StepBar steps={steps} />}
    <div data-queue-text className={cn(dsText.meta, "flex min-w-0 items-start gap-[var(--ds-space-base)] text-[color:var(--ds-fg-muted)] empty:hidden")}>
      <SoloWord line={derived.solo} />
      <Sentence parts={parts} derived={derived} />
      {steps !== undefined && <span data-queue-step-count className="ml-auto shrink-0 tabular-nums">{steps.done} / {steps.bars.length} steps</span>}
      <OutcomeActionButton
        actions={actions}
        target={{ runId: surface.runId, expectedVersion: surface.rowRevision }}
        {...(onAction === undefined ? {} : { onAction })}
        className="ml-auto shrink-0"
        omitKeys={OMIT_KEYS[view.badge.status] ?? []}
      />
    </div>
  </>;
}

export function RowLinks({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, batch, state, handlers, workflowLabelOf } = row;
  const { solo, view: { linkedRuns } } = derived;
  if (batch !== undefined) return null;
  const { parent } = surface;
  const person = solo?.kind === "run" ? solo.item : undefined;
  const child = person?.attempts.some(attempt => String(attempt.runId) === state.selectedRunId) === true ? undefined : person?.representative;
  if (linkedRuns.length === 0 && parent === null && solo === undefined && surface.startedBy === undefined) return null;
  return <div data-queue-links className="flex min-w-0 flex-wrap items-center gap-x-[var(--ds-space-cozy)] gap-y-[var(--ds-space-tight)]">
    {linkedRuns.map(redirect => <LinkedRunChip key={redirect.link.runId} view={redirect} onOpen={() => handlers.onOpenLinked?.(redirect.link)} />)}
    {solo !== undefined && <OpenRunChip title={child === undefined ? queueRowTitle(surface) : workflowLabelOf(child.workflowId)}
      onOpen={() => handlers.onSelect(child?.runId ?? surface.runId)} />}
    {parent !== null && <ParentBackChip parent={parent} onOpen={() => handlers.onOpenParent?.(parent)} />}
    <StartedByLine surface={surface} />
  </div>;
}

export function RowMembers({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, batch, membersOf, state, handlers, workflowLabelOf } = row;
  const memberSurface = batch ?? (surface.surfaceKind === "operation" ? surface : undefined);
  if (memberSurface === undefined || derived.group === undefined) return null;
  return <GroupMemberList
    surface={memberSurface}
    status={derived.view.status}
    group={derived.group}
    members={derived.members}
    actionsOf={derived.actionsOf}
    membersOf={membersOf}
    state={state}
    handlers={handlers}
    workflowLabelOf={workflowLabelOf}
  />;
}
