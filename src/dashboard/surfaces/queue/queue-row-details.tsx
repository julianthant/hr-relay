import { cn } from "../../lib/class-names.js";
import { useServedView } from "../../state/served-clock.js";
import { dsText } from "../../ds/theme/tokens.js";
import { isTerminalQueueStatus, UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { OutcomeActionButton } from "../shared/actions/actions.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { runTiming } from "../shared/status/format.js";
import { FactChip, GroupRunChip, LinkedRunChip, ParentBackChip } from "./queue-chips.js";
import { GroupMemberList, SoloFiling } from "./queue-members.js";
import { recordOf } from "./queue-members-fold-model.js";
import { queueGateAge, queueRowTitle } from "./queue-model.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";

const OMIT_KEYS: Partial<Record<string, string[]>> = { failed: ["open-failure", "reupload"], parked: ["open-park"], waiting: ["open-gate"] };

function RunTimingText({ surface, nowIso }: { surface: Parameters<typeof runTiming>[0]; nowIso: string }) {
  const text = useServedView(nowIso, now => runTiming(surface, now, isTerminalQueueStatus)?.text);
  return <span data-queue-duration className="shrink-0 whitespace-nowrap tabular-nums" title={runTiming(surface, nowIso, isTerminalQueueStatus)?.title}>{text}</span>;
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

function StatusLine({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, handlers: { onAction, onOpenLinked, onOpenMember } } = row;
  const lead = [elsewhereLabel(row, derived.workflowLabel), derived.line].filter(part => part !== undefined && part !== "");
  const { rollup, view: { linkedRuns } } = derived;
  const text = lead.join(" · ");
  const full = [derived.line, ...(rollup === undefined ? [] : [rollup.done, ...rollup.rest])].filter(part => part !== "").join(" · ");
  const time = duration(row);
  const record = recordOf(derived.solo);
  if (text === "" && rollup === undefined && time === null && linkedRuns.length === 0 && record?.filing === undefined) return null;
  return <div data-queue-row-footer className={cn(dsText.meta, "flex min-w-0 items-center gap-[var(--ds-space-base)] text-[color:var(--ds-fg-muted)]")}>
    <SoloFiling line={derived.solo} onOpenMember={onOpenMember} />
    <span data-queue-line className="min-w-0 flex-1 truncate" title={full === "" ? undefined : full}>
      {rollup === undefined ? text : <>
        {lead.map(part => `${part} · `)}<span data-queue-member-count>{rollup.done}</span>{rollup.rest.map(part => ` · ${part}`)}
      </>}
    </span>
    {linkedRuns.map(redirect => <LinkedRunChip key={redirect.link.runId} quiet view={redirect} onOpen={() => onOpenLinked?.(redirect.link)} />)}
    <OutcomeActionButton
      actions={derived.actions}
      target={{ runId: surface.runId, expectedVersion: surface.rowRevision }}
      {...(onAction === undefined ? {} : { onAction })}
      className="shrink-0"
      omitKeys={OMIT_KEYS[derived.view.badge.status] ?? []}
    />
    {time}
  </div>;
}

function SelectedDetails({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, handlers } = row;
  const { solo } = derived;
  const parent = surface.parent ?? undefined;
  const facts = surface.facts.state === "present" ? surface.facts.value : [];
  const hasRedirect = parent !== undefined || solo !== undefined;
  return <>
    <StartedByLine surface={surface} />
    {(hasRedirect || facts.length > 0) && <div className="mt-[var(--ds-space-tight)] flex w-full min-w-0 flex-wrap items-center gap-x-[var(--ds-space-snug)] gap-y-[var(--ds-space-tight)]">
      {solo !== undefined && <GroupRunChip title={queueRowTitle(surface)} onOpen={() => handlers.onSelect(surface.runId)} />}
      {parent !== undefined && <ParentBackChip parent={parent} onOpen={() => handlers.onOpenParent?.(parent)} />}
      {facts.map(fact => <FactChip key={fact.label} fact={fact} grow={!hasRedirect} />)}
    </div>}
  </>;
}

export function RowDetails({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, batch, membersOf, state, handlers, workflowLabelOf } = row;
  const memberSurface = batch ?? (surface.surfaceKind === "operation" ? surface : undefined);
  return <div className="flex min-w-0 flex-col pl-6">
    <StatusLine row={row} derived={derived} />
    {derived.selected && batch === undefined && <SelectedDetails row={row} derived={derived} />}
    {memberSurface !== undefined && derived.group !== undefined && <GroupMemberList
      surface={memberSurface}
      group={derived.group}
      members={derived.members}
      membersOf={membersOf}
      state={state}
      handlers={handlers}
      workflowLabelOf={workflowLabelOf}
    />}
  </div>;
}
