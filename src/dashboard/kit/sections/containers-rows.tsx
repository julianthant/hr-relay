import { useState } from "react";
import { Camera, Inbox } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import {
  Button,
  CompareCard,
  CompareGrid,
  EmptyState,
  KeyValueList,
  Panel,
  PanelBase,
  PanelBody,
  PanelHeader,
  SectionLabel,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Well,
} from "../../ds/ui.js";
import { dsIcon, dsText } from "../../ds/theme/tokens.js";

export function PanelBaseRow() {
  return (
    <div className="flex flex-col gap-[var(--ds-space-snug)]">
      <SectionLabel>PanelBase aligns trailing controls along the row’s bottom edge</SectionLabel>
      <div className="grid grid-cols-3 gap-[var(--ds-space-cozy)]">
        {[
          { name: "Marisol Alvarez", sub: "On the input record", detail: "Read off the separation document." },
          {
            name: "Marisol Alvarez-Ruiz",
            sub: "Name match (proposed)",
            detail: "Resolved in UCPath on last name plus department, which is a different person than the document names.",
          },
          { name: "Typed by you", sub: "Manual entry", detail: "Not on any page." },
        ].map((c) => (
          <Panel variant="card" key={c.sub}>
            <PanelBody variant="card" grow className="flex flex-col gap-[var(--ds-space-hair)]">
              <SectionLabel>{c.sub}</SectionLabel>
              <span className={cn(dsText.ui, "font-semibold text-[color:var(--ds-fg)]")}>{c.name}</span>
              <span className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>{c.detail}</span>
              <PanelBase className="pt-[var(--ds-space-tight)]">
                <Button size="sm" variant="outline" icon={<Camera aria-hidden className={dsIcon.sm} />}>
                  See this candidate
                </Button>
              </PanelBase>
            </PanelBody>
          </Panel>
        ))}
      </div>
    </div>
  );
}

export function CompareRow() {
  return (
    <div className="flex flex-col gap-[var(--ds-space-snug)]">
      <SectionLabel>CompareGrid — cards read ACROSS: name with name, reason with reason</SectionLabel>
      <CompareGrid rows={4} min="14rem">
        {[
          { name: "Marisol Alvarez", sub: "On the input record", detail: "Read off the separation document." },
          {
            name: "Marisol Alvarez-Ruiz",
            sub: "Name match (proposed)",
            detail: "Resolved in UCPath on last name plus department, which is a different person than the document names.",
          },
          { name: "Typed by you", sub: "Manual entry", detail: "" },
        ].map((c) => (
          <CompareCard key={c.sub} rows={4}>
            <SectionLabel>{c.sub}</SectionLabel>
            <span className={cn(dsText.ui, "font-semibold text-[color:var(--ds-fg)]")}>{c.name}</span>
            <span className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>{c.detail}</span>
            <span className="flex flex-col justify-end pt-[var(--ds-space-tight)]">
              <Button size="sm" variant="outline" className="w-full" icon={<Camera aria-hidden className={dsIcon.sm} />}>
                See this candidate
              </Button>
            </span>
          </CompareCard>
        ))}
      </CompareGrid>
    </div>
  );
}

function RunDetailTabs() {
  const [tab, setTab] = useState("log");
  return (
    <Panel className="h-[260px]">
      <Tabs value={tab} onValueChange={setTab} className="min-h-0 flex-1">
        <TabList label="Run detail">
          <Tab value="log">Log</Tab>
          <Tab value="data" count={12}>
            Data
          </Tab>
          <Tab value="evidence" count={4}>
            Evidence
          </Tab>
          <Tab value="receipt" disabled>
            Receipt
          </Tab>
        </TabList>
        <TabPanel value="log" className="p-[var(--ds-space-cozy)]">
          <Well className={dsText.nums}>
            12:04:11 kuali → extracted 6 fields
            <br />
            12:04:18 ucpath → row found, EID 100844120
            <br />
            12:04:41 ucpath → submitting transaction…
          </Well>
        </TabPanel>
        <TabPanel value="data" className="p-[var(--ds-space-cozy)]">
          <KeyValueList
            items={[
              { key: "Department", value: "SDCMP · 000123" },
              { key: "Effective", value: "2026-08-01" },
              { key: "Timekeeper", value: "J. Hein" },
            ]}
          />
        </TabPanel>
        <TabPanel value="evidence" className="p-[var(--ds-space-cozy)]">
          <EmptyState
            icon={<Camera aria-hidden className="size-4" />}
            title="No screenshots captured yet"
            description="Evidence appears once the run reaches its first write step."
          />
        </TabPanel>
        <TabPanel value="receipt">
          <EmptyState title="Not available until the run is verified" />
        </TabPanel>
      </Tabs>
    </Panel>
  );
}

function EmptyStatePanel() {
  return (
    <Panel className="h-[260px]">
      <PanelHeader title="Empty states" />
      <PanelBody>
        <EmptyState
          icon={<Inbox aria-hidden className="size-4" />}
          title="Nothing needs you right now"
          description="Runs that stop at a gate land here. The rail badge turns amber when one arrives."
          action={
            <Button size="sm" variant="secondary">
              View all runs
            </Button>
          }
        />
      </PanelBody>
    </Panel>
  );
}

export function TabsAndEmptyRow() {
  return (
    <div className="grid grid-cols-2 gap-[var(--ds-space-cozy)]">
      <RunDetailTabs />
      <EmptyStatePanel />
    </div>
  );
}
