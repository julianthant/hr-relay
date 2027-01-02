import { platformChord, shortcutLabel } from "../../../lib/keyboard.js";
import { useViewState } from "../../../app/navigation/view-route-model.js";
import { useRef, useState } from 'react';
import { Pencil, Search, Trash2, Undo2 } from 'lucide-react';
import { Button, EmptyState, FailureNotice, Dialog, DialogBody, DialogContent, DialogFooter, FormGroup, IconButton, Input, Kbd, PageHeading, ResultRow, SearchInput, Select } from '../../../ds/ui.js';
import { dsIcon } from '../../../ds/theme/tokens.js';
import { usePersonPreferences } from "../../../lib/person-preferences.js";
import type { SettingsSaveListener } from "../editor/settings-attempt-model.js";
import { activeKeys, DEFAULT_SHORTCUT_PREFERENCES, SEND_SHORTCUT_OPTIONS, SEND_SHORTCUT_TERMS, SHORTCUT_ACTIONS,
  useSaveShortcutPreferences, shortcutChord, ShortcutRefusedError, type ShortcutAction, type ShortcutPreferences } from './keyboard-preferences-model.js';

const sameChords = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((chord, position) => chord === right[position]);
const isActive = (active: ReadonlyMap<string, string>, chord: string) => active.get(platformChord(chord)) === chord;
const searchText = (chord: string) => `${platformChord(chord)} ${shortcutLabel(chord)}`;

interface ShortcutAnswer {
  readonly refuse: (message: string) => void;
  readonly showsConflict?: (latest: readonly string[]) => boolean;
}

function ShortcutField({ name, chord, saved, disabled, autoFocus, onChange }: {
  disabled: boolean; name: string; chord: string; saved: boolean; autoFocus: boolean;
  onChange: (chord: string) => void
}) {
  const active = activeKeys(usePersonPreferences().value.shortcuts);
  const inactive = saved && !isActive(active, chord);
  const field = useRef<HTMLInputElement>(null);
  return <div className="flex items-center gap-3">
    <Input ref={field} disabled={disabled} name="shortcutKeys" autoComplete="off" autoFocus={autoFocus} readOnly aria-label={name}
      value={inactive ? 'Inactive' : shortcutLabel(chord)} placeholder="Press shortcut…" onKeyDown={event => {
        if (disabled || event.key === 'Escape' || event.key === 'Tab') return;
        const pressed = shortcutChord(event.nativeEvent, active);
        if (!pressed) return;
        event.preventDefault();
        if (!event.repeat) onChange(pressed);
      }} />
    <IconButton size="sm" disabled={disabled || !chord} label={`Remove ${name}`} icon={<Trash2 className={dsIcon.sm} />} onClick={() => {
      field.current?.focus();
      onChange('');
    }} />
  </div>;
}

function ShortcutForm({ title, chords, readOnly, onSave, close }: {
  title: string; chords: readonly string[]; readOnly: boolean;
  onSave: (chords: readonly string[], answer: ShortcutAnswer) => Promise<void>; close: () => void;
}) {
  const notice = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [opened] = useState(chords);
  const [draft, setDraft] = useState<readonly string[]>(chords.length === 0 ? [''] : chords);
  const next = draft.filter(Boolean);
  const lostTo = (latest: readonly string[]) => !sameChords(opened, latest) && !sameChords(next, latest);
  const problem = !saving && lostTo(chords) ? "Shortcut changed in another window" : error;
  const submit = async () => {
    if (saving) return;
    setSaving(true);
    try { await onSave(next, { refuse: setError, showsConflict: latest => notice.current !== null && lostTo(latest) }); } finally { setSaving(false); }
  };
  return <>
    <DialogBody>
      <div ref={notice} className="h-11">{problem && <FailureNotice form="row" sentence={problem} />}</div>
      {draft.map((chord, index) => <ShortcutField key={index} name={`${title} shortcut ${index + 1}`} chord={chord} saved={chords.includes(chord)} disabled={saving} autoFocus={index === 0} onChange={pressed => {
        setDraft(draft.with(index, pressed));
        setError('');
      }} />)}
    </DialogBody>
    <DialogFooter>
      <Button variant="secondary" onClick={close}>Cancel</Button>
      <Button variant="primary" aria-disabled={saving || undefined} disabled={!saving && (readOnly || !!problem || sameChords(next, opened))} onClick={submit}>Save</Button>
    </DialogFooter>
  </>;
}

export function KeyboardSection({ onSaved }: { onSaved?: SettingsSaveListener }) {
  const person = usePersonPreferences();
  const preferences = person.value.shortcuts;
  const saveShortcutPreferences = useSaveShortcutPreferences();
  const [query, setQuery] = useViewState('keyboardQuery', '', 'replace');
  const [editing, setEditing] = useState<typeof SHORTCUT_ACTIONS[number] | null>(null);
  const [resetError, setResetError] = useState('');
  const pencil = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const readOnly = person.readOnlyReason !== undefined;
  const saving = person.state === 'saving';
  const active = activeKeys(preferences);
  const matches = (name: string, keys: readonly string[]) => [name, ...keys].join(' ').toLowerCase().includes(query.toLowerCase());
  const sendShown = matches(SEND_SHORTCUT_TERMS, SEND_SHORTCUT_OPTIONS.map(option => searchText(option.label)));
  const actions = SHORTCUT_ACTIONS.filter(action => matches(action.title,
    preferences.bindings[action.id].map(key => isActive(active, key) ? searchText(key) : 'Inactive')));
  const close = () => setEditing(null);
  const commit = async (value: ShortcutPreferences, action?: ShortcutAction, { refuse, showsConflict }: ShortcutAnswer = { refuse: setResetError }) => {
    refuse('');
    try {
      return await saveShortcutPreferences(value, action, showsConflict);
    } catch (caught) {
      if (!(caught instanceof ShortcutRefusedError)) throw caught;
      refuse(caught.sentence.includes("already assigned") ? "Shortcut already assigned" : caught.sentence.replace(/\.$/u, ""));
      return "refused" as const;
    }
  };
  const bind = (id: ShortcutAction, chords: readonly string[], answer?: ShortcutAnswer) =>
    commit({ ...preferences, bindings: { ...preferences.bindings, [id]: [...chords] } }, id, answer);
  const save = async ({ id, title }: typeof SHORTCUT_ACTIONS[number], chords: readonly string[], answer: ShortcutAnswer) => {
    const saved = await bind(id, chords, answer);
    if (saved !== true && saved !== "recovered") return;
    setEditing(current => current === editing ? null : current);
    if (saved === true) onSaved?.({ title: `Saved ${title} shortcut` });
  };
  const resetAll = async () => { if (await commit(DEFAULT_SHORTCUT_PREFERENCES) === true) onSaved?.({ title: 'Shortcuts reset to defaults' }); };
  return <section className="settings-compact-page settings-keyboard-page">
    <PageHeading title="Keyboard" actions={<Button variant="muted" disabled={readOnly} onClick={() => { void resetAll(); }}>Reset all to defaults</Button>} />
    <SearchInput ref={search} aria-label="Search shortcuts" placeholder="Search shortcuts" value={query} onChange={event => setQuery(event.target.value)} onClear={() => setQuery('')} />
    {resetError && <FailureNotice form="row" sentence={resetError} />}
    <FormGroup label="Keyboard bindings">
      {actions.map(action => {
        const chords = preferences.bindings[action.id];
        const defaults = DEFAULT_SHORTCUT_PREFERENCES.bindings[action.id];
        return <ResultRow key={action.id} label={action.title} controlWidth={chords.length > 1 ? "wide" : "standard"} value={<div className="flex items-center justify-end gap-3">
          {chords.length === 0 && <span className="text-ui-muted">Unassigned</span>}
          {chords.length > 0 && !sameChords(chords, defaults) && <IconButton size="sm" disabled={readOnly} label={`Reset ${action.title} shortcut`}
            icon={<Undo2 className={dsIcon.sm} />} onClick={() => bind(action.id, defaults)} />}
          {chords.map(chord => isActive(active, chord)
            ? <Kbd key={chord} className="shrink-0">{shortcutLabel(chord)}</Kbd>
            : <span key={chord} className="text-ui-muted">Inactive</span>)}
          <IconButton size="sm" disabled={readOnly} label={`Edit ${action.title} shortcut`} icon={<Pencil className={dsIcon.sm} />} onClick={event => {
            pencil.current = event.currentTarget;
            setEditing({ ...action });
          }} />
        </div>} />;
      })}
      {sendShown && <ResultRow label="Send shortcut" value={<Select aria-label="Send shortcut" value={person.value.sendShortcut} aria-busy={saving}
        disabled={readOnly || person.change === undefined || saving}
        onChange={event => { void person.change?.({ 'preferences.sendShortcut': { set: event.target.value } }).then(saved => { if (saved === true) onSaved?.({ title: 'Saved Send shortcut' }); }); }}>
        {SEND_SHORTCUT_OPTIONS.map(option => <option key={option.value} value={option.value}>{shortcutLabel(option.label)}</option>)}</Select>} />}
      <div role="status">{actions.length === 0 && !sendShown && <EmptyState icon={<Search aria-hidden />} title="No shortcuts found" />}</div>
    </FormGroup>
    {editing && <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent size="sm" className="settings-edit-dialog" title={`Edit ${editing.title} shortcut`} onCloseAutoFocus={event => {
        event.preventDefault();
        (pencil.current?.isConnected ? pencil.current : search.current)?.focus({ preventScroll: true });
      }}>
        <ShortcutForm title={editing.title} chords={preferences.bindings[editing.id]} readOnly={readOnly}
          onSave={(chords, answer) => save(editing, chords, answer)} close={close} />
      </DialogContent>
    </Dialog>}
  </section>;
}
