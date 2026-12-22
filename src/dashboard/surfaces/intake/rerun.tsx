import { useState } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import {
  Banner,
  Button,
  Chip,
  EmptyState,
  Field,
  Input,
  MetaLine,
  Notice,
  SectionLabel,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Well,
} from "../../ds/ui.js";
import { dsText } from "../../ds/theme/tokens.js";
import { formatTime } from "../../lib/date-format.js";
import { cn } from "../../lib/class-names.js";
import { plural, shortHash } from "../shared/status/format.js";
import { abbreviated } from "./intake-stage-model.js";
import { rerunIdentifierFacts, rerunMembershipDetailFacts, rerunStage, type RerunChangedInput, type RerunMembershipRow } from "./intake-rerun-model.js";
import { useIntakeListPage } from "./intake-list-page-model.js";
import { EvidencePager, IdentifierPopover } from "./manifest.js";

function RerunMembership({
  label,
  owner,
  rows,
}: {
  label: string;
  owner: string;
  rows: readonly RerunMembershipRow[];
}) {
  const page = useIntakeListPage(owner, rows);
  return (
    <Well className="flex flex-col gap-[var(--ds-space-tight)]">
      <SectionLabel>{label}</SectionLabel>
      {rows.length === 0 ? (
        <span className={cn(dsText.body, "text-[color:var(--ds-fg-faint)]")}>nothing</span>
      ) : page.items.map((row) => (
        <div key={row.itemId} className="flex min-w-0 items-center gap-[var(--ds-space-tight)]">
          <span className={cn(dsText.body, dsText.nums, "min-w-0 flex-1 break-all text-[color:var(--ds-fg-secondary)]")}>
            {abbreviated(row.itemId)} · input {abbreviated(row.inputHash)}
          </span>
          <IdentifierPopover
            label={`Show full membership evidence for item ${abbreviated(row.itemId)}`}
            title="Rerun membership evidence"
            facts={rerunMembershipDetailFacts(row)}
          />
        </div>
      ))}
      <EvidencePager label={label} page={page} />
    </Well>
  );
}

function ChangedInputRows({
  manifestId,
  rows,
}: {
  manifestId: string;
  rows: readonly RerunChangedInput[];
}) {
  const page = useIntakeListPage(`rerun:${manifestId}:changed-inputs`, rows);
  return (
    <div className="flex min-w-0 flex-col gap-[var(--ds-space-tight)]">
      <div className="max-w-full overflow-x-auto">
        <Table label="Changed input hashes">
          <THead>
            <TR><TH>Item</TH><TH>Previous input hash</TH><TH>Current input hash</TH><TH>Evidence</TH></TR>
          </THead>
          <TBody>
            {page.items.map((change) => (
              <TR key={change.itemId}>
                <TD numeric>{abbreviated(change.itemId)}</TD>
                <TD numeric>{abbreviated(change.beforeInputHash)}</TD>
                <TD numeric>{abbreviated(change.afterInputHash)}</TD>
                <TD>
                  <IdentifierPopover
                    label={`Show full changed input evidence for item ${abbreviated(change.itemId)}`}
                    title="Changed input evidence"
                    facts={[
                      { key: "item id", value: change.itemId },
                      { key: "previous input hash", value: change.beforeInputHash },
                      { key: "current input hash", value: change.afterInputHash },
                    ]}
                  />
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </div>
      <EvidencePager label="Changed input hashes" page={page} />
    </div>
  );
}

export function PriorImportComparison({ session, busy, onSelect }: { session: IntakeSessionWire; busy: boolean; onSelect: (id: string) => void }) {
  const [draft, setDraft] = useState("");
  if (session.state === "enqueued" || session.state === "discarded") return null;
  return <div className="mb-[var(--ds-space-cozy)] flex items-end gap-[var(--ds-space-base)]">
    <Field label="Earlier import manifest" className="min-w-0 flex-1"><Input value={draft} disabled={busy} onChange={event => setDraft(event.currentTarget.value)} /></Field>
    <Button variant="secondary" disabled={busy || draft.trim() === ""} onClick={() => onSelect(draft.trim())}>Compare import</Button>
  </div>;
}

export function RerunStageView({ session }: { session: IntakeSessionWire }) {
  const stage = rerunStage(session);
  if (stage.kind === "none") {
    return (
      <EmptyState
        title="No earlier import selected"
        description="Enter an earlier manifest identity to compare this plan. The files may differ; the workflow must match."
      />
    );
  }
  if (stage.kind === "same-plan") {
    return (
      <section className="flex flex-col gap-[var(--ds-space-cozy)]">
        <Notice sticky tone="warning" title="Plan already run" description="Rerunning repeats these rows." />
        <div className="flex min-w-0 items-center gap-[var(--ds-space-tight)]">
          <MetaLine items={[`manifest ${shortHash(stage.manifestId)}…`, `made ${formatTime(stage.createdAt)}`]} />
          <IdentifierPopover
            label="Show full prior manifest identifier"
            title="Prior manifest identifier"
            facts={rerunIdentifierFacts(stage)}
          />
        </div>
      </section>
    );
  }
  return (
    <section className="flex flex-col gap-[var(--ds-space-cozy)]">
      <Banner tone="info" title={`Compared with ${shortHash(stage.manifestId)}…, made ${formatTime(stage.createdAt)}`}>
        This plan differs from the selected earlier import. The changed file, mapping, schema and membership facts are below.
      </Banner>
      <div className="flex min-w-0 items-center gap-[var(--ds-space-tight)]">
        <MetaLine items={[`prior manifest ${shortHash(stage.manifestId)}…`, plural(stage.axes.length, "changed axis", "changed axes")]} />
        <IdentifierPopover
          label="Show full prior manifest and changed-axis hashes"
          title="Prior manifest and changed axes"
          facts={rerunIdentifierFacts(stage)}
        />
      </div>
      <div className="flex flex-wrap gap-[var(--ds-space-tight)]">
        {stage.axes.map((axis) => (
          <Chip key={axis.label} label={axis.label} tone="info">
            {`${shortHash(axis.was)}… → ${shortHash(axis.now)}…`}
          </Chip>
        ))}
        {stage.unchanged !== undefined && <Chip label="unchanged">{String(stage.unchanged)}</Chip>}
        <Chip label="added" tone={stage.added.length > 0 ? "info" : "neutral"}>{String(stage.added.length)}</Chip>
        <Chip label="removed" tone={stage.removed.length > 0 ? "warning" : "neutral"}>{String(stage.removed.length)}</Chip>
        <Chip label="mapping">{stage.mapping}</Chip>
        <Chip label="contract" tone={stage.contract === "changed" ? "warning" : "neutral"}>{stage.contract}</Chip>
        <Chip label="changed inputs" tone={stage.changedInputs.length > 0 ? "info" : "neutral"}>{String(stage.changedInputs.length)}</Chip>
      </div>
      <div className="grid grid-cols-2 gap-[var(--ds-space-cozy)]">
        <RerunMembership
          label={`In this plan, not in ${shortHash(stage.manifestId)}…`}
          owner={`rerun:${stage.manifestId}:added`}
          rows={stage.added}
        />
        <RerunMembership
          label={`In ${shortHash(stage.manifestId)}…, not here`}
          owner={`rerun:${stage.manifestId}:removed`}
          rows={stage.removed}
        />
      </div>
      {stage.changedInputs.length > 0 && <ChangedInputRows manifestId={stage.manifestId} rows={stage.changedInputs} />}
    </section>
  );
}
