import { ChevronRight, Inbox, Settings, Users } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import {
  Badge,
  Chip,
  CountBadge,
  Kbd,
  NavRow,
  Panel,
  PanelBase,
  PanelBody,
  PanelHeader,
  ProgressBar,
  Separator,
  Skeleton,
  Spinner,
  TimelineSteps,
} from "../../ds/ui.js";
import { dsIcon, dsText } from "../../ds/theme/tokens.js";
import { Row, Section } from "./section.js";
import { SAMPLE_STEPS } from "./specimens.js";

/* --------------------------------------------------------------- Display */

export function DisplaySection() {
  return (
    <Section
      id="display"
      title="Display"
      note="Small parts that carry a value: counts, facts, progress and where a run is. Every number is tabular so a ticking value never reflows the row."
    >
      <Row label="Badges">
        <Badge>neutral</Badge>
        <Badge tone="info">delegated</Badge>
        <Badge tone="success">verified</Badge>
        <Badge tone="warning">gate</Badge>
        <Badge tone="danger">write parked</Badge>
        <Badge tone="attention">3 need you</Badge>
      </Row>
      <Row label="Counts">
        <CountBadge value={0} />
        <CountBadge value={12} />
        <CountBadge value={1240} />
        <CountBadge value={3} tone="attention" />
      </Row>
      <Row label="Chips">
        <Chip label="EID">100844120</Chip>
        <Chip label="file">oath-batch-07.pdf</Chip>
        <Chip tone="warning" label="rate">
          18.50 → 21.00
        </Chip>
        <Chip tone="danger" label="page">
          4 rejected
        </Chip>
        <Chip selected onSelect={() => undefined}>
          Needs you
        </Chip>
      </Row>
      <Row label="Chip, removable">
        <Chip onRemove={() => undefined}>Separations</Chip>
        <Chip tone="info" label="system" onRemove={() => undefined}>UCPath</Chip>
        <Chip tone="warning" onRemove={() => undefined}>Needs a password</Chip>
      </Row>
      <Row label="Kbd, a keycap">
        <Kbd>j</Kbd>
        <Kbd>k</Kbd>
        <Kbd>⌘K</Kbd>
        <Kbd>Esc</Kbd>
      </Row>
      <Row label="NavRow">
        <div className="flex w-[264px] flex-col gap-px rounded-[var(--ds-radius-md)] border border-[color:var(--ds-border)] bg-[var(--ds-surface-1)] p-[var(--ds-space-snug)]">
          <NavRow icon={<Inbox aria-hidden />} label="Separations" trailing={<Badge tone="success">2</Badge>} selected />
          <NavRow icon={<Users aria-hidden />} label="Emergency Contact" />
          <NavRow icon={<Settings aria-hidden />} label="Settings" href="?settings=general" trailing={<ChevronRight aria-hidden className={dsIcon.md} />} />
          <NavRow icon={<Inbox aria-hidden />} label="Not available yet" disabled />
        </div>
      </Row>
      <Row label="Loading">
        <Spinner />
        <span className="flex w-[220px] flex-col gap-[var(--ds-space-tight)]">
          <Skeleton className="w-1/2" />
          <Skeleton />
          <Skeleton className="w-3/4" />
        </span>
      </Row>

      <div className="grid grid-cols-2 gap-[var(--ds-space-cozy)]">
        <Panel variant="card">
          <PanelHeader variant="card">
            <span className={cn(dsText.title, "font-semibold")}>Progress</span>
          </PanelHeader>
          <PanelBody variant="card" grow className="flex flex-col gap-[var(--ds-space-cozy)]">
            <ProgressBar label="Records approved" value={64} showValue />
            <ProgressBar label="Pages verified" value={100} tone="success" showValue />
            <ProgressBar label="Retries used" value={80} tone="warning" showValue />
            <ProgressBar label="Failed writes" value={22} tone="danger" showValue />
            <ProgressBar label="Waiting on UCPath" />
            {/* Anchor caveats to the card base so taller neighbors cannot displace them. */}
            <PanelBase>
              <span className={cn(dsText.meta, "text-[color:var(--ds-fg-faint)]")}>
                The last bar is indeterminate — never fake a denominator you do not have.
              </span>
            </PanelBase>
          </PanelBody>
        </Panel>
        <Panel variant="card">
          <PanelHeader variant="card">
            <span className={cn(dsText.title, "font-semibold")}>Timeline</span>
          </PanelHeader>
          <PanelBody variant="card" grow className="flex flex-col gap-[var(--ds-space-cozy)]">
            <TimelineSteps steps={SAMPLE_STEPS} variant="compact" />
            <Separator />
            <TimelineSteps steps={SAMPLE_STEPS} variant="full" />
          </PanelBody>
        </Panel>
      </div>
    </Section>
  );
}
