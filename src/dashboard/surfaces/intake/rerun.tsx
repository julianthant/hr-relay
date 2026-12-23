import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { Table, TBody, TD, TH, THead, TR } from "../../ds/ui.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { formatDayTime } from "../../lib/date-format.js";
import { useIntakeListPage } from "./intake-list-page-model.js";
import { rerunStage, type RerunRowChange } from "./intake-rerun-model.js";
import { ListPager, PlanFact } from "./manifest.js";

const CHANGES_LABEL = "Rows that differ from the earlier import";

function ChangedRows({ owner, rows }: { owner: string; rows: readonly RerunRowChange[] }) {
  const page = useIntakeListPage(owner, rows);
  return <>
    <Table label={CHANGES_LABEL} layout="fixed">
      <THead><TR><TH align="right" className="w-16">Row</TH><TH className="w-40">Change</TH><TH>Value</TH></TR></THead>
      <TBody>{page.items.map(row => <TR key={row.key}>
        <TD align="right" className="tabular-nums">{String(row.sourceRow)}</TD>
        <TD>{row.change}</TD>
        <TD className="truncate" title={row.value}>{row.value}</TD>
      </TR>)}</TBody>
    </Table>
    <ListPager label={CHANGES_LABEL} page={page} />
  </>;
}

export function RerunComparison({ session }: { session: IntakeSessionWire }) {
  const stage = rerunStage(session);
  if (stage.kind === "none") return null;
  const title = `Earlier import, ${formatDayTime(stage.createdAt)}`;
  if (stage.kind === "same-plan") {
    return <RunList title={title}>
      <RunListRow title={<span className="text-[color:var(--ds-status-waiting-fg)]">These rows already ran. Starting repeats them.</span>} />
    </RunList>;
  }
  return <div className="flex min-w-0 flex-col gap-3">
    <RunList title={title}>
      <PlanFact label="Rows">{stage.counts}</PlanFact>
      {stage.alsoChanged !== "" && <PlanFact label="Also changed">{stage.alsoChanged}</PlanFact>}
    </RunList>
    {stage.rows.length > 0 && <ChangedRows owner={`${session.intakeSessionId}:changes`} rows={stage.rows} />}
  </div>;
}
