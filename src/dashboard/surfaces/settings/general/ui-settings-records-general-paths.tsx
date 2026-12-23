import { DashboardAccessContext } from "../../../state/client-context-model.js";
import { Form } from "@heroui/react";
import { RotateCw, Trash2 } from "lucide-react";
import { dsIcon } from "../../../ds/theme/tokens.js";
import { SavingMark } from "../editor/settings-controls.js";
import { useContext,useRef,useState,type ReactNode } from "react";
import type { NativePathField } from "../../../../models/dashboard/native-path-picker.js";
import type { EditableSettingsLeafWire } from "../../../../models/dashboard/settings-editor.js";
import {
  BodySection, Button, DateInput, Dialog, DialogBody, DialogContent, DialogFooter, FailureNotice, Field, FormGroup, IconButton, Input, Notice, PageHeading, ResultRow, Select, Switch,
} from "../../../ds/ui.js";
import { useSettingsFormFocus } from "../editor/settings-autosave-model.js";
import { draftError,settingInput,type SettingsDraftOperation } from "../editor/settings-draft-model.js";
import type { useEditableSettings } from "../editor/settings-editor-model.js";
import { settingTitle } from "../settings-presentation.js";
import { SettingsSectionSkeleton } from "../settings-loading.js";
import type { DeleteAccountPresentation } from "./delete-account-model.js";
import { SettingsPathPicker } from "./settings-path-picker.js";
import { AssistantSettings } from "./hub-preferences.js";
import { GENERAL_RUN_GROUPS,type GeneralChoice } from "./general-groups-model.js";

type Editor = ReturnType<typeof useEditableSettings>;

function servedLeaf(editor: Editor, path: string): EditableSettingsLeafWire {
  const leaf = editor.leaves.find(candidate => candidate.path === path);
  if (leaf === undefined) throw new Error(`settings-required-leaf-missing:${path}`);
  return leaf;
}

function rawValue(leaf: EditableSettingsLeafWire, operation: SettingsDraftOperation | undefined): string {
  const raw = operation?.kind === "set" ? operation.raw : settingInput(leaf, operation?.kind === "clear" ? leaf.defaultValue ?? "" : leaf.effectiveValue);
  if (typeof raw !== "string") throw new Error(`settings-scalar-draft-invalid:${leaf.path}`);
  return raw;
}

function ScalarRow({ editor, leaf, wide = false, note }: { editor: Editor; leaf: EditableSettingsLeafWire; wide?: boolean; note?: string | null }) {
  const raw = rawValue(leaf, editor.draft[leaf.path]);
  const error = editor.errors[leaf.path];
  const title = settingTitle(leaf);
  const description = note ?? undefined;
  const erasing = useRef(false);
  const noteErasing = ({ key }: { key: string }) => { erasing.current = key === "Backspace" || key === "Delete"; };
  const finishDate = (value: string) => {
    if (draftError(leaf, { kind: "set", raw: value }) !== undefined) editor.reset(leaf.path);
    else if (value === raw) {
      editor.fieldLeft();
      editor.submit();
    } else editor.update(leaf.path, value, true);
  };
  if (leaf.input === "boolean") return <div data-settings-path={leaf.path} className="settings-compact-row">
    <Switch name={leaf.path} label={title} description={description} checked={raw === "true"} disabled={editor.locked} onCheckedChange={value => editor.update(leaf.path, String(value), true)} /><SavingMark editor={editor} path={leaf.path} />
  </div>;
  return <div data-settings-path={leaf.path} className="settings-compact-row" onKeyDownCapture={noteErasing} onKeyDown={event => {
    if (leaf.input !== "date" || editor.draft[leaf.path] === undefined || event.defaultPrevented || event.repeat
      || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "z"
      || (event.target instanceof HTMLElement && event.target.closest('[role="dialog"]'))) return;
    event.preventDefault(); editor.reset(leaf.path);
  }}>
    <Field orientation="horizontal" controlWidth={wide ? "wide" : "standard"} label={title} description={description} error={leaf.input === "date" ? undefined : error} disabled={editor.locked}>
      <div className="settings-compact-control">{leaf.input === "date"
        ? <DateInput name={leaf.path} label={{ text: title, hidden: true }} value={raw} onChange={value => editor.update(leaf.path, value, erasing.current && "when-left")} disabled={editor.locked}
          text={{ valueFormat: "us", onCommit: finishDate }} />
        : <Input type="text" name={leaf.path} autoComplete="off" value={raw} disabled={editor.locked} onChange={event => editor.update(leaf.path, event.target.value)} />}
      </div>
    </Field>
    <SavingMark editor={editor} path={leaf.path} />
  </div>;
}

function ChoiceRow({ editor, leaf, choices, note }: { editor: Editor; leaf: EditableSettingsLeafWire; choices: readonly GeneralChoice[]; note?: string | null }) {
  const raw = rawValue(leaf, editor.draft[leaf.path]);
  const title = settingTitle(leaf);
  return <div data-settings-path={leaf.path} className="settings-compact-row">
    <ResultRow label={title} description={note ?? undefined} value={<Select aria-label={title} value={raw} disabled={editor.locked} onChange={event => editor.update(leaf.path, event.target.value, true)}>
      {choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
    </Select>} />
    <SavingMark editor={editor} path={leaf.path} />
  </div>;
}

function PathRow({ editor, field }: { editor: Editor; field: NativePathField }) {
  const leaf = servedLeaf(editor, field);
  const raw = rawValue(leaf, editor.draft[field]);
  const title = settingTitle(leaf);
  return <div data-settings-path={field} className="settings-compact-row" onKeyDown={event => {
    if (editor.draft[field] === undefined || event.defaultPrevented || event.repeat || event.altKey || event.shiftKey
      || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "z"
      || (event.target instanceof HTMLElement && event.target.closest('[role="dialog"]'))) return;
    event.preventDefault(); editor.reset(field);
  }}>
    <Field orientation="horizontal" controlWidth="wide" label={title} error={editor.errors[field]} disabled={editor.locked}>
      <div className="settings-compact-control">
        <SettingsPathPicker field={field} label={title} value={raw} disabled={editor.locked} onSelected={path => editor.update(field, path)} />
      </div>
    </Field>
    <SavingMark editor={editor} path={field} />
  </div>;
}

function GeneralContent({ editor, year, appearance }: { editor: Editor; year: number; appearance?: ReactNode }) {
  const date = servedLeaf(editor, `annualDates.FY${String(year)}.jobEndDate`);
  return <BodySection title="App"><FormGroup label="App">
    <PathRow editor={editor} field="paths.downloadsDir" />
    <ScalarRow editor={editor} leaf={date} />
    {appearance}
  </FormGroup></BodySection>;
}

function RunGroups({ editor }: { editor: Editor }) {
  return <>{GENERAL_RUN_GROUPS.map(group => <BodySection key={group.title} title={group.title}><FormGroup label={group.title}>
    {group.rows.map(row => { const leaf = servedLeaf(editor, row.path); return row.choices === undefined
      ? <ScalarRow key={row.path} editor={editor} leaf={leaf} note={row.note} /> : <ChoiceRow key={row.path} editor={editor} leaf={leaf} choices={row.choices} note={row.note} />; })}
  </FormGroup></BodySection>)}</>;
}

export function CompactSettingsSection({ editor, appearance }: { editor: Editor; appearance?: ReactNode }) {
  return <section className="settings-compact-page">
    <PageHeading title="General" />
    <AssistantSettings />
    {editor.editor.state === "failed" && <FailureNotice sentence="Settings unavailable; reopen Settings to try again." />}
    {editor.editor.state === "loaded" ? <CompactSettingsForm editor={editor} appearance={appearance} />
      : editor.editor.state === "loading" && <SettingsSectionSkeleton section="general" contentOnly />}
  </section>;
}

function CompactSettingsForm({ editor, appearance }: { editor: Editor; appearance?: ReactNode }) {
  const settingsFocus = useSettingsFormFocus<HTMLFormElement>(editor.locked || editor.protectedEditor.locked, editor.onFieldBlur);
  if (editor.editor.state !== "loaded") throw new Error("settings-form-document-unavailable");
  const document = editor.editor.document;
  return <Form validationBehavior="aria" className="settings-compact-form" ref={settingsFocus} onSubmit={event => { event.preventDefault(); editor.submit(); }}>
      {document.runtimeStatus.state === "restart-required" && <Notice sticky tone="warning" title="Restart Relay to apply saved settings." />}
      {editor.readProblem !== undefined && <Notice sticky tone="warning" title="Current settings unavailable" description="Reopen Settings to refresh." />}
      <div className="ds-body-stack"><GeneralContent editor={editor} year={document.currentFiscalYear} appearance={appearance} /><RunGroups editor={editor} /></div>
    </Form>;
}

export function DeleteAccountControl({ presentation }: { presentation: DeleteAccountPresentation }) {
  const [confirming, setConfirming] = useState(false);
  const readOnly = useContext(DashboardAccessContext) !== "installed";
  if (readOnly && confirming) setConfirming(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const feedback = useRef<HTMLSpanElement>(null);
  const deleting = presentation.state === "deleting";
  const failed = presentation.state === "refused" || presentation.state === "uncertain";
  const note = failed ? presentation.message : deleting ? "Erasing Relay data…" : undefined;
  return <BodySection title="Local data"><FormGroup label="Account">
    <ResultRow label="Runs, history and settings" description={note === undefined ? undefined : <span role={failed ? "alert" : deleting ? "status" : undefined} aria-atomic="true"><span ref={feedback} tabIndex={-1}>{note}</span></span>}
      value={<span className="inline-flex items-center gap-2">
        {failed && <IconButton label="Reload" variant="ghost" size="sm" icon={<RotateCw aria-hidden className={dsIcon.sm} />} onClick={() => window.location.reload()} />}
        <IconButton ref={trigger} label={deleting ? "Erasing Relay data" : "Erase Relay data"} variant="ghost" size="sm" loading={deleting}
          disabled={readOnly || presentation.state !== "ready"} icon={<Trash2 aria-hidden className={dsIcon.sm} />} onClick={() => setConfirming(true)} />
      </span>} />
    <Dialog open={!readOnly && confirming && presentation.state === "ready"} onOpenChange={setConfirming}>
      <DialogContent title="Erase Relay data" size="sm"
        description="This permanently erases your local runs, history, settings, saved UCSD credentials and Duo keys. You can’t undo this."
        onOpenAutoFocus={event => {
          event.preventDefault();
          cancel.current?.focus();
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (document.activeElement === document.body) (feedback.current ?? trigger.current)?.focus();
        }}>
        <DialogBody><p>Devices stay registered in Duo.</p></DialogBody>
        <DialogFooter>
          <Button ref={cancel} variant="secondary" onClick={() => setConfirming(false)}>Cancel</Button>
          <Button variant="danger" onClick={() => { if (!readOnly && presentation.state === "ready") { setConfirming(false); presentation.onConfirm(); } }}>Erase Relay data</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </FormGroup></BodySection>;
}
