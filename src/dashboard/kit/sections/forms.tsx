import { useState, type Dispatch, type SetStateAction } from "react";
import { ArrowUpDown, MoreHorizontal, Plus } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import {
  BodySection,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  Disclosure,
  DsBodyScope,
  Field,
  FormGroup,
  IconButton,
  Input,
  Kbd,
  PageHeading,
  PanelToolbar,
  SearchInput,
  SecretField,
  SectionLabel,
  Select,
} from "../../ds/ui.js";
import { dsIcon, dsText } from "../../ds/theme/tokens.js";
import { Section } from "./section.js";
import { ConnectionSettings, ProviderPriorities, RecordedAndSelection } from "./forms-controls.js";

interface SpecimenKey {
  id: string;
  label: string;
  value: string;
  role: string;
}

type SetKeys = Dispatch<SetStateAction<SpecimenKey[]>>;

function SharedControls() {
  const [search, setSearch] = useState("");
  return (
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
  );
}

function KeyField({ entry, description, controlWidth, setKeys, onRemove }: {
  entry: SpecimenKey;
  description: string;
  controlWidth?: "medium";
  setKeys: SetKeys;
  onRemove: (id: string) => void;
}) {
  return (
    <Field label={entry.label} description={description} orientation="horizontal" controlWidth={controlWidth}>
      <SecretField
        label={`${entry.label} key`}
        value={entry.value}
        onChange={(event) => setKeys((current) => current.map((item) => item.id === entry.id ? { ...item, value: event.target.value } : item))}
        onRemove={() => onRemove(entry.id)}
      />
    </Field>
  );
}

function ApiCredentials({ keys, setKeys, onRemove }: { keys: SpecimenKey[]; setKeys: SetKeys; onRemove: (id: string) => void }) {
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const fallback = keys.filter((key) => key.role === "Fallback");
  return (
    <BodySection title="API credentials">
      <FormGroup label="API credentials">
        {keys.filter((key) => key.role === "Primary").map((key) => (
          <KeyField key={key.id} entry={key} description="Primary connection" controlWidth="medium" setKeys={setKeys} onRemove={onRemove} />
        ))}
        {fallback.length > 0 && (
          <Disclosure summary="Fallback keys" description="Secondary connections" meta={fallback.length} variant="body" open={fallbackOpen} onOpenChange={setFallbackOpen}>
            <div className="flex min-w-0 flex-col gap-[var(--ds-space-snug)] pb-[var(--ds-space-base)]">
              {fallback.map((key) => <KeyField key={key.id} entry={key} description="Fallback connection" setKeys={setKeys} onRemove={onRemove} />)}
            </div>
          </Disclosure>
        )}
      </FormGroup>
    </BodySection>
  );
}

function ToolbarVariant() {
  return (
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
  );
}

export function FormsSection() {
  const [keys, setKeys] = useState<SpecimenKey[]>([
    { id: "ucpath-primary", label: "UCPath API", value: "sk_specimen_primary_428", role: "Primary" },
    { id: "ucpath-fallback", label: "UCPath backup", value: "sk_specimen_fallback_917", role: "Fallback" },
  ]);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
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
        <SharedControls />
        <ConnectionSettings />
        <ApiCredentials keys={keys} setKeys={setKeys} onRemove={setPendingKey} />
        <ProviderPriorities />
        <RecordedAndSelection />
        <ToolbarVariant />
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
