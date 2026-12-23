import { FileSpreadsheet } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import {
  Badge,
  Banner,
  Button,
  Field,
  LockedValue,
  MetaLine,
  SectionLabel,
  Select,
} from "../../ds/ui.js";
import { dsIcon, dsMotion, dsText } from "../../ds/theme/tokens.js";
import { useDsEnterTransition } from "../../ds/primitives/enter-transition-model.js";
import { formatTime } from "../../lib/date-format.js";
import { cn } from "../../lib/class-names.js";
import { plural, pluralize } from "../shared/status/format.js";
import { headerCandidateOptionLabel, headerReasonSentence, INTAKE_STATE_LABEL, lockReason, sourceLabel } from "./intake-model.js";
import { IdentifierPopover } from "./manifest.js";

function Arriving({ children }: { children: ReactNode }) {
  const entering = useDsEnterTransition();
  return (
    <div
      {...entering}
      className={cn(
        dsMotion.enter,
        "data-[demo-enter=from]:translate-y-[calc(-1*var(--ds-travel-sm))] data-[demo-enter=from]:opacity-0",
      )}
    >
      {children}
    </div>
  );
}

type Selection = { sheet?: string; headerRowIndex?: number };

function SourceFileLine({ session }: Readonly<{ session: IntakeSessionWire }>) {
  return (
    <div className="flex flex-wrap items-center gap-[var(--ds-space-base)]">
      <FileSpreadsheet aria-hidden className={cn(dsIcon.lg, "text-[color:var(--ds-fg-muted)]")} />
      <span className="flex min-w-0 flex-col">
        <span className={cn(dsText.ui, "font-medium text-[color:var(--ds-fg)]")}>
          {sourceLabel(session)}
        </span>
        <MetaLine
          items={[
            `${plural(session.rowCount, "row")} read`,
            plural(session.columns.length, "column"),
            `Uploaded ${formatTime(session.createdAt)}`,
          ]}
        />
      </span>
      <IdentifierPopover label="Show file details" title="File details" facts={[{ key: "SHA-256", value: session.artifact.sha256 }]} />
      <span className="flex-1" />
      <Badge tone={session.state === "enqueued" ? "success" : "neutral"}>{INTAKE_STATE_LABEL[session.state]}</Badge>
    </div>
  );
}

function LayoutPickers({ session, locked, request }: Readonly<{ session: IntakeSessionWire; locked: string | undefined; request: (selection: Selection) => void }>) {
  const settled = session.headerRowIndex;
  const chosen = session.headerCandidates.find((candidate) => candidate.rowIndex === settled);
  const headerChoiceText = chosen === undefined ? "No header row chosen" : headerCandidateOptionLabel(chosen);
  return (
    <div className="flex flex-wrap items-end gap-[var(--ds-space-base)]">
      {session.sheets.length > 1 && (
        <Field label="Sheet" className="min-w-[var(--ds-w-session-card)]">
          {locked === undefined ? (
            <Select value={session.sheet} onChange={(event) => request({ sheet: event.currentTarget.value })}>
              {session.sheets.map((sheet) => (
                <option key={sheet} value={sheet}>
                  {sheet}
                </option>
              ))}
            </Select>
          ) : <LockedValue value={session.sheet} reason={locked} />}
        </Field>
      )}
      <Field
        label="Header row"
        description={headerReasonSentence(session.headerDiscoveryReason, settled)}
        className="min-w-[var(--ds-w-side-panel)]"
      >
        {locked === undefined ? (
          <Select
            value={settled === null ? "" : String(settled)}
            onChange={(event) => request({ headerRowIndex: Number(event.currentTarget.value) })}
          >
            {settled === null && <option value="">Pick the row that holds the headers</option>}
            {session.headerCandidates.map((candidate) => (
              <option key={candidate.rowIndex} value={String(candidate.rowIndex)}>
                {headerCandidateOptionLabel(candidate)}
              </option>
            ))}
          </Select>
        ) : <LockedValue value={headerChoiceText} reason={locked} />}
      </Field>
    </div>
  );
}

function DiscardBanner({ session, onKeep, onChange }: Readonly<{ session: IntakeSessionWire; onKeep: () => void; onChange: () => void }>) {
  return (
    <Arriving>
    <Banner
      tone="warning"
      title="Changing the layout discards the decisions made under the old one"
      action={
        <span className="flex gap-[var(--ds-space-tight)]">
          <Button size="sm" variant="link" onClick={onKeep}>
            Keep this layout
          </Button>
          <Button size="sm" variant="link" className="text-ui-danger" onClick={onChange}>
            Change it anyway
          </Button>
        </span>
      }
    >
      {`${String(session.bindings.length)} bound ${pluralize(session.bindings.length, "column")}, `
        + `${String(session.corrections.length)} ${pluralize(session.corrections.length, "correction")} and `
        + `${String(session.exclusions.length)} ${pluralize(session.exclusions.length, "exclusion")} `
        + "name rows and columns under the current header row, so re-reading the file drops them."}
    </Banner>
    </Arriving>
  );
}

export function SourceBand({
  session,
  busy,
  onInspect,
}: {
  session: IntakeSessionWire;
  busy: boolean;
  onInspect: (selection: Selection) => void;
}) {
  const [confirming, setConfirming] = useState<Selection | null>(null);
  const discards = session.bindings.length + session.corrections.length + session.exclusions.length;

  const request = (selection: Selection): void => {
    if (discards === 0) {
      onInspect(selection);
      return;
    }
    setConfirming(selection);
  };

  return (
    <section aria-label="Source file" className="flex flex-col gap-[var(--ds-space-base)]">
      <SectionLabel>Source file</SectionLabel>
      <SourceFileLine session={session} />
      <LayoutPickers session={session} locked={lockReason(session, busy)} request={request} />
      {confirming !== null && (
        <DiscardBanner
          session={session}
          onKeep={() => setConfirming(null)}
          onChange={() => {
            const selection = confirming;
            setConfirming(null);
            onInspect(selection);
          }}
        />
      )}
    </section>
  );
}
