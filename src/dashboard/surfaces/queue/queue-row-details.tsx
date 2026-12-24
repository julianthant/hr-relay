import { cn } from "../../lib/class-names.js";
import { dsText } from "../../ds/theme/tokens.js";
import { Tooltip } from "../../ds/ui.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { OutcomeActionButton } from "../shared/actions/actions.js";
import { LinkedRunChip, OpenRunChip, ParentBackChip } from "./queue-chips.js";
import { GroupMemberList, SoloWord } from "./queue-members.js";
import { queueRowTitle } from "./queue-model.js";
import { RowFacts } from "./queue-row-header.js";
import type { RowView } from "./queue-row-model.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";

const OMIT_KEYS: Partial<Record<string, string[]>> = { failed: ["open-failure", "reupload"], parked: ["open-park"], waiting: ["open-gate"] };

function elsewhereLabel({ surface, batch, state }: QueueRowProps, workflowLabel: string): string | undefined {
  if (surface.workflowUnavailable === true) return UNAVAILABLE_WORKFLOW_LABEL;
  return surface.workflowId === state.panelWorkflowId || batch !== undefined ? undefined : workflowLabel;
}

export function RowProgress({ steps }: { steps: RowView["steps"] }) {
  if (steps === undefined) return null;
  return <div data-queue-progress role="img" aria-label={`Step ${steps.count}`} className="absolute inset-x-0 bottom-0 h-0.5 bg-[var(--ds-border)]">
    <div className="h-full bg-ui-info" style={{ width: `${String(Math.round(steps.share * 100))}%` }} />
  </div>;
}

function Sentence({ row, derived, steps }: { row: QueueRowProps; derived: RowDerived; steps: RowView["steps"] }) {
  const { rollup } = derived;
  const text = derived.line === "" ? steps?.current : derived.line;
  const lead = [elsewhereLabel(row, derived.workflowLabel), text].filter(part => part !== undefined && part !== "");
  const parts = [...lead, ...(rollup === undefined ? [] : [rollup.done, ...rollup.rest])];
  if (parts.length === 0) return null;
  const { line, full } = derived.view;
  const shortened = line !== full && parts.includes(line);
  return <Tooltip content={parts.map(part => part === line ? full : part).join(" · ")} whenCut={!shortened} variant="wrap">
    <span data-queue-line className="min-w-0 flex-1 truncate">
      {rollup === undefined ? parts.join(" · ") : <>
        {lead.map(part => `${part} · `)}<span data-queue-member-count>{rollup.done}</span>{rollup.rest.map(part => ` · ${part}`)}
      </>}
    </span>
  </Tooltip>;
}

function StatusLine({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, handlers: { onAction } } = row;
  const steps = derived.group === undefined ? derived.view.steps : undefined;
  return <div data-queue-text className={cn(dsText.meta, "flex min-w-0 items-center gap-[var(--ds-space-base)] text-[color:var(--ds-fg-secondary)] empty:hidden")}>
    <SoloWord line={derived.solo} />
    <Sentence row={row} derived={derived} steps={steps} />
    {steps !== undefined && <span data-queue-step-count className="ml-auto shrink-0 tabular-nums text-[color:var(--ds-fg-muted)]">{steps.count}</span>}
    <OutcomeActionButton
      actions={derived.actions}
      target={{ runId: surface.runId, expectedVersion: surface.rowRevision }}
      {...(onAction === undefined ? {} : { onAction })}
      className="ml-auto shrink-0"
      omitKeys={OMIT_KEYS[derived.view.badge.status] ?? []}
    />
  </div>;
}

export function RowText({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  return <div className="flex min-w-0 flex-col gap-[var(--ds-space-tight)] pl-6">
    <RowFacts facts={derived.view.facts} />
    <StatusLine row={row} derived={derived} />
    <RowLinks row={row} derived={derived} />
  </div>;
}

function RowLinks({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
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
