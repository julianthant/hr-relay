import { RotateCcw } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import {
  Button,
  Chip,
  IconButton,
  Kbd,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PanelToolbar,
  SearchInput,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Table,
  TableStatus,
} from "../../ds/ui.js";
import { DS_STATUS } from "../../ds/primitives/status-model.js";
import { dsText } from "../../ds/theme/tokens.js";
import { Section } from "./section.js";
import { QUEUE_SAMPLE } from "./specimens.js";
import { AttentionCard, BannerStack, ChipRowSpecimen, ProvenanceWell } from "./containers-column.js";
import { CompareRow, PanelBaseRow, TabsAndEmptyRow } from "./containers-rows.js";

function QueuePanel() {
  return (
    <Panel className="h-[320px]">
      <PanelHeader
        title="Queue"
        subtitle="Separations · Sat, Jul 25"
        meta={<span className={dsText.nums}>18</span>}
        actions={<IconButton label="Refresh" size="sm" icon={<RotateCcw aria-hidden className="size-3.5" />} />}
      />
      <PanelToolbar label="Queue filters">
        <Chip selected onSelect={() => undefined}>
          All
        </Chip>
        <Chip onSelect={() => undefined}>Needs you</Chip>
        <Chip onSelect={() => undefined}>Failed</Chip>
        <span className="ml-auto w-[180px]">
          <SearchInput placeholder="Search rows…" shortcut={<Kbd>/</Kbd>} />
        </span>
      </PanelToolbar>
      <PanelBody>
        <Table label="Queued runs">
          <THead>
            <TR>
              <TH>Person</TH>
              <TH sort="descending" onSort={() => undefined}>
                Status
              </TH>
              <TH align="right">Elapsed</TH>
            </TR>
          </THead>
          <TBody>
            {QUEUE_SAMPLE.slice(0, 5).map((row, index) => (
              <TR key={row.trace} interactive selected={index === 0}>
                <TD className="text-[color:var(--ds-fg)]">{row.name}</TD>
                <TD>
                  <TableStatus status={row.status}>{DS_STATUS[row.status].label}</TableStatus>
                </TD>
                <TD align="right">{row.age}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </PanelBody>
      <PanelFooter>
        <span className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>5 of 18 shown</span>
        <Button size="sm" variant="ghost" className="ml-auto">
          Load more
        </Button>
      </PanelFooter>
    </Panel>
  );
}

export function ContainersSection() {
  return (
    <Section
      id="containers"
      title="Containers"
      note="Depth comes from surface plus a hairline, never from a shadow. The default Panel sits on the page. Its card variant can contain a Well. Anything with a shadow is floating."
    >
      <div className="grid grid-cols-2 gap-[var(--ds-space-cozy)]">
        <QueuePanel />
        <div className="flex flex-col gap-[var(--ds-space-cozy)]">
          <AttentionCard />
          <BannerStack />
          <ProvenanceWell />
          <ChipRowSpecimen />
        </div>
      </div>
      <PanelBaseRow />
      <CompareRow />
      <TabsAndEmptyRow />
    </Section>
  );
}
