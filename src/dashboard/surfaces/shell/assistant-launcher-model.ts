import { useSyncExternalStore } from "react";
import { focusOpened } from "../../lib/opened-focus.js";
import type { MarkState } from "./assistant-mark-model.js";

let opened: boolean | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const emit = () => { for (const listener of listeners) listener(); };

let servedNeeds = 0, openProposals = 0;
export const assistantNeeds = {
  report(count: number) { if (count !== servedNeeds) { servedNeeds = count; emit(); } },
  reportProposals(count: number) { if (count !== openProposals) { openProposals = count; emit(); } },
  get: () => servedNeeds + openProposals,
};
export function useAssistantNeedsYou(): number {
  return useSyncExternalStore(subscribe, () => assistantNeeds.get(), () => 0);
}

export const assistantOpen = {
  init(initial: boolean) { if (opened === undefined) opened = initial; },
  get: () => opened ?? false,
  set(next: boolean) { opened = next; emit(); },
  toggle() {
    opened = !(opened ?? false);
    emit();
  },
};

export function useAssistantOpen(): boolean {
  return useSyncExternalStore(subscribe, assistantOpen.get, () => false);
}

export function focusAssistantPanel(panel: HTMLElement): void {
  if (panel.hidden) return;
  const conversation = panel.querySelector<HTMLElement>(".hub-assistant-slot:not([hidden])");
  const target = conversation?.querySelector<HTMLElement>('textarea[name="message"]:not(:disabled)')
    ?? conversation?.querySelector<HTMLElement>('.hub-panel-content > [role="alert"] button:not(:disabled)')
    ?? panel.querySelector<HTMLElement>('button[aria-label="History"]:not(:disabled)')
    ?? panel;
  focusOpened(target);
}

export function focusAssistant(): void {
  const panel = document.getElementById("hub-shell-assistant");
  if (panel !== null) focusAssistantPanel(panel);
}

export function createAssistantPanelFocus() {
  let previouslyFocused: HTMLElement | null = null;
  const remember = (event: FocusEvent) => {
    const target = event.target;
    previouslyFocused = target instanceof HTMLElement && target.closest("#hub-shell-assistant") ? target : null;
  };
  const outside = (event: PointerEvent) => {
    if (!(event.target instanceof Element) || !event.target.closest("#hub-shell-assistant")) previouslyFocused = null;
  };
  return {
    connect(opened: boolean, revealed: boolean) {
      document.addEventListener("focusin", remember);
      document.addEventListener("pointerdown", outside, true);
      if (!revealed) assistantOpen.set(false);
      else {
        const panel = document.getElementById("hub-shell-assistant");
        if (opened && panel) focusAssistantPanel(panel);
      }
      return () => {
        document.removeEventListener("focusin", remember);
        document.removeEventListener("pointerdown", outside, true);
      };
    },
    restore: () => {
      const previous = previouslyFocused;
      if (!previous || document.activeElement !== document.body) return;
      if (previous.isConnected && !previous.closest("[hidden], [inert]") && !previous.matches(":disabled")) return;
      const panel = document.getElementById("hub-shell-assistant");
      if (panel) focusAssistantPanel(panel);
    },
  };
}

export function focusAssistantLauncher(): void {
  document.querySelector<HTMLElement>("[data-assistant-launcher]")?.focus();
}

export type AssistantTurnPhase = "waiting" | "confirming" | "failed" | "settled";
let activity: MarkState | undefined, releaseLatest: (() => void) | undefined, settle: ReturnType<typeof setTimeout> | undefined;
const setActivity = (next: MarkState | undefined) => { activity = next; emit(); };
function showPhase(phase: AssistantTurnPhase, was: AssistantTurnPhase | undefined): void {
  clearTimeout(settle);
  if (phase === "waiting") return setActivity("thinking");
  if (phase === "confirming") return setActivity("working");
  if (was !== "waiting" && was !== "confirming") return setActivity(undefined);
  setActivity(phase === "failed" ? "error" : "done");
  settle = setTimeout(() => { setActivity(undefined); }, 2400);
}
export const assistantActivity = {
  report(phase: AssistantTurnPhase, was: AssistantTurnPhase | undefined): () => void {
    const release = (): void => {
      if (releaseLatest !== release) return;
      releaseLatest = undefined;
      clearTimeout(settle);
      setActivity(undefined);
    };
    releaseLatest = release;
    showPhase(phase, was);
    return release;
  },
  createReporter(): (phase: AssistantTurnPhase) => () => void {
    let previous: AssistantTurnPhase | undefined;
    return phase => {
      const was = previous;
      previous = phase;
      return assistantActivity.report(phase, was);
    };
  },
  get: () => activity,
};

export function useAssistantMarkState(): MarkState {
  const live = useSyncExternalStore(subscribe, assistantActivity.get, () => undefined);
  const needs = useAssistantNeedsYou();
  return live ?? (needs > 0 ? "needs-you" : "idle");
}
