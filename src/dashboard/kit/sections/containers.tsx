import { useState } from "react";
import { Camera, Inbox, RotateCcw, Trash2 } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import {
  Banner,
  BulletList,
  Button,
  CompareCard,
  CompareGrid,
  Chip,
  ChipRow,
  Disclosure,
  MetaLine,
  Refusal,
  EmptyState,
  IconButton,
  Kbd,
  KeyValueList,
  Panel,
  PanelBase,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PanelToolbar,
  SearchInput,
  SectionLabel,
  StatusPill,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Tab,
  TabList,
  TabPanel,
  Table,
  Tabs,
  Well,
  dsIcon,
  dsText,
} from "../../ds/ui.js";
import { Section } from "./section.js";
import { QUEUE_SAMPLE } from "./specimens.js";

/* ------------------------------------------------------------ Containers */

/** five facts of five different widths — the case a bare `flex-wrap` gets wrong */
const CHIP_ROW_SPECIMEN: { label: string; value: string }[] = [
  { label: "wage", value: "$18.50/hr" },
  { label: "effective", value: "07/01" },
  { label: "dept", value: "000482" },
  { label: "txn", value: "TXN-0891245" },
  { label: "EID", value: "10084412" },
];

export function ContainersSection() {
  const [tab, setTab] = useState("log");
  return (
    <Section
      id="containers"
      title="Containers"
      note="Depth comes from surface plus a hairline, never from a shadow. The default Panel sits on the page. Its card variant can contain a Well. Anything with a shadow is floating."
    >
      <div className="grid grid-cols-2 gap-[var(--ds-space-cozy)]">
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
                      <StatusPill status={row.status} size="sm" />
                    </TD>
                    <TD align="right" numeric>
                      {row.age ?? "—"}
                    </TD>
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

        <div className="flex flex-col gap-[var(--ds-space-cozy)]">
          <Panel variant="card" tone="attention">
            <PanelHeader variant="card">
              <StatusPill status="waiting" age="12m" size="sm" />
              <span className={cn(dsText.ui, "ml-auto font-medium")}>Alvarez, Marisol</span>
            </PanelHeader>
            <PanelBody variant="card">
              <KeyValueList
                items={[
                  { key: "EID", value: "100844120" },
                  { key: "Trace", value: "se-140211-9f3a" },
                  { key: "Pay rate", value: "18.50 → 21.00", tone: "warning" },
                ]}
              />
            </PanelBody>
            <PanelFooter variant="card">
              <Button size="sm" variant="primary">
                Approve
              </Button>
              <Button size="sm" variant="secondary">
                Open
              </Button>
              <IconButton
                label="Delete"
                size="sm"
                variant="danger"
                className="ml-auto"
                icon={<Trash2 aria-hidden className="size-3.5" />}
              />
            </PanelFooter>
          </Panel>

          <Banner
            tone="danger"
            title="UCPath write parked"
            action={
              <Button size="sm" variant="dangerGhost">
                Resolve
              </Button>
            }
          >
            The transaction was submitted but the read-back did not confirm it. Nothing will be
            retried automatically — check UCPath and mark it present or absent.
          </Banner>
          <Banner tone="warning" title="OCR fell back to tier 2 on 3 pages">
            Handwritten SSNs on those pages were re-read by a weaker model. Verify them.
          </Banner>
          <Banner tone="info" title="Synthetic data">
            Nothing on this page touches a real system.
          </Banner>
          <Banner tone="success" title="12 records verified" />

          {/* Differentiate rule refusals from failures and retain the code explaining the refusal. */}
          <Refusal
            title="Nothing was enqueued — this form was built on a stale contract"
            code="workflow-version-conflict"
            outcome="nothing is enqueued"
            meta={["form built at v5", "server serves v6"]}
            action={
              <Button size="sm" variant="primary">
                Reload the form
              </Button>
            }
          >
            Separations changed behaviour after this modal opened. Starting on the old contract
            would run retired code against a live person.
          </Refusal>

          <Well className="flex flex-col gap-[var(--ds-space-snug)]">
            <SectionLabel>MetaLine — the provenance line</SectionLabel>
            <MetaLine
              items={["receipt rc-0884019", "generated 2:20 PM", "attempt 2", "filed by local-operator"]}
            />
            <MetaLine tone="faint" items={["se-142012-b410", "header row 4", "fingerprint 503172dd"]} />
            <SectionLabel>BulletList</SectionLabel>
            <BulletList
              items={[
                "Every run already on disk still opens, read-only.",
                "Nothing new can be enqueued until the volume is writable.",
              ]}
            />
            <SectionLabel>Disclosure</SectionLabel>
            <Disclosure summary="Closed workflow history">
              <p className={dsText.meta}>Earlier attempts remain available.</p>
            </Disclosure>
            <Disclosure summary="Open workflow history" defaultOpen>
              <p className={dsText.meta}>Earlier attempts remain available.</p>
            </Disclosure>
          </Well>

          {/* Shared tracks keep wrapped facts aligned as one block. */}
          <div className="flex flex-col gap-[var(--ds-space-snug)]">
            <SectionLabel>ChipRow — a wrapping row of peer facts</SectionLabel>
            <div className="flex flex-wrap gap-[var(--ds-space-tight)] opacity-60">
              {CHIP_ROW_SPECIMEN.map((c) => (
                <Chip key={c.label} label={c.label}>
                  {c.value}
                </Chip>
              ))}
            </div>
            <ChipRow>
              {CHIP_ROW_SPECIMEN.map((c) => (
                <Chip key={c.label} label={c.label} className="w-full">
                  {c.value}
                </Chip>
              ))}
            </ChipRow>
          </div>
        </div>
      </div>

      {/* Unequal text lengths must not move sibling actions off their shared baseline. */}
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

      {/* Shared row tracks reserve absent content so sibling comparisons remain aligned. */}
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

      <div className="grid grid-cols-2 gap-[var(--ds-space-cozy)]">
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
      </div>
    </Section>
  );
}
