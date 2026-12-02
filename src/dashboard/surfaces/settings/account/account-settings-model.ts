import { useState } from "react";
import { operatorFailureSentence, type ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";

export type Save = (currentPassword: string, next: string) => Promise<ErrorCatalogCode | undefined>;

/** Runs a save that keeps the dialog open on a refusal; the refused code lands under the current-password field or the new value. */
export function useSavedDialog(close: () => void, onSave: Save) {
  const [refused, setRefused] = useState<ErrorCatalogCode | undefined>();
  const [saving, setSaving] = useState(false);
  const run = async (current: string, next: string): Promise<void> => {
    setSaving(true);
    const code = await onSave(current, next);
    if (code === undefined) { close(); return; }
    setSaving(false);
    setRefused(code);
  };
  const sentence = refused === undefined ? undefined : operatorFailureSentence(refused);
  return { run, saving, clear: () => setRefused(undefined), onCurrent: refused === "PROFILE_CURRENT_PASSWORD_REFUSED" ? sentence : undefined, onNew: refused === undefined || refused === "PROFILE_CURRENT_PASSWORD_REFUSED" ? undefined : sentence };
}
