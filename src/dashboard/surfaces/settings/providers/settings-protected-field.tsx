import { Field, Input, SecretField } from "../../../ds/ui.js";
import type { useEditableSettings } from "../editor/settings-editor-model.js";
import { formatSetting } from "../editor/settings-draft-model.js";
import { SavingMark } from "../editor/settings-controls.js";
import { UNIVERSITY_CREDENTIAL_LABELS } from "../editor/ui-settings-records-labels.js";

type Editor = ReturnType<typeof useEditableSettings>;
type Name = Parameters<Editor["protectedEditor"]["update"]>[0];
type Operation = Editor["protectedEditor"]["draft"][Name];
type Stored = Extract<Extract<Editor["editor"], { state: "loaded" }>["document"]["protectedSettings"], { state: "available" }>["entries"][Name] | undefined;

function fieldValue(name: Name, operation: Operation, stored: Stored): string {
  if (operation?.kind === "set") return operation.raw;
  if (operation?.kind === "clear" || stored === undefined || name !== "ucpathUserId") return "";
  return formatSetting(stored.value);
}

function CredentialInput({ name, label, value, disabled, identity, onChange }: { name: Name; label: string; value: string; disabled: boolean; identity: string; onChange: (next: string) => void }) {
  if (name === "ucpathUserId") {
    return <div className="ds-secret-field">
      <Input type="text" name={name} value={value} disabled={disabled} autoComplete="section-ucpath username" spellCheck={false} placeholder="Enter value"
        onChange={event => onChange(event.target.value)} />
    </div>;
  }
  return <SecretField label={label} identity={identity} value={value}
    name={name} autoComplete={name === "ucpathPassword" ? "section-ucpath new-password" : "off"} spellCheck={false} placeholder="Enter value"
    onChange={event => onChange(event.target.value)} />;
}

export function ProtectedSettingField({ editor, name, description, controlWidth = "medium", className, inDialog = false }: {
  editor: Editor;
  name: Name;
  description: string;
  controlWidth?: "medium" | "wide";
  className?: string;
  inDialog?: boolean;
}) {
  if (editor.editor.state !== "loaded") return null;
  const authority = editor.editor.document.protectedSettings;
  const row = authority.rows.find(candidate => candidate.name === name);
  if (row === undefined) throw new Error(`protected-setting-row-missing:${name}`);
  const credentials = editor.protectedEditor;
  const operation = credentials.draft[name];
  const stored = authority.state === "available" ? authority.entries[name] : undefined;
  const value = fieldValue(name, operation, stored);
  const disabled = credentials.locked || authority.state !== "available" || editor.readProblem !== undefined;
  const label = UNIVERSITY_CREDENTIAL_LABELS[name] ?? row.label;
  const field = <Field {...inDialog ? { "data-settings-path": `protected.${name}` } : {}} label={label} {...inDialog ? {} : { description }} error={credentials.errors[name]}
    orientation={inDialog ? "vertical" : "horizontal"} controlWidth={controlWidth} className={className}
    disabled={disabled}>
    <CredentialInput name={name} label={label} value={value} disabled={disabled} identity={`${name}:${stored?.valueId ?? "empty"}`} onChange={next => credentials.update(name, next, inDialog)} />
  </Field>;
  return inDialog ? field : <div data-settings-path={`protected.${name}`}>{field}<SavingMark editor={{ savingPaths: credentials.savingNames }} path={name} /></div>;
}
