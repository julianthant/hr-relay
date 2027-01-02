import { editing, nativeModifier, platformChord, shortcutLabel, windowsKeyboard } from "../../../lib/keyboard.js";
import { useContext } from "react";
import { NEUTRAL_PERSON_PREFERENCES, ShortcutPreferencesSchema, type ShortcutPreferences } from "../../../../models/config/person-preferences.js";
import { PersonPreferencesContext, usePersonPreferences, type PersonPreferencesPort } from "../../../lib/person-preferences.js";

export const SHORTCUT_ACTIONS = [
  { id: 'search', title: 'Search' },
  { id: 'start', title: 'Start run' },
  { id: 'next', title: 'Next run' },
  { id: 'previous', title: 'Previous run' },
  { id: 'attention', title: 'Next run needing you' },
  { id: 'assistant', title: 'Open assistant' },
] as const;
export type ShortcutAction = typeof SHORTCUT_ACTIONS[number]['id'];
export const SEND_SHORTCUT_OPTIONS = [{ value: 'enter', label: 'Enter' }, { value: 'mod-enter', label: 'Meta+Enter' }] as const;
export const SEND_SHORTCUT_TERMS = 'send shortcut';
export { type ShortcutPreferences } from "../../../../models/config/person-preferences.js";
export const DEFAULT_SHORTCUT_PREFERENCES = NEUTRAL_PERSON_PREFERENCES.shortcuts;
export class ShortcutRefusedError extends Error {
  constructor(readonly sentence: string) { super(sentence); this.name = "ShortcutRefusedError"; }
}
export function validateShortcutPreferences(value: unknown): ShortcutPreferences {
  const parsed = ShortcutPreferencesSchema.safeParse(value);
  if (!parsed.success) throw new ShortcutRefusedError(parsed.error.issues[0]?.message ?? "That shortcut isn't allowed.");
  return parsed.data;
}
export async function saveShortcutPreferences(value: ShortcutPreferences, port: PersonPreferencesPort, action?: ShortcutAction,
  showsConflict?: (latest: readonly string[]) => boolean): Promise<boolean | "recovered"> {
  if (action) {
    const keys = value.bindings[action];
    const validate = ({ shortcuts }: { shortcuts: ShortcutPreferences }) => {
      const next = validateShortcutPreferences({ ...shortcuts, bindings: { ...shortcuts.bindings, [action]: keys } });
      const added = keys.filter(key => !shortcuts.bindings[action].includes(key));
      resolveKeys(next, added);
    };
    validate(port.snapshot().value);
    return port.change({ [`preferences.shortcuts.bindings.${action}`]: { set: keys } }, validate,
      ({ shortcuts }) => showsConflict?.(shortcuts.bindings[action]) ?? false);
  }
  const validated = validateShortcutPreferences(value);
  const patch = { "preferences.shortcuts.numberMode": { set: validated.numberMode },
    ...Object.fromEntries(Object.entries(validated.bindings).map(([action, keys]) => [`preferences.shortcuts.bindings.${action}`, { set: [...keys] }])) };
  return port.change(patch);
}
export function useShortcutPreferences(): ShortcutPreferences { return usePersonPreferences().value.shortcuts; }
export function useSaveShortcutPreferences() {
  const port = useContext(PersonPreferencesContext);
  return (value: ShortcutPreferences, action?: ShortcutAction, showsConflict?: (latest: readonly string[]) => boolean): Promise<boolean | "recovered"> =>
    port === undefined ? Promise.resolve(false) : saveShortcutPreferences(value, port, action, showsConflict);
}

type Key = Parameters<typeof nativeModifier>[0] & Pick<KeyboardEvent, "key" | "shiftKey"> & Partial<Pick<KeyboardEvent, "target">>;

const browserKey = /^Ctrl\+(?:Alt\+.*|Shift\+(?:[bcdegijklmnoprstuvwy+]|Delete|Tab)|[defghijklmnopqrstuw0-9+=-]|Tab|PageUp|PageDown|F4|F6)$/u;
const systemKey = /^(?:Alt\+(?:F4|Home|ArrowLeft|ArrowRight|Tab| |[def]|Shift\+[bit])|(?:Shift\+)?F(?:[1-9]|1[0-2]))$/u;
const reserved = (chord: string) => windowsKeyboard() && (browserKey.test(chord) || systemKey.test(chord));

function resolveKeys({ bindings }: ShortcutPreferences, added: readonly string[] = []) {
  const active = new Map<string, string>();
  for (const saved of Object.values(bindings).flat()) {
    const key = platformChord(saved);
    if (reserved(key)) continue;
    const previous = active.get(key);
    if (previous && (added.includes(saved) || added.includes(previous))) throw new ShortcutRefusedError("Shortcut already assigned");
    if (!previous || key === saved) active.set(key, saved);
  }
  return active;
}

const windowsKeys = new WeakMap<ShortcutPreferences, ReadonlyMap<string, string>>();
const macKeys = new WeakMap<ShortcutPreferences, ReadonlyMap<string, string>>();

export function activeKeys(preferences: ShortcutPreferences) {
  const cache = windowsKeyboard() ? windowsKeys : macKeys;
  const existing = cache.get(preferences);
  if (existing) return existing;
  const active = resolveKeys(preferences);
  cache.set(preferences, active);
  return active;
}

export function shortcutHint(preferences: ShortcutPreferences, action: ShortcutAction) {
  const active = activeKeys(preferences);
  const key = preferences.bindings[action].find(saved => active.get(platformChord(saved)) === saved);
  return key && shortcutLabel(key, action === "start");
}

function eventChord(event: Key) {
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const shifted = event.shiftKey && (event.metaKey || event.ctrlKey || event.altKey || key.length !== 1 || /[a-z]/i.test(key));
  return [event.metaKey && 'Meta', event.ctrlKey && 'Ctrl', event.altKey && 'Alt', shifted && 'Shift', key].filter(Boolean).join('+');
}

export function shortcutChord(event: Key, active?: ReadonlyMap<string, string>): string | null {
  if (nativeModifier(event) || ['Meta', 'Control', 'Alt', 'AltGraph', 'Shift', 'Dead', 'Unidentified'].includes(event.key)) return null;
  const chord = eventChord(event);
  if (windowsKeyboard() && chord === "Ctrl+Shift+/" && !active?.has(chord)) return "Ctrl+/";
  return reserved(chord) ? null : chord;
}

const fieldKey = /^(?:Ctrl\+(?:Shift\+)?(?:[acvxyz]|Home|End|Arrow(?:Up|Down|Left|Right))|Home|End)$/u;

export function shortcutActionForEvent(event: Key, preferences: ShortcutPreferences): ShortcutAction | undefined {
  const active = activeKeys(preferences);
  const chord = shortcutChord(event, active);
  if (!chord || windowsKeyboard() && editing(event.target ?? null) && fieldKey.test(chord)) return undefined;
  const saved = active.get(chord);
  return saved ? SHORTCUT_ACTIONS.find(action => preferences.bindings[action.id].includes(saved))?.id : undefined;
}
