import { Info } from "lucide-react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  IconButton,
  KeyValueList,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../../ds/ui.js";
import { dsFg, dsGap, dsIcon, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { INTAKE_LAYOUT } from "./intake-model.js";
import { abbreviated, manifestIdentifierFacts, manifestRowDetailFacts, manifestStage, type ManifestStageRow } from "./intake-stage-model.js";
import { useIntakeListPage, type IntakeListPageController } from "./intake-list-page-model.js";

export function EvidencePager<T>({
  label,
  page,
}: {
  label: string;
  page: IntakeListPageController<T>;
}) {
  if (page.pageCount === 1) return null;
  return (
    <div className={cn("flex flex-wrap items-center justify-between", dsGap.tight)}>
      <span aria-live="polite" className={cn(dsText.meta, dsText.nums, dsFg.muted)}>
        {`Showing ${String(page.firstItem)}–${String(page.lastItem)} of ${String(page.totalItems)}`}
      </span>
      <div role="group" aria-label={`${label} pages`} className={cn("flex", dsGap.tight)}>
        <Button
          size="sm"
          variant="secondary"
          disabled={page.pageIndex === 0}
          onClick={() => page.goToPage(page.pageIndex - 1)}
        >
          Previous
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={page.pageIndex === page.pageCount - 1}
          onClick={() => page.goToPage(page.pageIndex + 1)}
        >
          Next
        </Button>
      </div>
    </div>
  );
}

function ManifestRow({ row }: { row: ManifestStageRow }) {
  return (
    <TR>
      <TD numeric align="right">{String(row.sourceRow)}</TD>
      <TD><Badge tone={row.tone}>{row.disposition}</Badge></TD>
      <TD numeric>{row.itemId === undefined ? "—" : abbreviated(row.itemId)}</TD>
      <TD numeric>{row.inputHash === undefined ? "—" : row.inputHash.slice(0, 10)}</TD>
      <TD className="max-w-[var(--ds-w-member-detail)]">
        <div className={cn(INTAKE_LAYOUT.row, dsGap.tight)}>
          <span className="min-w-0 flex-1 truncate" title={row.parsedInput}>{row.parsedInput}</span>
          <IdentifierPopover
            label={`Show full evidence for source row ${String(row.sourceRow)}`}
            title={`Source row ${String(row.sourceRow)} evidence`}
            facts={manifestRowDetailFacts(row)}
          />
        </div>
      </TD>
    </TR>
  );
}

function ManifestRows({ manifestId, rows }: { manifestId: string; rows: readonly ManifestStageRow[] }) {
  const page = useIntakeListPage(`manifest:${manifestId}:source-rows`, rows);
  return (
    <div className={cn("flex min-w-0 flex-col", dsGap.tight)}>
      <div className="max-w-full overflow-x-auto">
        <Table label="Source row dispositions">
          <THead>
            <TR>
              <TH align="right">Row</TH>
              <TH>Disposition</TH>
              <TH>Item</TH>
              <TH>Input hash</TH>
              <TH>Parsed input</TH>
            </TR>
          </THead>
          <TBody>
            {page.items.map((row) => <ManifestRow key={row.sourceRow} row={row} />)}
          </TBody>
        </Table>
      </div>
      <EvidencePager label="Source row dispositions" page={page} />
    </div>
  );
}

export function ManifestStageView({ session }: { session: IntakeSessionWire }) {
  const stage = manifestStage(session);
  if (stage.kind === "unavailable") {
    return (
      <EmptyState
        title="This older session cannot start runs"
        description="It was created before Relay saved run plans. Upload the file again to start a new session."
      />
    );
  }
  if (stage.kind === "reserved") {
    return (
      <section className={cn(INTAKE_LAYOUT.col, dsGap.cozy)}>
        <Banner tone="info" title="No runs started yet">
          Relay has set aside a plan ID for this session. Nothing runs until you confirm the plan and press Start.
        </Banner>
        <div className={cn(INTAKE_LAYOUT.start, dsGap.snug)}>
          <KeyValueList items={[{ key: "reserved plan id", value: stage.manifestId }]} className="min-w-0 flex-1" />
          <IdentifierPopover
            label="Show full reserved manifest identifier"
            title="Reserved manifest identifier"
            facts={manifestIdentifierFacts(session)}
          />
        </div>
      </section>
    );
  }
  return (
    <section className={cn(INTAKE_LAYOUT.col, dsGap.cozy)}>
      <Banner tone="success" title={`${String(stage.rows.filter((row) => row.disposition === "valid").length)} of ${String(stage.rows.length)} source rows will run`}>
        Each row below shows whether it runs, was rejected or was excluded. A rejected row you corrected counts once, as valid.
      </Banner>
      <div className={cn(INTAKE_LAYOUT.start, dsGap.snug)}>
        <KeyValueList items={stage.facts} className="min-w-0 flex-1" />
        <IdentifierPopover
          label="Show full manifest identifiers"
          title="Manifest identifiers"
          facts={manifestIdentifierFacts(session)}
        />
      </div>
      <ManifestRows manifestId={stage.manifestId} rows={stage.rows} />
    </section>
  );
}

export function IdentifierPopover({
  label,
  title,
  facts,
}: {
  label: string;
  title: string;
  facts: readonly { key: string; value: string }[];
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <IconButton
          size="xs"
          className="shrink-0"
          label={label}
          icon={<Info aria-hidden className={dsIcon.sm} />}
        />
      </PopoverTrigger>
      <PopoverContent title={title} width="lg" align="start">
        <dl className={cn(INTAKE_LAYOUT.col, dsGap.base)}>
          {facts.map((fact) => (
            <div key={fact.key} className={cn("flex min-w-0 flex-col", dsGap.hair)}>
              <dt className={cn(dsText.meta, dsFg.muted)}>{fact.key}</dt>
              <dd className={cn(dsText.body, dsText.nums, "min-w-0 break-words", dsFg.base)}>
                {fact.value}
              </dd>
            </div>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  );
}
