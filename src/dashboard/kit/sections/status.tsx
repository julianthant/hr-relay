import { TriangleAlert } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import {
  Panel,
  PanelFooter,
  PanelHeader,
  StatusDot,
  StatusPill,
  Tooltip,
} from "../../ds/ui.js";
import { dsFocus, dsIcon, dsText } from "../../ds/theme/tokens.js";
import { DS_STATUS, DS_STATUS_ORDER } from "../../ds/primitives/status-model.js";
import { Section } from "./section.js";
import { QUEUE_SAMPLE } from "./specimens.js";

/* ---------------------------------------------------------------- Status */

export function StatusSection() {
  const showCancelling = new URLSearchParams(window.location.search).get("status") === "cancelling";
  return (
    <Section
      id="status"
      title={showCancelling ? "Run statuses" : "The eight statuses"}
      note="Four separating channels per status: hue, emphasis tier, icon and label. Review and Failed are the loudest solids. Done is solid green — word only. Cancelled is the same solid pill in gray. Yellow Done carries a △ count chip beside it."
    >
      <div className="grid grid-cols-2 gap-[var(--ds-space-base)]">
        {DS_STATUS_ORDER.filter((status) => status !== "cancelling" || showCancelling).map((status) => (
          <div
            key={status}
            className="flex items-start gap-[var(--ds-space-cozy)] rounded-[var(--ds-radius-md)] border border-[color:var(--ds-border-subtle)] p-[var(--ds-space-base)]"
          >
            <span className="inline-flex items-center gap-[var(--ds-space-snug)]">
              <StatusPill status={status} age={status === "waiting" ? "12m" : undefined} />
              {status === "doneWarnings" && (
                <Tooltip content="Finished with warnings">
                  <span
                    tabIndex={0}
                    aria-label="Finished with warnings: 2"
                    className={cn(
                      "inline-flex h-[var(--ds-h-xs)] shrink-0 items-center gap-[var(--ds-space-tight)] rounded-[var(--ds-radius-sm)] border px-[var(--ds-space-snug)]",
                      "border-[color:var(--ds-status-done-warnings-border)] bg-[var(--ds-status-done-warnings-bg)] text-[color:var(--ds-status-done-warnings-fg)]",
                      dsFocus,
                      dsText.meta,
                      dsText.nums,
                      dsText.flush,
                    )}
                  >
                    <TriangleAlert aria-hidden className={dsIcon.sm} />
                    2
                  </span>
                </Tooltip>
              )}
            </span>
            <span className={cn(dsText.meta, "min-w-0 flex-1 text-[color:var(--ds-fg-muted)]")}>
              {DS_STATUS[status].meaning}
            </span>
            <span className={cn(dsText.micro, "shrink-0 uppercase text-[color:var(--ds-fg-faint)]")}>
              {DS_STATUS[status].tier}
            </span>
          </div>
        ))}
      </div>

      <Panel>
        <PanelHeader
          title="In a dense queue"
          subtitle="the only view that proves the mapping works"
          meta={<span className={dsText.nums}>8 rows</span>}
        />
        <div>
          {QUEUE_SAMPLE.map((row) => (
            <div
              key={row.trace}
              className="flex h-[var(--ds-h-row)] items-center gap-[var(--ds-space-base)] border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-cozy)] last:border-b-0"
            >
              <StatusDot status={row.status} />
              <span className={cn(dsText.ui, "min-w-0 flex-1 truncate")}>{row.name}</span>
              <span className={cn(dsText.meta, dsText.nums, "shrink-0 text-[color:var(--ds-fg-muted)]")}>
                {row.trace}
              </span>
              <StatusPill status={row.status} age={row.age} size="sm" />
            </div>
          ))}
        </div>
        <PanelFooter>
          <span className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>
            Scan it with your eyes half-closed: two blocks of light, everything else recedes.
          </span>
        </PanelFooter>
      </Panel>
    </Section>
  );
}
