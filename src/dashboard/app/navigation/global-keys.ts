import { shortcutActionForEvent, useShortcutPreferences } from "../../surfaces/settings/navigation/keyboard-preferences-model.js";
import { useEffect } from "react";
import { useDsModalOpen } from "../../ds/primitives/overlay-model.js";

export interface GlobalKeyBindings {
  readonly queueVisible?: boolean;
  readonly workflowIds?: readonly string[];
  readonly onWorkflow?: (id: string) => void;
  onStartRun: () => void;
  visibleQueueKeys: readonly string[];
  attentionQueueKeys: readonly string[];
  selectedQueueKey: string | undefined;
  onSelectQueueKey: (runId: string) => void;
}

export function stepSelection(
  ids: readonly string[],
  selected: string | undefined,
  direction: "next" | "previous",
): string | undefined {
  if (ids.length === 0) return undefined;
  const index = selected === undefined ? -1 : ids.indexOf(selected);
  const moved = direction === "next"
    ? ids[Math.min(index + 1, ids.length - 1)]
    : ids[Math.max(index - 1, 0)];
  return moved ?? ids[0];
}

export function nextAttention(
  visible: readonly string[],
  attention: readonly string[],
  selected: string | undefined,
): string | undefined {
  if (attention.length === 0) return undefined;
  const index = selected === undefined ? -1 : visible.indexOf(selected);
  return attention.find((id) => visible.indexOf(id) > index) ?? attention[0];
}

function scrollsVertically(element: HTMLElement): boolean {
  return element.scrollHeight > element.clientHeight && /^(auto|scroll)$/u.test(getComputedStyle(element).overflowY);
}

const TYPING_TAGS: readonly string[] = ["INPUT", "TEXTAREA", "SELECT"];
const KEY_OWNERS = '[role="dialog"], [role="menu"], [role="listbox"], [role="combobox"], [role="tablist"]';
const OPEN_OVERLAYS = '[role="dialog"][data-state="open"], [role="menu"][data-state="open"], [role="menu"][data-open]';

function targetOwnsKey({ target, key }: KeyboardEvent): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (TYPING_TAGS.includes(target.tagName) || target.isContentEditable || target.closest(KEY_OWNERS) !== null) return true;
  if (key !== "ArrowDown" && key !== "ArrowUp") return false;
  return scrollsVertically(target) || target.closest('[data-slot="dropdown-menu-trigger"]') !== null;
}

function overlayOpen(modalOpen: boolean): boolean {
  return modalOpen || document.querySelector(OPEN_OVERLAYS) !== null;
}

type QueueKeys = Pick<GlobalKeyBindings, "visibleQueueKeys" | "attentionQueueKeys" | "selectedQueueKey">;

function queueKeyFor(action: ReturnType<typeof shortcutActionForEvent>, { visibleQueueKeys, attentionQueueKeys, selectedQueueKey }: QueueKeys): string | undefined {
  if (action === "next" || action === "previous") return stepSelection(visibleQueueKeys, selectedQueueKey, action);
  return action === "attention" ? nextAttention(visibleQueueKeys, attentionQueueKeys, selectedQueueKey) : undefined;
}

export function useGlobalKeys(bindings: GlobalKeyBindings): void {
  const preferences = useShortcutPreferences();
  const modalOpen = useDsModalOpen();
  const { queueVisible = true, onStartRun, visibleQueueKeys, attentionQueueKeys, selectedQueueKey, onSelectQueueKey } = bindings;

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!queueVisible || event.defaultPrevented || event.isComposing || targetOwnsKey(event) || overlayOpen(modalOpen)) return;
      const action = shortcutActionForEvent(event, preferences);
      if (action === "start") {
        event.preventDefault();
        onStartRun();
        return;
      }
      const next = queueKeyFor(action, { visibleQueueKeys, attentionQueueKeys, selectedQueueKey });
      if (next === undefined) return;
      event.preventDefault();
      onSelectQueueKey(next);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preferences, modalOpen, queueVisible, onStartRun, visibleQueueKeys, attentionQueueKeys, selectedQueueKey, onSelectQueueKey]);
}
