import { useDashboardReadOnlyReason } from "../../../state/client-context-model.js";
import { History, Pause, Square } from "lucide-react";
import type { RunDetailWire } from "../../../../models/dashboard/run-detail.js";
import { routeToSearch } from "../../../app/navigation/url-state.js";
import { Popover, PopoverContent, PopoverTrigger } from "../../../ds/ui.js";
import { dsFocus } from "../../../ds/theme/tokens.js";
import { cn } from "../../../lib/class-names.js";
import type { DashboardActionHandler } from "../../shared/actions/actions.js";
import { queueRowTitle } from "../../queue/queue-model.js";
import { LogActionButton, LogHeaderButton } from "./log-action-button.js";
import type { LogSelection } from "./log-selection-model.js";

function currentFiling(history: NonNullable<RunDetailWire["filingAttempts"]>, revision: number) {
  return history.stopAllowed && history.attempts.at(-1)?.version === revision;
}

export function MemberRunControls({ selection, onAction, filingAttempts, controlsReady }: {
  selection: LogSelection; onAction?: DashboardActionHandler; filingAttempts?: RunDetailWire["filingAttempts"]; controlsReady?: boolean;
}) {
  const { row } = selection;
  const disabled = useDashboardReadOnlyReason() !== undefined;
  if (row.parent === null) return null;
  if (row.parent.filing !== undefined && filingAttempts === undefined) return null;
  const target = { runId: row.runId, expectedVersion: row.rowRevision };
  const stop = row.actions.find(action => action.kind === "command" && action.command === "cancel");
  const run = (action: typeof stop) => { if (action !== undefined) void onAction?.(action, target); };
  if (filingAttempts?.currentRunId === row.runId && filingAttempts.stopAllowed !== undefined) {
    if (stop === undefined || !currentFiling(filingAttempts, row.rowRevision)) return null;
    return <LogHeaderButton label="Stop OnBase filing" disabled={disabled || !controlsReady} icon={<Square aria-hidden className="size-4" />} onClick={() => run(stop)} />;
  }
  if (row.status !== "running") return null;
  const title = row.logTitle ?? queueRowTitle(row);
  const pause = row.actions.find(action => action.kind === "command" && action.command === "pause");
  return <>
    {pause !== undefined && <LogHeaderButton disabled={disabled} label={`Pause ${title}`} icon={<Pause aria-hidden className="size-4" />} onClick={() => run(pause)} />}
    {stop !== undefined && <LogHeaderButton disabled={disabled} label={`Stop ${title}`} icon={<Square aria-hidden className="size-4" />} onClick={() => run(stop)} />}
  </>;
}

export function FilingAttemptLinks({ history, runId }: { history: NonNullable<RunDetailWire["filingAttempts"]>; runId: string }) {
  const selected = history.attempts.find(attempt => attempt.runId === runId);
  if (selected === undefined) return null;
  const label = `OnBase attempt ${selected.attempt} · ${runId === history.currentRunId ? "current" : "earlier"}`;
  return <Popover>
    <PopoverTrigger asChild><LogActionButton label={label} variant="ghost" icon={<History aria-hidden className="size-4" />} /></PopoverTrigger>
    <PopoverContent title="OnBase filing attempts" align="end" width="sm" hideClose>
      <ul className="m-0 list-none p-0">{history.attempts.map(attempt => <li key={attempt.runId}>
        <a href={routeToSearch({ day: attempt.partitionDay, run: attempt.runId, section: "logs", start: false })}
          aria-current={attempt.runId === runId ? "page" : undefined}
          className={cn("block min-h-9 rounded-md px-2 py-2 text-body text-ui-primary hover:bg-ui-hover", dsFocus)}>
          {attempt.runId === history.currentRunId ? "Current attempt" : "Earlier attempt"} {attempt.attempt}
        </a>
      </li>)}</ul>
    </PopoverContent>
  </Popover>;
}
