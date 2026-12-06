import { Checkbox, DateInput, Field, Input, Select, Textarea } from "../../ds/ui.js";
import type { StepOmissionForm } from "../../../models/workflow/step-omission.js";
import type { StepOmissionDraft, StepOmissionFactDraft } from "./run-start-model.js";

/** Use declared field controls and schema refusals; do not invent another validation vocabulary. */
export function StepOmissionFactsForm({
  step,
  form,
  draft,
  errors,
  onChange,
  copied,
  disabled = false,
}: {
  step: string;
  form: StepOmissionForm;
  draft: StepOmissionDraft;
  /** field key → the refusal to draw; a key absent from it draws its help line */
  errors: Readonly<Record<string, string>>;
  onChange: (fieldKey: string, next: StepOmissionFactDraft) => void;
  /** The run is starting; nothing in the form changes. */
  disabled?: boolean;
  /** Field keys still holding a value copied unedited from the earlier run. */
  copied?: ReadonlySet<string>;
}) {
  if (form.fields.length === 0) return null;
  return (
    <fieldset className="grid min-w-0 grid-cols-1 gap-[var(--ds-space-cozy)] @md:grid-cols-2">
      {/* The legend names the group, so a screen reader landing inside it knows which step these boxes belong to. */}
      <legend className="sr-only">{`Manual values for ${step}`}</legend>
      {form.fields.map((field) => {
        const value = draft[field.key];
        const error = errors[field.key] ?? null;
        const help = field.help;
        const savedControl = copied?.has(field.key) === true ? <p className="mt-1 text-caption text-ui-muted">From the earlier run</p> : null;
        if (field.kind === "boolean") {
          return (
            <div key={field.key}>
            <Checkbox
              checked={value === true}
              disabled={disabled}
              onCheckedChange={(next) => onChange(field.key, next === true)}
              label={field.label}
              {...(help === undefined ? {} : { description: help })}
            />
            {savedControl}
            </div>
          );
        }
        const text = typeof value === "string" ? value : "";
        const commonField = {
          label: field.label,
          ...(help === undefined ? {} : { description: help }),
          error,
          disabled,
        };
        if (field.kind === "enum") {
          return (
            <Field key={field.key} {...commonField}>
              <Select
                value={text}
                onChange={(event) => onChange(field.key, event.target.value)}
              >
                {/* Do not preselect asserted facts; real-person answers require an explicit operator choice. */}
                <option value="">Choose a value…</option>
                {field.values.map((option) => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </Select>
              {savedControl}
            </Field>
          );
        }
        if (field.kind === "text-list") {
          return (
            <Field key={field.key} {...commonField} hint="One per line">
              <Textarea
                rows={3}
                value={text}
                onChange={(event) => onChange(field.key, event.target.value)}
              />
              {savedControl}
            </Field>
          );
        }
        return (
          <Field key={field.key} {...commonField}>
            {field.kind === "us-date" || field.kind === "iso-date" ? <DateInput label={field.label} textEntry textDateFormat="MM/DD/YYYY" value={text} disabled={disabled} onChange={next => onChange(field.key, next)} /> : <Input
              value={text}
              {...(field.kind === "eid" ? { placeholder: "12345678", inputMode: "numeric" as const } : {})}
              {...(field.kind === "integer" ? { inputMode: "numeric" as const } : {})}
              onChange={(event) => onChange(field.key, event.target.value)}
            />}
            {savedControl}
          </Field>
        );
      })}
    </fieldset>
  );
}
