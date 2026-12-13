import { Trash2 } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import {
  Banner,
  BulletList,
  Button,
  Chip,
  ChipRow,
  Disclosure,
  IconButton,
  KeyValueList,
  MetaLine,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  Refusal,
  SectionLabel,
  StatusPill,
  Well,
} from "../../ds/ui.js";
import { dsText } from "../../ds/theme/tokens.js";

const CHIP_ROW_SPECIMEN: { label: string; value: string }[] = [
  { label: "wage", value: "$18.50/hr" },
  { label: "effective", value: "07/01" },
  { label: "dept", value: "000482" },
  { label: "txn", value: "TXN-0891245" },
  { label: "EID", value: "10084412" },
];

export function AttentionCard() {
  return (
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
  );
}

export function BannerStack() {
  return (
    <>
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
    </>
  );
}

export function ProvenanceWell() {
  return (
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
  );
}

export function ChipRowSpecimen() {
  return (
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
  );
}
