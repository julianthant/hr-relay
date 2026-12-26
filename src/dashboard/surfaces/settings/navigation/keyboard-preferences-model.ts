import { editing, nativeModifier, platformChord, windowsKeyboard } from "../../../lib/keyboard.js";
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
  const chords = Object.values(parsed.data.bindings).flat().map(platformChord);
  if (new Set(chords).size !== chords.length) throw new ShortcutRefusedError("Shortcut already assigned");
  return parsed.data;
}
export async function saveShortcutPreferences(value: ShortcutPreferences, port: PersonPreferencesPort, action?: ShortcutAction): Promise<boolean | "recovered"> {
  const validated = validateShortcutPreferences(value);
  if (action) {
    const keys = validated.bindings[action];
    return port.change({ [`preferences.shortcuts.bindings.${action}`]: { set: keys } }, ({ shortcuts }) =>
      validateShortcutPreferences({ ...shortcuts, bindings: { ...shortcuts.bindings, [action]: keys } }));
  }
  const patch = { "preferences.shortcuts.numberMode": { set: validated.numberMode },
    ...Object.fromEntries(Object.entries(validated.bindings).map(([action, keys]) => [`preferences.shortcuts.bindings.${action}`, { set: [...keys] }])) };
  return port.change(patch);
}
export function useShortcutPreferences(): ShortcutPreferences { return usePersonPreferences().value.shortcuts; }
export function useSaveShortcutPreferences() {
  const port = useContext(PersonPreferencesContext);
  return (value: ShortcutPreferences, action?: ShortcutAction): Promise<boolean | "recovered"> => port === undefined ? Promise.resolve(false) : saveShortcutPreferences(value, port, action);
}

type Key = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'> & Partial<Pick<KeyboardEvent, 'target'>>;

const browserKey = /^Ctrl\+(?:Shift\+(?:[bcdegijklmnoprstuvwy+]|Delete|Tab)|[defghijklmnopqrstuw0-9+=-]|Tab|F4|F6)$/u;
const systemKey = /^(?:Alt\+(?:F4|Home|ArrowLeft|ArrowRight|Tab| |[def]|Shift\+[bit])|(?:Shift\+)?F(?:[1-9]|1[0-2]))$/u;

export function shortcutChord(event: Key): string | null {
  if (nativeModifier(event) || ['Meta', 'Control', 'Alt', 'AltGraph', 'Shift', 'Dead', 'Unidentified'].includes(event.key)) return null;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const shifted = event.shiftKey && (event.metaKey || event.ctrlKey || event.altKey || key.length !== 1 || /[a-z]/i.test(key));
  const chord = [event.metaKey && 'Meta', event.ctrlKey && 'Ctrl', event.altKey && 'Alt', shifted && 'Shift', key].filter(Boolean).join('+');
  return windowsKeyboard() && (browserKey.test(chord) || systemKey.test(chord)) ? null : chord;
}

export function shortcutActionForEvent(event: Key, preferences: ShortcutPreferences): ShortcutAction | undefined {
  const chord = shortcutChord(event);
  if (!chord || windowsKeyboard() && editing(event.target ?? null) && /^(Ctrl\+(Shift\+)?[acvxyz]|(Ctrl\+)?(Home|End))$/.test(chord)) return undefined;
  const exact = SHORTCUT_ACTIONS.find(action => preferences.bindings[action.id].includes(chord));
  if (exact || !windowsKeyboard()) return exact?.id;
  return SHORTCUT_ACTIONS.find(action => preferences.bindings[action.id].some(binding => platformChord(binding) === chord))?.id;
}
