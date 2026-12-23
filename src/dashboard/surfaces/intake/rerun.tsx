import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { Table, TBody, TD, TH, THead, TR } from "../../ds/ui.js";
import { dsText } from "../../ds/theme/tokens.js";
import { formatDayTime } from "../../lib/date-format.js";
import { cn } from "../../lib/class-names.js";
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
  return <section aria-labelledby="intake-earlier-import" className="flex min-w-0 flex-col gap-[var(--ds-space-base)]">
    <h3 id="intake-earlier-import" className={cn(dsText.title, "m-0 font-medium text-[color:var(--ds-fg)]")}>{`Earlier import, ${formatDayTime(stage.createdAt)}`}</h3>
    {stage.kind === "same-plan"
      ? <p className={cn(dsText.ui, "m-0 text-[color:var(--ds-status-waiting-fg)]")}>These rows already ran. Starting repeats them.</p>
      : <>
        <dl className="m-0 flex flex-col">
          <PlanFact label="Rows">{stage.counts}</PlanFact>
          {stage.alsoChanged !== "" && <PlanFact label="Also changed">{stage.alsoChanged}</PlanFact>}
        </dl>
        {stage.rows.length > 0 && <ChangedRows owner={`${session.intakeSessionId}:changes`} rows={stage.rows} />}
      </>}
  </section>;
}
