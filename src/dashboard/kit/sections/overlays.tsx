import { useState } from "react";
import {
  Banner, Button, ConfirmDialog, Dialog, DialogBody, DialogContent, DialogFooter, Drawer, DrawerContent, Field, Input,
  KeyValueList, StatusPill, TimelineSteps, Tooltip, Well,
} from "../../ds/ui.js";
import { dsText } from "../../ds/theme/tokens.js";
import { useToasts } from "../../ds/primitives/toast-model.js";
import { Row, Section } from "./section.js";
import { SAMPLE_STEPS } from "./specimens.js";
import { ContextMenuSpecimen, KitMenus, KitRows, PopoverSpecimens, SearchSpecimen } from "./overlays-specimens.js";

type DialogSize = "sm" | "md" | "lg";

function ToastButtons() {
  const { toast } = useToasts();
  return (
    <>
    <Button
      size="sm"
      onClick={() => toast({ tone: "info", title: "Run queued", description: "se-140211-9f3a" })}
    >
      Info
    </Button>
    <Button size="sm" onClick={() => toast({ tone: "success", title: "12 records verified" })}>
      Success
    </Button>
    <Button
      size="sm"
      onClick={() =>
        toast({
          tone: "warning",
          title: "OCR fell back to tier 2",
          description: "3 pages need your eyes",
        })
      }
    >
      Warning
    </Button>
    <Button
      size="sm"
      variant="dangerGhost"
      onClick={() =>
        toast({
          tone: "danger",
          title: "Write parked",
          description: "UCPath did not confirm the read-back. This stays until you dismiss it.",
        })
      }
    >
      Danger
    </Button>
    </>
  );
}

function SizedDialog({ sized, setSized }: { sized: DialogSize | null; setSized: (size: DialogSize | null) => void }) {
  return (
    <Dialog open={sized !== null} onOpenChange={(open) => { if (!open) setSized(null); }}>
      <DialogContent size={sized ?? "md"} title={sized === "lg" ? "Start run" : "Add a note"} description={sized === "lg" ? "Separations · Workflow preview" : undefined}>
        <DialogBody className="flex flex-col gap-[var(--ds-space-cozy)]">
          <Field label="Note"><Input placeholder="Why this run was started" /></Field>
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={() => setSized(null)}>Cancel</Button>
          <Button variant="primary" onClick={() => setSized(null)}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ApproveDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Approve 12 records"
        description="They will be written to UCPath in one batch. Nothing is written until you confirm."
      >
        <DialogBody className="flex flex-col gap-[var(--ds-space-cozy)]">
          <Banner tone="warning" title="3 records came from a tier-2 OCR read">
            Verify the handwritten fields before approving.
          </Banner>
          <KeyValueList
            items={[
              { key: "Workflow", value: "Emergency Contact" },
              { key: "Source", value: "ec-batch-2026-07-25.pdf" },
              { key: "Records", value: "12" },
              { key: "Warnings", value: "3", tone: "warning" },
            ]}
          />
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => onOpenChange(false)}>
            Approve 12
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SpecimenDrawer({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent title="Alvarez, Marisol" description="se-140211-9f3a · Separations">
        <div className="flex min-h-0 flex-1 flex-col gap-[var(--ds-space-cozy)] overflow-y-auto p-[var(--ds-space-cozy)]">
          <StatusPill status="waiting" age="12m" />
          <TimelineSteps steps={SAMPLE_STEPS} variant="full" />
          <Well className={dsText.nums}>12:04:41 ucpath → awaiting your decision</Well>
        </div>
      </DrawerContent>
    </Drawer>
  );
}

export function OverlaysSection() {
  const [dialog, setDialog] = useState(false);
  const [sized, setSized] = useState<DialogSize | null>(null);
  const [danger, setDanger] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [drawer, setDrawer] = useState(false);

  return (
    <Section
      id="overlays"
      title="Overlays"
      note="Radix owns focus: focus moves in on open and returns to the trigger on close, Escape dismisses, the rest of the page is hidden from assistive tech. A danger toast never auto-dismisses."
    >
      <Row label="Dialog sizes">
        {(["sm", "md", "lg"] as const).map((size) => (
          <Button key={size} variant="secondary" onClick={() => setSized(size)}>
            {size} · {{ sm: 400, md: 560, lg: 880 }[size]}px
          </Button>
        ))}
      </Row>
      <Row label="Dialog">
        <Button variant="secondary" onClick={() => setDialog(true)}>
          Open dialog
        </Button>
        <Button variant="dangerGhost" onClick={() => setDanger(true)}>
          Open destructive dialog
        </Button>
        <Button variant="secondary" onClick={() => setConfirm(true)}>
          Open confirm dialog
        </Button>
        <Button variant="secondary" onClick={() => setDrawer(true)}>
          Open drawer
        </Button>
      </Row>
      <Row label="ContextMenu"><ContextMenuSpecimen /></Row>
      <Row label="Toast"><ToastButtons /></Row>
      <Row label="Tooltip">
        <Tooltip content="A hint, never the only place information lives.">
          <Button variant="ghost">Hover me</Button>
        </Tooltip>
      </Row>
      <Row label="Search"><SearchSpecimen /></Row>
      <Row label="Menus"><KitMenus /></Row>
      <Row label="Rows"><KitRows /></Row>
      <Row label="Popover"><PopoverSpecimens /></Row>

      <SizedDialog sized={sized} setSized={setSized} />
      <ApproveDialog open={dialog} onOpenChange={setDialog} />
      <ConfirmDialog open={danger} onOpenChange={setDanger} destructive title="Delete this spreadsheet?"
        description="Its saved versions and column mapping are removed."
        confirmLabel="Delete spreadsheet" onConfirm={() => setDanger(false)} />
      <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="Start a live run?"
        description="Relay will submit real transactions to UCPath for 3 people."
        confirmLabel="Start live run" onConfirm={() => setConfirm(false)} />
      <SpecimenDrawer open={drawer} onOpenChange={setDrawer} />
    </Section>
  );
}
