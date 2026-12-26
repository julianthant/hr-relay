import { cn } from "../../lib/class-names.js";
import { dsText } from "../../ds/theme/tokens.js";
import { Tooltip } from "../../ds/ui.js";
import { StartedByLine } from "../run-detail/run-state-chips.js";
import { OutcomeActionButton } from "../shared/actions/actions.js";
import { GroupMemberList, SoloWord } from "./queue-members.js";
import { RowFacts } from "./queue-row-header.js";
import type { RowView } from "./queue-row-model.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";

const OMIT_KEYS: Partial<Record<string, string[]>> = { failed: ["open-failure", "reupload"], parked: ["open-park"], waiting: ["open-gate"] };

export function RowProgress({ steps }: { steps: RowView["steps"] }) {
  if (steps === undefined) return null;
  return <div data-queue-progress role="img" aria-label={`Step ${steps.count}`} className="absolute inset-x-0 bottom-0 h-0.5 bg-[var(--ds-border)]">
    <div className="h-full bg-ui-info" style={{ width: `${String(Math.round(steps.share * 100))}%` }} />
  </div>;
}

function Sentence({ sentence: { lead, rollup, text, full } }: { sentence: RowDerived["sentence"] }) {
  if (text === "") return null;
  return <Tooltip content={full} whenCut={text === full} variant="wrap">
    <span data-queue-line data-shortened={text === full ? undefined : ""} className="min-w-0 flex-1 truncate">
      {rollup === undefined ? text : <>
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
    <Sentence sentence={derived.sentence} />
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
    {row.batch === undefined && <StartedByLine surface={row.surface} className="block" />}
  </div>;
}

export function RowMembers({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, batch, membersOf, state, handlers, workflowLabelOf } = row;
  if (surface.personResults && derived.group?.fold !== "folded") return <div className="max-h-[var(--ds-h-member-well-open)] overflow-y-auto">
    <table aria-label="Document results" className={cn(dsText.meta, "w-full table-fixed text-left")}>
      <tbody>{surface.personResults.map(({ label, value }) => <tr key={label} className="h-[var(--ds-h-member-line)] border-t border-[var(--ds-border)]">
        <th scope="row" className="pl-6 font-normal"><Tooltip content={label} whenCut><span tabIndex={0} className="block truncate select-all">{label}</span></Tooltip></th>
        <td className="text-right text-ui-muted">{value}</td>
      </tr>)}</tbody>
    </table>
  </div>;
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
