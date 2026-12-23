import { useRef } from "react";
import { Button, ConfirmDialog, Input, ResultRow } from "../../../ds/ui.js";
import type { AssistantKeyEntry } from "./assistant-api-key-model.js";

function KeyField({ entry, disabled }: { entry: AssistantKeyEntry; disabled: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const submit = () => {
    const field = input.current, key = field?.value.trim() ?? "";
    if (field === null || key === "") return;
    field.value = "";
    entry.save(key);
  };
  return <>
    <div className="w-64 min-w-0">
      <Input ref={input} type="password" aria-label="API key" aria-invalid={entry.error !== undefined || undefined} autoComplete="new-password" spellCheck={false}
        autoFocus={entry.saved} disabled={disabled} onKeyDown={event => { if (event.key === "Enter") submit(); }} />
    </div>
    <Button variant="secondary" disabled={disabled} loading={entry.pending === "save"} onClick={submit}>Save</Button>
    {entry.saved && <Button variant="secondary" disabled={disabled} onClick={() => entry.enter(false)}>Cancel</Button>}
  </>;
}

export function AssistantKeyRow({ entry, readOnly }: { entry: AssistantKeyEntry; readOnly: boolean }) {
  const disabled = readOnly || entry.pending !== undefined;
  return <>
    <ResultRow label="API key" description={entry.error !== undefined && <span role="alert" className="text-[color:var(--ds-danger)]">{entry.error}</span>}
      value={<div className="flex min-w-0 max-w-full items-center justify-end gap-3">
        {entry.editing ? <KeyField entry={entry} disabled={disabled} /> : <>
          <span className="shrink-0">Saved</span>
          <Button variant="secondary" disabled={disabled} onClick={() => entry.enter(true)}>Replace</Button>
          <Button variant="secondary" data-destructive disabled={disabled} loading={entry.pending === "remove"} onClick={() => entry.setConfirming(true)}>Remove</Button>
        </>}
      </div>} />
    <ConfirmDialog open={!readOnly && entry.confirming} onOpenChange={entry.setConfirming} title="Remove API key?"
      description="The Assistant goes back to Subscription." confirmLabel="Remove" destructive onConfirm={entry.remove} />
  </>;
}
