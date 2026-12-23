import { useRef, type ReactNode } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { Table, TBody, TD, TH, THead, TR } from "../../ds/ui.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { formatDayTime } from "../../lib/date-format.js";
import { useIntakeListPage } from "./intake-list-page-model.js";
import { rerunStage, type RerunRowChange } from "./intake-rerun-model.js";
import { ListPager } from "./validation.js";

const CHANGES_LABEL = "Rows that differ from the earlier import";

export function PlanFact({ label, children }: { label: string; children: ReactNode }) {
  return <RunListRow title={label}><span className={cn(dsText.body, "text-right tabular-nums text-[color:var(--ds-fg)]")}>{children}</span></RunListRow>;
}

function ChangedFields({ fields }: { fields: RerunRowChange["fields"] }) {
  return <ul className="flex flex-col gap-1 [overflow-wrap:anywhere]">{fields.map(({ label, was, now }) => <li key={label}>
    <span className="text-[color:var(--ds-fg-muted)]">{`${label}: `}</span>
    {was === "" ? <span className="text-[color:var(--ds-fg-muted)]">Empty</span> : <del className="text-[color:var(--ds-fg-muted)]">{was}</del>}
    <span className="sr-only"> changed to</span>{" "}
    <span className={now === "" ? "text-[color:var(--ds-fg-muted)]" : "font-medium text-[color:var(--ds-fg)]"}>{now || "Empty"}</span>
  </li>)}</ul>;
}

function ChangedRows({ owner, rows }: { owner: string; rows: readonly RerunRowChange[] }) {
  const page = useIntakeListPage(owner, rows);
  const top = useRef<HTMLDivElement>(null);
  const goToPage = (index: number) => {
    page.goToPage(index);
    top.current?.scrollIntoView({ block: "start" });
  };
  return <>
    <div ref={top}><Table label={CHANGES_LABEL} layout="fixed">
      <THead><TR><TH align="right" className="w-16">Row</TH><TH className="w-40">Change</TH><TH>Value</TH></TR></THead>
      <TBody>{page.items.map(row => <TR key={row.key} className="[&>td]:align-top">
        <TD align="right" className="tabular-nums">{String(row.sourceRow)}</TD>
        <TD>{row.change}</TD>
        {row.fields.length === 0 ? <TD className="truncate" title={row.value}>{row.value}</TD> : <TD><ChangedFields fields={row.fields} /></TD>}
      </TR>)}</TBody>
    </Table></div>
    <ListPager label={CHANGES_LABEL} page={{ ...page, goToPage }} />
  </>;
}

export function RerunComparison({ session }: { session: IntakeSessionWire }) {
  const stage = rerunStage(session);
  if (stage.kind === "none") return null;
  if (stage.kind === "not-compared") return <p className={cn(dsText.body, "text-[color:var(--ds-fg-muted)]")}>Not compared with earlier imports.</p>;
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
