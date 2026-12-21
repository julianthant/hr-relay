import { Pencil } from "lucide-react";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import { Button, Dialog, DialogBody, DialogContent, DialogFooter, IconButton, ResultRow } from "../../../ds/ui.js";
import { DashboardAccessContext } from "../../../state/client-context-model.js";
import { dsIcon } from "../../../ds/theme/tokens.js";
import type { useEditableSettings } from "../editor/settings-editor-model.js";
import { formatSetting } from "../editor/settings-draft-model.js";
import { SavingMark } from "../editor/settings-controls.js";
import { ProtectedSettingField } from "./settings-protected-field.js";

type Editor = ReturnType<typeof useEditableSettings>;
type Name = Parameters<Editor["protectedEditor"]["update"]>[0];

type Stored = Extract<Extract<Editor["editor"], { state: "loaded" }>["document"]["protectedSettings"], { state: "available" }>["entries"][Name] | undefined;

function sameUsername(name: Name, stored: Stored, typed: string): boolean {
  return name === "ucpathUserId" && stored !== undefined && typed === formatSetting(stored.value);
}

function shownCredential(name: Name, stored: Stored, waiting: string | undefined): string {
  if (stored === undefined && waiting === undefined) return "Not set";
  return name === "ucpathUserId" ? waiting ?? formatSetting(stored?.value) : "••••••••";
}

function pendingUsername(name: Name, open: boolean, typed: string, pending: boolean): string | undefined {
  return name === "ucpathUserId" && !open && typed !== "" && pending ? typed : undefined;
}

function explicitSet(operation: Editor["protectedEditor"]["draft"][Name]): boolean {
  return operation?.kind === "set" && operation.explicit === true;
}

export function ProtectedPencilRow({ editor, name, label, description }: {
  editor: Editor; name: Name; label: string; description: string;
}) {
  const [open, setOpen] = useState(false);
  const readOnly = useContext(DashboardAccessContext) !== "installed";
  if (readOnly && open) setOpen(false);
  const pencil = useRef<HTMLButtonElement>(null);
  const credentials = editor.protectedEditor;
  const { setExplicitSave } = credentials;
  const operation = credentials.draft[name];
  const explicitDraft = explicitSet(operation);
  const discardExplicit = useEffectEvent(() => credentials.reset(name));
  useEffect(() => {
    if (readOnly && explicitDraft) discardExplicit();
    if (!open || readOnly) return;
    setExplicitSave(true);
    return () => setExplicitSave(false);
  }, [open, readOnly, explicitDraft, credentials.save.state, credentials.savingNames.length, setExplicitSave]);
  if (editor.editor.state !== "loaded") return null;
  const authority = editor.editor.document.protectedSettings;
  const stored = authority.state === "available" ? authority.entries[name] : undefined;
  const disabled = readOnly || credentials.locked || authority.state !== "available" || editor.readProblem !== undefined;
  const typed = operation?.kind === "set" ? operation.raw.trim() : "";
  const changed = typed !== "" && !sameUsername(name, stored, typed);
  const waiting = pendingUsername(name, open, typed, credentials.deferredField === name || credentials.savingNames.includes(name));
  const shown = shownCredential(name, stored, waiting);
  const close = (): void => { credentials.reset(name); setOpen(false); };
  return <div data-settings-path={`protected.${name}`}>
    <ResultRow label={label} value={<span className="inline-flex items-center justify-end gap-3">
      <span className="text-ui-primary">{shown}</span>
      <IconButton ref={pencil} type="button" label={`Edit ${label}`} variant="ghost" size="sm" disabled={disabled} icon={<Pencil aria-hidden className={dsIcon.sm} />} onClick={() => setOpen(true)} />
    </span>} />
    <Dialog open={!readOnly && open} onOpenChange={next => { if (!next) close(); }}>
      <DialogContent size="sm" className="settings-edit-dialog" title={`Edit ${label}`} onCloseAutoFocus={event => { event.preventDefault(); pencil.current?.focus({ preventScroll: true }); }}>
        <DialogBody><ProtectedSettingField editor={editor} name={name} description={description} inDialog /></DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={close}>Cancel</Button>
          <Button variant="primary" disabled={disabled || !changed || credentials.errors[name] !== undefined} onClick={() => {
            credentials.submit(name);
            setOpen(false);
          }}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <SavingMark editor={{ savingPaths: credentials.savingNames }} path={name} />
  </div>;
}
