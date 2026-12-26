export const windowsKeyboard = () => navigator.platform.startsWith("Win");

type Modifiers = Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey"> & { getModifierState?: (key: "AltGraph") => boolean };

export function nativeModifier(event: Modifiers): boolean {
  return windowsKeyboard() && (event.metaKey || event.ctrlKey && event.altKey || event.getModifierState?.("AltGraph") === true);
}

export function primaryKey(event: Modifiers): boolean {
  return !nativeModifier(event) && (event.ctrlKey || event.metaKey);
}

export function editing(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && !!target.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])');
}

export function undoKey(event: KeyboardEvent): boolean {
  return !event.defaultPrevented && !event.repeat && !event.altKey && !event.shiftKey && primaryKey(event)
    && event.key.toLowerCase() === "z" && !(windowsKeyboard() && editing(event.target));
}

export function platformChord(chord: string): string {
  if (!windowsKeyboard()) return chord;
  return chord === "Meta+j" ? "Ctrl+/" : chord.replace(/^Meta\+/u, "Ctrl+");
}

export function shortcutLabel(chord: string, upper = false): string {
  const label = platformChord(chord).replace(/(?<=\+)[a-z]$/u, letter => letter.toUpperCase())
    .replace("ArrowDown", "↓").replace("ArrowUp", "↑").replace(" ", "Space");
  if (windowsKeyboard()) return upper && label.length === 1 ? label.toUpperCase() : label;
  const mac = label.replaceAll("Meta+", "⌘").replaceAll("Ctrl+", "⌃").replaceAll("Alt+", "⌥").replaceAll("Shift+", "⇧");
  return upper ? mac.toUpperCase() : mac;
}
