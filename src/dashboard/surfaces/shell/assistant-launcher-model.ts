import { useSyncExternalStore } from "react";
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
  toggle() { opened = !(opened ?? false); emit(); },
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
  target.focus({ preventScroll: true });
}

export function focusAssistantLauncher(): void {
  document.querySelector<HTMLElement>("[data-assistant-launcher]")?.focus();
}

export type AssistantTurnPhase = "waiting" | "confirming" | "failed" | "settled";
let activity: MarkState | undefined, lastPhase: AssistantTurnPhase = "settled", settle: ReturnType<typeof setTimeout> | undefined;
const setActivity = (next: MarkState | undefined) => { activity = next; emit(); };
export const assistantActivity = {
  report(phase: AssistantTurnPhase) {
    const was = lastPhase; lastPhase = phase; clearTimeout(settle);
    if (phase === "waiting") return setActivity("thinking");
    if (phase === "confirming") return setActivity("working");
    if (was !== "waiting" && was !== "confirming") return setActivity(undefined);
    setActivity(phase === "failed" ? "error" : "done"); settle = setTimeout(() => { setActivity(undefined); }, 2400);
  },
  get: () => activity,
};

export function useAssistantMarkState(): MarkState {
  const live = useSyncExternalStore(subscribe, assistantActivity.get, () => undefined);
  const needs = useAssistantNeedsYou();
  return live ?? (needs > 0 ? "needs-you" : "idle");
}
