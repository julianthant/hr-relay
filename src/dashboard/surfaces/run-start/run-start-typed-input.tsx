import type { RefObject, ReactNode } from "react";
import { CircleAlert, X } from "lucide-react";
import { startTransition, useId } from "react";
import { splitPeopleBatch } from "../../../models/workflow/ingress-parser.js";
import type { InputRunSurface, TypedDateControl, TypedInputDraft } from "../../../models/workflow/ingress.js";
import { cn } from "../../lib/class-names.js";
import { DateInput, IconButton, Textarea } from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunList, RunListRow, RunSection } from "../../ds/primitives/run-list.js";
import { RunChoice, RunSwitchRow } from "./run-launch-layout.js";
import { typedInputMode, typedInputDefaults } from "./run-start-typed-draft.js";
import { inputRunFieldLabel, type RunInputPreview } from "./run-start-input-preview.js";

const INPUT_NOTES: Readonly<Record<string, string>> = { "Lookup mode": "Search by ID or name, or match on details.", crmCheck: "Cross-check each person against CRM.", effectiveDate: "The day the change takes effect." };

type TypedDeclaration = NonNullable<InputRunSurface["typedInput"]>;
type TypedMode = ReturnType<typeof typedInputMode>;
type TypedValueChange = ((field: string, value: string | boolean) => void) | undefined;

function editableParserOf(surface: InputRunSurface, mode: TypedMode) {
  if (surface.typedInput === undefined) return surface.parser;
  return mode?.parser.kind === "entries" ? mode.parser.spec : undefined;
}

function entrySeparator(parser: ReturnType<typeof editableParserOf>, declaration: TypedDeclaration | undefined): string | undefined {
  if (parser?.split.kind !== "delimited") return "";
  const { delimiters } = parser.split;
  const tupleDelimiter = delimiters.find(delimiter => declaration?.modes.some(candidate => candidate.parser.kind === "name-tuple" && candidate.parser.delimiter === delimiter));
  return tupleDelimiter ?? (delimiters.includes("\n") ? "\n" : delimiters[0]);
}

function typedPlaceholder(surface: InputRunSurface, mode: TypedMode): string {
  return mode?.placeholder ?? (inputRunFieldLabel(surface.parser) === "Kuali ID" ? surface.placeholder.replaceAll("Kuali document numbers", "Kuali IDs") : surface.placeholder);
}

function LookupControls({ declaration, mode, values, locked, onValue }: {
  declaration: TypedDeclaration; mode: TypedMode; values: TypedInputDraft; locked: boolean; onValue: TypedValueChange;
}) {
  const switches = declaration.controls.filter(control => control.placement === "input" && control.modes.includes(mode?.value ?? "") && !("kind" in control));
  if (declaration.submitsMode === false && switches.length === 0) return null;
  return <RunList title="Lookup">
    {declaration.submitsMode !== false && <RunListRow title={declaration.modeLabel} description={INPUT_NOTES[declaration.modeLabel]}>
      <RunChoice locked={locked} label={declaration.modeLabel} value={mode?.value ?? ""}
        options={declaration.modes.map(candidate => ({ value: candidate.value, label: candidate.label }))}
        onChange={value => onValue?.(declaration.modeField, value)} />
    </RunListRow>}
    {switches.map(control =>
      <RunSwitchRow key={control.field} label={control.label} description={INPUT_NOTES[control.field]} locked={locked} checked={values[control.field] === true}
        onChange={value => onValue?.(control.field, value)} />)}
  </RunList>;
}

function DateControlRow({ control, errorBase, values, preview, locked, onValue }: {
  control: TypedDateControl; errorBase: string; values: TypedInputDraft; preview: RunInputPreview; locked: boolean; onValue: TypedValueChange;
}) {
  const problem = preview.dateProblems?.[control.field];
  const errorId = `${errorBase}-${control.field}`;
  return <RunListRow title={control.label} description={INPUT_NOTES[control.field]}>
    <div className="w-[var(--ds-w-body-control-standard)]"><DateInput className="w-full" disabled={locked} label={{ text: control.label, hidden: true }} required={control.required}
      value={typeof values[control.field] === "string" ? String(values[control.field]) : ""} onChange={next => onValue?.(control.field, next)}
      text={{ entry: true, ...(problem === undefined ? {} : { errorId }) }} />
      {problem !== undefined && <p id={errorId} role="alert" className="m-0 mt-1 text-caption text-ui-danger">{problem}</p>}</div>
  </RunListRow>;
}

function refusedEntry(preview: RunInputPreview, index: number): boolean {
  return preview.problem !== null && (preview.refusedIndexes === undefined || preview.refusedIndexes.includes(index));
}

function ParsedInput({ preview, editable, locked, onRemove, peopleBatch }: {
  preview: RunInputPreview; peopleBatch: boolean; editable: boolean; locked: boolean; onRemove: (index: number) => void;
}) {
  if (preview.entries.length === 0) return null;
  const count = peopleBatch ? splitPeopleBatch(preview.entries[0].sourceText).length : preview.entries.length;
  const summary = peopleBatch ? `${count} ${count === 1 ? "person" : "people"} · 1 batch` : `${count} ${count === 1 ? "run" : "runs"}`;
  return <RunList title="Parsed input" label="Parsed input" aside={summary}>
    {preview.entries.map(entry => <RunListRow key={entry.index} title={<span className={cn("font-mono", refusedEntry(preview, entry.index) && "text-ui-danger")}>{entry.sourceText}</span>}>
      {preview.problem !== null && preview.refusedIndexes?.includes(entry.index) === true && <span className="flex items-center gap-2 text-body text-ui-secondary"><CircleAlert aria-hidden className={`${dsIcon.md} text-ui-danger`} />Not valid</span>}
      {editable && <IconButton size="xs" label={`Remove ${entry.sourceText}`} disabled={locked} icon={<X aria-hidden className={dsIcon.md} />} onClick={() => onRemove(entry.index)} />}
    </RunListRow>)}
  </RunList>;
}

function dateControlsOf(declaration: TypedDeclaration | undefined, mode: TypedMode): TypedDateControl[] {
  return declaration?.controls.filter((control): control is TypedDateControl => control.placement === "input" && control.modes.includes(mode?.value ?? "") && "kind" in control) ?? [];
}

function inputLabelOf(surface: InputRunSurface, mode: TypedMode): string {
  if (surface.peopleBatch) return "Employee IDs or email addresses";
  return mode?.inputLabel ?? inputRunFieldLabel(surface.parser);
}

function typedSelection(surface: InputRunSurface, draft: TypedInputDraft) {
  const declaration = surface.typedInput;
  const values = declaration === undefined ? draft : { ...typedInputDefaults(declaration), ...draft };
  const mode = declaration === undefined ? undefined : typedInputMode(declaration, values);
  return { declaration, values, mode };
}

export function TypedInput({ surface, workflowId, text, onText, preview, inputRef, draft = {}, locked = false, onValue, rows }: {
  surface: InputRunSurface;
  workflowId: string;
  text: string;
  onText: (next: string) => void;
  preview: RunInputPreview;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  draft?: TypedInputDraft;
  locked?: boolean;
  onValue?: (field: string, value: string | boolean) => void;
  rows?: Readonly<{ input: ReactNode; ownNotice: boolean }> | undefined;
}) {
  const errorBase = useId();
  const inputError = preview.dateProblems === undefined ? preview.problem : null;
  const inputErrorId = inputError === null ? undefined : `${errorBase}-input`;
  const { declaration, values, mode } = typedSelection(surface, draft);
  const dates = dateControlsOf(declaration, mode);
  const editableParser = editableParserOf(surface, mode);
  const separator = entrySeparator(editableParser, declaration);
  const entryText = (entries: RunInputPreview["entries"]) => entries.map(entry => entry.sourceText).join(separator);
  const inputLabel = inputLabelOf(surface, mode);
  const normalize = () => {
    if (editableParser === undefined || preview.problem !== null) return;
    const normalized = entryText(preview.entries);
    if (normalized !== text) startTransition(() => onText(normalized));
  };
  const removeEntry = (index: number) => {
    onText(entryText(preview.entries.filter(candidate => candidate.index !== index)));
    inputRef?.current?.focus();
  };
  return <>
    {declaration && <>
      <LookupControls declaration={declaration} mode={mode} values={values} locked={locked} onValue={onValue} />
      {dates.length > 0 && <RunList title="Dates">
        {dates.map(control => <DateControlRow key={control.field} control={control} errorBase={errorBase} values={values} preview={preview} locked={locked} onValue={onValue} />)}
      </RunList>}
    </>}
    {rows === undefined
      ? <RunSection title="Input" description={surface.peopleBatch ? "Separate employee IDs or email addresses with commas, semicolons or new lines." : `${inputLabel}.`}>
        <Textarea key={workflowId} ref={inputRef} autoFocus rows={4} value={text} disabled={locked} aria-label={inputLabel}
          aria-invalid={inputErrorId !== undefined || undefined} aria-describedby={inputErrorId}
          placeholder={typedPlaceholder(surface, mode)} onChange={event => onText(event.target.value)} onBlur={normalize} />
        {inputError !== null && <p id={inputErrorId} role="alert" className="m-0 text-caption text-ui-danger">{inputError}</p>}
      </RunSection>
      : <>{rows.input}{preview.problem !== null && !rows.ownNotice && <FailureNotice sentence={preview.problem} />}</>}
    {rows === undefined && <ParsedInput preview={preview} peopleBatch={surface.peopleBatch === true} editable={editableParser !== undefined} locked={locked} onRemove={removeEntry} />}
  </>;
}
