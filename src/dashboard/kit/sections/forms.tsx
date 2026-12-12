import { useState } from "react";
import { ArrowUpDown, MoreHorizontal, Plus } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import {
  Button,
  Checkbox,
  DateInput,
  DateRangeInput,
  Disclosure,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  Field,
  FormGroup,
  BodySection,
  DsBodyScope,
  IconButton,
  Input,
  PathControl,
  Kbd,
  PanelToolbar,
  PageHeading,
  RadioGroup,
  RankedList,
  ResultRow,
  SearchInput,
  SecretField,
  ValueField,
  LockedValue,
  SectionLabel,
  Select,
  ChoicePicker,
  SegmentedChoice,
  Switch,
  Textarea,
  UnitField,
  dsIcon,
  dsText,
  type DsRankedItem,
} from "../../ds/ui.js";
import { Section } from "./section.js";

/* ----------------------------------------------------------------- Forms */

export function FormsSection() {
  const [checked, setChecked] = useState<boolean | "indeterminate">("indeterminate");
  const [mode, setMode] = useState<"dry" | "live">("dry");
  const [notify, setNotify] = useState(false);
  const [search, setSearch] = useState("");
  const [corrected, setCorrected] = useState("07/16/2026");
  const [proposed, setProposed] = useState("07/18/2026");
  const [date, setDate] = useState("2026-07-16");
  const [dateRange, setDateRange] = useState({ from: "2026-07-16", to: "2026-07-23" });
  const [timeout, setTimeout] = useState("45");
  const [keys, setKeys] = useState([
    { id: "ucpath-primary", label: "UCPath API", value: "sk_specimen_primary_428", role: "Primary" },
    { id: "ucpath-fallback", label: "UCPath backup", value: "sk_specimen_fallback_917", role: "Fallback" },
  ]);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const [launchControlsOpen, setLaunchControlsOpen] = useState(false);
  const [workbook, setWorkbook] = useState("none");
  const [browserMode, setBrowserMode] = useState<"headed" | "headless">("headed");
  const [launchDate, setLaunchDate] = useState("07/16/2026");
  const [priorities, setPriorities] = useState<DsRankedItem[]>([
    { id: "ucpath", label: "UCPath", description: "Primary connection", role: "Primary" },
    { id: "hrms", label: "Legacy HRMS", description: "Fallback connection", role: "Fallback" },
  ]);
  const [configuredModels, setConfiguredModels] = useState([
    { id: "model-primary", value: "specimen-model-primary" },
    { id: "model-fallback", value: "specimen-model-fallback" },
  ]);
  const selectedKey = keys.find((key) => key.id === pendingKey);

  return (
    <Section
      id="forms"
      title="Forms"
      note="Shared controls compose one body density, grouped fields, units, private values, results and ranked choices."
    >
      <DsBodyScope className="ds-body-stack flex flex-col">
        <PageHeading
          as="h2"
          title="Shared controls"
          description="Settings, records and search share the same field and result primitives."
          actions={(
            <Button
              variant="ghost"
              size="md"
              icon={<Plus aria-hidden className={dsIcon.sm} />}
              onClick={() => setKeys((current) => [...current, {
                id: `specimen-key-${current.length + 1}`,
                label: "New API key",
                value: "sk_specimen_new_611",
                role: "Fallback",
              }])}
            >
              Add key
            </Button>
          )}
        />

        <div className="flex flex-col gap-[var(--ds-space-base)]">
          <SectionLabel>Search: one look (the Settings search), as long as its container</SectionLabel>
          <SearchInput
            aria-label="Search form specimens"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onClear={() => setSearch("")}
            placeholder="Search people, files, trace ids…"
            shortcut={<Kbd>/</Kbd>}
          />
          <SectionLabel>Input and SecretField, 28px and 32px; the eye icon reveals</SectionLabel>
          <div className="flex flex-wrap items-start gap-[var(--ds-space-base)]">
            <div className="w-64"><Input aria-label="Name, 28px" placeholder="Name · 28px" /></div>
            <div className="w-64"><Input size="lg" aria-label="Name, 32px" placeholder="Name · 32px" /></div>
            <div className="w-64"><SecretField label="Password, 28px" defaultValue="relay-password" /></div>
            <div className="w-64"><SecretField size="lg" label="Password, 32px" defaultValue="relay-password" /></div>
          </div>
          <SectionLabel>Button, 28px and 32px</SectionLabel>
          <div className="flex flex-wrap items-center gap-[var(--ds-space-base)]">
            <Button variant="primary">Save · 28px</Button>
            <Button variant="primary" size="lg">Save · 32px</Button>
            <Button variant="secondary">Cancel · 28px</Button>
            <Button variant="secondary" size="lg">Cancel · 32px</Button>
            <IconButton label="More, 28px" icon={<MoreHorizontal aria-hidden className={dsIcon.md} />} />
            <IconButton label="More, 24px" size="xs" icon={<MoreHorizontal aria-hidden className={dsIcon.md} />} />
          </div>
        </div>

        <BodySection title="Connection settings">
          <FormGroup label="Connection settings">
            <Field label="Launch controls" orientation="horizontal">
              <Button variant="secondary" onClick={() => setLaunchControlsOpen(true)}>Open launch controls</Button>
              <Dialog open={launchControlsOpen} onOpenChange={setLaunchControlsOpen}>
                <DialogContent title="Launch controls">
                  <DialogBody className="flex flex-col gap-[var(--ds-space-cozy)]">
                    <ChoicePicker label="Workbook" value={workbook} options={[{ value: "none", label: "None" }, { value: "sample-roster", label: "Sample roster", description: "Fictional workbook" }]} onChange={setWorkbook} />
                    <SegmentedChoice label="Browser mode" value={browserMode} options={[{ value: "headed", label: "Headed" }, { value: "headless", label: "Headless" }]} onChange={setBrowserMode} />
                    <Field label="Last day worked"><DateInput label="Last day worked" value={launchDate} onChange={setLaunchDate} textEntry textDateFormat="MM/DD/YYYY" /></Field>
                  </DialogBody>
                  <DialogFooter><Button variant="secondary" onClick={() => setLaunchControlsOpen(false)}>Close controls</Button></DialogFooter>
                </DialogContent>
              </Dialog>
            </Field>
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
              <UnitField aria-label="Read timeout" type="number" min={1} value={timeout} onChange={(event) => setTimeout(event.target.value)} unit="seconds" />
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

        <BodySection title="API credentials">
          <FormGroup label="API credentials">
            {keys.filter((key) => key.role === "Primary").map((key) => (
              <Field key={key.id} label={key.label} description="Primary connection" orientation="horizontal" controlWidth="medium">
                <SecretField
                  label={`${key.label} key`}
                  value={key.value}
                  onChange={(event) => setKeys((current) => current.map((entry) => entry.id === key.id ? { ...entry, value: event.target.value } : entry))}
                  onRemove={() => setPendingKey(key.id)}
                />
              </Field>
            ))}
            {keys.some((key) => key.role === "Fallback") && (
              <Disclosure summary="Fallback keys" description="Secondary connections" meta={keys.filter((key) => key.role === "Fallback").length} variant="body" open={fallbackOpen} onOpenChange={setFallbackOpen}>
                <div className="flex min-w-0 flex-col gap-[var(--ds-space-snug)] pb-[var(--ds-space-base)]">
                  {keys.filter((key) => key.role === "Fallback").map((key) => (
                    <Field key={key.id} label={key.label} description="Fallback connection" orientation="horizontal">
                      <SecretField
                        label={`${key.label} key`}
                        value={key.value}
                        onChange={(event) => setKeys((current) => current.map((entry) => entry.id === key.id ? { ...entry, value: event.target.value } : entry))}
                        onRemove={() => setPendingKey(key.id)}
                      />
                    </Field>
                  ))}
                </div>
              </Disclosure>
            )}
          </FormGroup>
        </BodySection>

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

        <div className="flex flex-col gap-[var(--ds-space-tight)]">
          <span className={cn(dsText.meta, "font-medium text-[color:var(--ds-fg-secondary)]")}>Toolbar variant</span>
          <PanelToolbar label="Form actions" variant="body">
            <Button size="sm" variant="ghost">Filter</Button>
            <Select variant="toolbar" aria-label="Sort" defaultValue="attention" icon={<ArrowUpDown className={dsIcon.sm} />}>
              <option value="attention">Attention first</option>
              <option value="newest">Newest first</option>
            </Select>
            <Button size="sm" variant="ghost">Select</Button>
          </PanelToolbar>
        </div>
      </DsBodyScope>

      <Dialog open={pendingKey !== null} onOpenChange={(open) => { if (!open) setPendingKey(null); }}>
        <DialogContent
          size="sm"
          className="ds-body-overlay"
          title={`Remove ${selectedKey?.label ?? "API key"}?`}
          description="This key will no longer be available to use."
        >
          <DialogFooter>
            <Button variant="secondary" onClick={() => setPendingKey(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => {
              setKeys((current) => current.filter((key) => key.id !== pendingKey));
              setPendingKey(null);
            }}>Remove key</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Section>
  );
}
