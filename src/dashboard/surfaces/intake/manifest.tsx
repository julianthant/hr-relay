import { Info } from "lucide-react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import {
  Badge,
  Banner,
  Button,
  dsIcon,
  dsText,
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
import { cn } from "../../lib/utils.js";
import { abbreviated, manifestIdentifierFacts, manifestRowDetailFacts, manifestStage, type ManifestStageRow } from "./intake-stage-model.js";
import { useIntakeListPage, type IntakeListPageController } from "./intake-list-page-model.js";

/* ── manifest + rerun stages ─────────────────────────────────────────────── */

export function EvidencePager<T>({
  label,
  page,
}: {
  label: string;
  page: IntakeListPageController<T>;
}) {
  if (page.pageCount === 1) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-[var(--ds-space-tight)]">
      <span aria-live="polite" className={cn(dsText.meta, dsText.nums, "text-[color:var(--ds-fg-muted)]")}>
        {`Showing ${String(page.firstItem)}–${String(page.lastItem)} of ${String(page.totalItems)}`}
      </span>
      <div role="group" aria-label={`${label} pages`} className="flex gap-[var(--ds-space-tight)]">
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

function ManifestRows({ manifestId, rows }: { manifestId: string; rows: readonly ManifestStageRow[] }) {
  const page = useIntakeListPage(`manifest:${manifestId}:source-rows`, rows);
  return (
    <div className="flex min-w-0 flex-col gap-[var(--ds-space-tight)]">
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
            {page.items.map((row) => (
              <TR key={row.sourceRow}>
                <TD numeric align="right">{String(row.sourceRow)}</TD>
                <TD><Badge tone={row.tone}>{row.disposition}</Badge></TD>
                <TD numeric>{row.itemId === undefined ? "—" : abbreviated(row.itemId)}</TD>
                <TD numeric>{row.inputHash === undefined ? "—" : row.inputHash.slice(0, 10)}</TD>
                <TD className="max-w-[var(--ds-w-member-detail)]">
                  <div className="flex min-w-0 items-center gap-[var(--ds-space-tight)]">
                    <span className="min-w-0 flex-1 truncate" title={row.parsedInput}>{row.parsedInput}</span>
                    <IdentifierPopover
                      label={`Show full evidence for source row ${String(row.sourceRow)}`}
                      title={`Source row ${String(row.sourceRow)} evidence`}
                      facts={manifestRowDetailFacts(row)}
                    />
                  </div>
                </TD>
              </TR>
            ))}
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
        title="No manifest identity is available"
        description="This older intake session was created before manifest identities were reserved. No manifest is invented for it."
      />
    );
  }
  if (stage.kind === "reserved") {
    return (
      <section className="flex flex-col gap-[var(--ds-space-cozy)]">
        <Banner tone="info" title="Manifest identity reserved">
          This identity is reserved for this session. It is not a committed manifest, and no runs have been enqueued.
        </Banner>
        <div className="flex min-w-0 items-start gap-[var(--ds-space-snug)]">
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
    <section className="flex flex-col gap-[var(--ds-space-cozy)]">
      <Banner tone="success" title={`${String(stage.rows.filter((row) => row.disposition === "valid").length)} of ${String(stage.rows.length)} source rows will run`}>
        Every source row below has exactly one disposition. The counts are derived from those dispositions, never summed from the
        rejection history — a row that was rejected and then corrected is counted once, as valid.
      </Banner>
      <div className="flex min-w-0 items-start gap-[var(--ds-space-snug)]">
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

/** Full identifiers belong in accessible disclosure and must wrap rather than be clipped again. */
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
        <dl className="flex flex-col gap-[var(--ds-space-base)]">
          {facts.map((fact) => (
            <div key={fact.key} className="flex min-w-0 flex-col gap-[var(--ds-space-hair)]">
              <dt className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>{fact.key}</dt>
              <dd className={cn(dsText.body, dsText.nums, "min-w-0 break-words text-[color:var(--ds-fg)]")}>
                {fact.value}
              </dd>
            </div>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  );
}
