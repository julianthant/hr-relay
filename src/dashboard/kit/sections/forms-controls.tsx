import { useState } from "react";
import { cn } from "../../lib/class-names.js";
import {
  BodySection, Button, Checkbox, ChoicePicker, DateInput, DateRangeInput, Dialog, DialogBody, DialogContent,
  DialogFooter, Field, FormGroup, Input, LockedValue, PathControl, RadioGroup, RankedList, ResultRow,
  SectionLabel, SegmentedChoice, Select, Switch, Textarea, UnitField, ValueField,
  type DsRankedItem
} from "../../ds/ui.js";
import { dsText } from "../../ds/theme/tokens.js";

function LaunchControls() {
  const [launchControlsOpen, setLaunchControlsOpen] = useState(false);
  const [workbook, setWorkbook] = useState("none");
  const [browserMode, setBrowserMode] = useState<"headed" | "headless">("headed");
  const [launchDate, setLaunchDate] = useState("07/16/2026");
  return (
    <Field label="Launch controls" orientation="horizontal">
      <Button variant="secondary" onClick={() => setLaunchControlsOpen(true)}>Open launch controls</Button>
      <Dialog open={launchControlsOpen} onOpenChange={setLaunchControlsOpen}>
        <DialogContent title="Launch controls">
          <DialogBody className="flex flex-col gap-[var(--ds-space-cozy)]">
            <ChoicePicker label="Workbook" value={workbook} options={[{ value: "none", label: "None" }, { value: "sample-roster", label: "Sample roster", description: "Fictional workbook" }]} onChange={setWorkbook} />
            <SegmentedChoice label="Browser mode" value={browserMode} options={[{ value: "headed", label: "Headed" }, { value: "headless", label: "Headless" }]} onChange={setBrowserMode} />
            <Field label="Last day worked"><DateInput label="Last day worked" value={launchDate} onChange={setLaunchDate} text={{ entry: true }} /></Field>
          </DialogBody>
          <DialogFooter><Button variant="secondary" onClick={() => setLaunchControlsOpen(false)}>Close controls</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </Field>
  );
}

export function ConnectionSettings() {
  const [notify, setNotify] = useState(false);
  const [date, setDate] = useState("2026-07-16");
  const [dateRange, setDateRange] = useState({ from: "2026-07-16", to: "2026-07-23" });
  const [readTimeout, setReadTimeout] = useState("45");
  return (
    <BodySection title="Connection settings">
      <FormGroup label="Connection settings">
        <LaunchControls />
        <Field label="Employee ID" description="9 digits, no dashes" required orientation="horizontal">
          <Input placeholder="100844120" defaultValue="100844120" />
        </Field>
        <Field label="Employee ID" error="No UCPath record matches 10084412X." orientation="horizontal">
          <Input defaultValue="10084412X" />
        </Field>
        <Field label="Document folder" description="Files used by this workflow" orientation="horizontal" controlWidth="wide">
          <PathControl label="Document folder" value="/Users/example/Workflows/onboarding-documents" onChange={() => undefined} />
        </Field>
        <Field label="Read timeout" description="How long to wait for a response" orientation="horizontal">
          <UnitField aria-label="Read timeout" type="number" min={1} value={readTimeout} onChange={(event) => setReadTimeout(event.target.value)} unit="seconds" />
        </Field>
        <Field label="Workflow" hint="8 available" orientation="horizontal" controlWidth="wide">
          <Select defaultValue="specimen-separations">
            <option value="specimen-separations">Separations</option>
            <option value="specimen-onboarding">Onboarding</option>
            <option value="specimen-oath">Oath Signature</option>
          </Select>
        </Field>
        <Field label="Disabled" description="Locked while a run is in flight" disabled orientation="horizontal">
          <Input defaultValue="se-140211-9f3a" />
        </Field>
        <Switch
          checked={notify}
          onCheckedChange={setNotify}
          label="Desktop notifications"
          description="Applies immediately"
        />
        <Switch checked={false} onCheckedChange={() => undefined} label="Notifications off" />
        <Switch checked disabled onCheckedChange={() => undefined} label="Locked notification" description="Unavailable while a run is in flight" />
        <Field label="Note for the receipt" description="Why this run was started" orientation="horizontal">
          <Textarea rows={2} placeholder="Add a note…" />
        </Field>
        <Field label="Start date" orientation="horizontal"><DateInput label="Start date" value={date} onChange={setDate} className="w-64" /></Field>
        <Field label="Date range" orientation="horizontal"><DateRangeInput label="Choose specimen date range" value={dateRange} onChange={setDateRange} className="w-90" /></Field>
      </FormGroup>
    </BodySection>
  );
}

export function ProviderPriorities() {
  const [priorities, setPriorities] = useState<DsRankedItem[]>([
    { id: "ucpath", label: "UCPath", description: "Primary connection", role: "Primary" },
    { id: "hrms", label: "Legacy HRMS", description: "Fallback connection", role: "Fallback" },
  ]);
  const [configuredModels, setConfiguredModels] = useState([
    { id: "model-primary", value: "specimen-model-primary" },
    { id: "model-fallback", value: "specimen-model-fallback" },
  ]);
  return (
    <>
      <FormGroup label="Preflight result">
        <ResultRow
          label="Credential check"
          description="UCPath API responds"
          value={<span className="text-[color:var(--ds-success-fg)]">Ready</span>}
          evidence="Last checked today · synthetic specimen"
        />
      </FormGroup>

      <FormGroup label="Provider priority">
        <RankedList
          label="Provider priority"
          items={priorities}
          onReorder={setPriorities}
        />
      </FormGroup>

      <BodySection title="Configured model priority">
        <FormGroup label="Configured model priority">
          <RankedList
            label="Configured model priority"
            items={configuredModels.map((model, index) => ({
              id: model.id,
              label: model.value,
              role: index === 0 ? "Primary" : "Fallback",
            }))}
            onReorder={(ordered) => setConfiguredModels((current) => {
              const byId = new Map(current.map((model) => [model.id, model]));
              return ordered.map((item) => {
                const model = byId.get(item.id);
                if (model === undefined) throw new Error("kit-ranked-reorder-unknown-id");
                return model;
              });
            })}
          />
          <p className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>Configured model names can be reordered here.</p>
        </FormGroup>
      </BodySection>
    </>
  );
}

export function RecordedAndSelection() {
  const [checked, setChecked] = useState<boolean | "indeterminate">("indeterminate");
  const [mode, setMode] = useState<"dry" | "live">("dry");
  const [corrected, setCorrected] = useState("07/16/2026");
  const [proposed, setProposed] = useState("07/18/2026");
  return (
    <div className="grid min-w-0 grid-cols-1 items-start gap-[var(--ds-space-loose)] md:grid-cols-2">
      <FormGroup label="Recorded values">
        <div className="flex min-w-0 flex-col gap-[var(--ds-space-base)] py-[var(--ds-space-base)]">
          <SectionLabel>Correctable and locked</SectionLabel>
          <ValueField ariaLabel="Separation date — correctable" value={corrected} onChange={setCorrected} />
          <ValueField
            ariaLabel="Separation date — corrected, not yet saved"
            value={proposed}
            dirty
            onChange={setProposed}
          />
          <LockedValue value="Voluntary termination" reason="A write records what happened; it is not edited here." />
          <LockedValue value="never read back" tone="warning" reason="The outcome is unknown until resolved." />
        </div>
      </FormGroup>

      <FormGroup label="Selection controls">
        <div className="flex min-w-0 flex-col gap-[var(--ds-space-loose)] py-[var(--ds-space-base)]">
          <Checkbox
            checked={checked}
            onCheckedChange={(value) => setChecked(value)}
            label="Select all rows"
            description="Indeterminate when only some are checked"
          />
          <Checkbox defaultChecked label="Capture a screenshot at each write" />
          <Checkbox checked={false} disabled label="Auto-retry parked writes" description="Unavailable for a parked write" />
          <RadioGroup
            label="Run mode"
            name="kit-mode"
            value={mode}
            onValueChange={setMode}
            options={[
              { value: "dry", label: "Dry run", description: "No transaction is submitted" },
              { value: "live", label: "Live", description: "Files a real HR transaction" },
            ]}
          />
        </div>
      </FormGroup>
    </div>
  );
}
