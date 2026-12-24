import { useContext } from "react";
import { cn } from "../../lib/class-names.js";
import { useServedView } from "../../state/served-clock.js";
import { dsText } from "../../ds/theme/tokens.js";
import { Tooltip } from "../../ds/ui.js";
import { OperatorLabelContext, startedByText } from "../../state/operator-label.js";
import { isTerminalQueueStatus, UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { OutcomeActionButton } from "../shared/actions/actions.js";
import { runTiming } from "../shared/status/format.js";
import { LinkedRunChip, OpenRunChip, ParentBackChip } from "./queue-chips.js";
import { GroupMemberList, SoloWord } from "./queue-members.js";
import { queueGateAge, queueRowTitle } from "./queue-model.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";

const OMIT_KEYS: Partial<Record<string, string[]>> = { failed: ["open-failure", "reupload"], parked: ["open-park"], waiting: ["open-gate"] };

function RunTimingText({ surface, nowIso }: { surface: Parameters<typeof runTiming>[0]; nowIso: string }) {
  const text = useServedView(nowIso, now => runTiming(surface, now, isTerminalQueueStatus)?.text);
  return <Tooltip content={runTiming(surface, nowIso, isTerminalQueueStatus)?.title} variant="wrap">
    <span data-queue-duration className="shrink-0 whitespace-nowrap tabular-nums">{text}</span>
  </Tooltip>;
}

function GateAgeText({ row }: { row: QueueRowProps }) {
  const age = useServedView(row.state.nowIso, now => queueGateAge(row.surface, now));
  return <span data-queue-duration className="shrink-0 whitespace-nowrap tabular-nums">{age}</span>;
}

function duration(row: QueueRowProps) {
  const timed = row.batch ?? row.surface;
  const { nowIso } = row.state;
  if (row.batch === undefined && row.surface.gateOpenedAt.state === "present") return <GateAgeText row={row} />;
  if (row.batch === undefined && isTerminalQueueStatus(timed.status) && timed.endedAt.state === "absent") return null;
  return runTiming(timed, nowIso, isTerminalQueueStatus) === undefined ? null : <RunTimingText surface={timed} nowIso={nowIso} />;
}

function elsewhereLabel({ surface, batch, state }: QueueRowProps, workflowLabel: string): string | undefined {
  if (surface.workflowUnavailable === true) return UNAVAILABLE_WORKFLOW_LABEL;
  return surface.workflowId === state.panelWorkflowId || batch !== undefined ? undefined : workflowLabel;
}

function selectedFacts({ surface, batch }: QueueRowProps, { selected }: RowDerived): readonly string[] {
  if (!selected || batch !== undefined || surface.facts.state !== "present") return [];
  return surface.facts.value.map(fact => `${fact.label}: ${fact.value}`);
}

function RowLinks({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, batch, state, handlers, workflowLabelOf } = row;
  const { solo, view: { linkedRuns } } = derived;
  const child = solo?.kind === "run" && state.selectedRunId === String(surface.runId) ? solo.item.representative : undefined;
  const selected = derived.selected && batch === undefined;
  const parent = selected ? surface.parent : null;
  if (linkedRuns.length === 0 && parent === null && !(selected && solo !== undefined)) return null;
  return <span data-queue-links className="-my-[var(--ds-space-tight)] flex max-w-[60%] min-w-0 items-center gap-[var(--ds-space-base)]">
    {linkedRuns.map(redirect => <LinkedRunChip key={redirect.link.runId} quiet view={redirect} onOpen={() => handlers.onOpenLinked?.(redirect.link)} />)}
    {selected && solo !== undefined && <OpenRunChip title={child === undefined ? queueRowTitle(surface) : workflowLabelOf(child.workflowId)}
      onOpen={() => handlers.onSelect(child?.runId ?? surface.runId)} />}
    {parent !== null && <ParentBackChip parent={parent} onOpen={() => handlers.onOpenParent?.(parent)} />}
  </span>;
}

function hasSelectedDetails({ surface, batch }: QueueRowProps, { solo }: RowDerived): boolean {
  return batch === undefined && (solo !== undefined || surface.parent !== null || surface.startedBy !== undefined || surface.facts.state === "present");
}

function StatusLine({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, handlers: { onAction } } = row;
  const operator = useContext(OperatorLabelContext);
  const facts = selectedFacts(row, derived);
  const lead = [elsewhereLabel(row, derived.workflowLabel), derived.line].filter(part => part !== undefined && part !== "");
  const { rollup, view: { linkedRuns } } = derived;
  const counts = rollup === undefined ? [] : [rollup.done, ...rollup.rest];
  const shown = [...lead, ...counts, ...facts];
  const started = derived.selected && row.batch === undefined ? startedByText(surface.startedBy, operator) : undefined;
  const full = [derived.line, ...counts, ...facts, started].filter(part => part !== undefined && part !== "").join(" · ");
  const time = duration(row);
  if (shown.length === 0 && time === null && linkedRuns.length === 0 && !hasSelectedDetails(row, derived)) return null;
  return <div data-queue-row-footer className={cn(dsText.meta, "flex min-h-4 min-w-0 items-center gap-[var(--ds-space-base)] text-[color:var(--ds-fg-muted)]")}>
    <SoloWord line={derived.solo} />
    <Tooltip content={full} whenCut variant="wrap"><span data-queue-line className="min-w-0 flex-1 truncate">
      {rollup === undefined ? shown.join(" · ") : <>
        {lead.map(part => `${part} · `)}<span data-queue-member-count>{rollup.done}</span>{[...rollup.rest, ...facts].map(part => ` · ${part}`)}
      </>}
      {started !== undefined && <>{shown.length > 0 && " · "}<span data-started-by>{started}</span></>}
    </span></Tooltip>
    <RowLinks row={row} derived={derived} />
    <OutcomeActionButton
      actions={derived.actions}
      target={{ runId: surface.runId, expectedVersion: surface.rowRevision }}
      {...(onAction === undefined ? {} : { onAction })}
      className="shrink-0"
      omitKeys={OMIT_KEYS[derived.view.badge.status] ?? []}
    />
    <span className="queue-row-end">{time}</span>
  </div>;
}

export function RowLine({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  return <div className="min-w-0 pl-6"><StatusLine row={row} derived={derived} /></div>;
}

export function RowMembers({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, batch, membersOf, state, handlers, workflowLabelOf } = row;
  const memberSurface = batch ?? (surface.surfaceKind === "operation" ? surface : undefined);
  return <div className="flex min-w-0 flex-col pl-6">
    {memberSurface !== undefined && derived.group !== undefined && <GroupMemberList
      surface={memberSurface}
      status={derived.view.status}
      group={derived.group}
      members={derived.members}
      actionsOf={derived.actionsOf}
      membersOf={membersOf}
      state={state}
      handlers={handlers}
      workflowLabelOf={workflowLabelOf}
    />}
  </div>;
}
