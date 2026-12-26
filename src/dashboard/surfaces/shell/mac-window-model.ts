import { createContext, useCallback, useState, useSyncExternalStore } from "react";

export const MacWindowContext = createContext(false);

export function inMacWindow(agent: string): boolean {
  return /\bMacintosh\b.*\bElectron\//u.test(agent);
}

export function macAuthorizationWindow() {
  return {
    navigate(url: string) { window.open(url, "_blank", "noopener,noreferrer"); },
    close: () => undefined,
  };
}

export const SIDEBAR_TOGGLE_ID = "sidebar-toggle";

export function visibleFocusTarget(target: HTMLElement): HTMLElement {
  if (target.closest(".window-sidebar[data-hidden]") === null) return target;
  return document.getElementById(SIDEBAR_TOGGLE_ID) ?? target;
}

function leaveSidebar(): void {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active.matches(".window-edge")) return;
  const next = visibleFocusTarget(active);
  if (next !== active) next.focus();
}

function subscribeHistory(notify: () => void): () => void {
  window.navigation.addEventListener("currententrychange", notify);
  return () => window.navigation.removeEventListener("currententrychange", notify);
}
const canGoBack = () => window.navigation.canGoBack;
const canGoForward = () => window.navigation.canGoForward;

export function useHistorySteps() {
  const back = useSyncExternalStore(subscribeHistory, canGoBack);
  const forward = useSyncExternalStore(subscribeHistory, canGoForward);
  const goBack = useCallback(() => window.history.back(), []);
  const goForward = useCallback(() => window.history.forward(), []);
  return { back, forward, goBack, goForward };
}

const OPEN_POPUPS = '[role="dialog"][data-state="open"], [role="menu"][data-open]';

function createSidebarPeek() {
  const state = { open: false, notify: (): void => undefined };
  const set = (open: boolean) => {
    state.open = open;
    state.notify();
  };
  const onKey = (event: KeyboardEvent) => {
    if (state.open && event.key === "Escape" && document.querySelector(OPEN_POPUPS) === null) {
      leaveSidebar();
      set(false);
    }
  };
  const onPointerLeave = () => {
    if (document.documentElement.dataset.hubInput !== "pointer") leaveSidebar();
    set(false);
  };
  const subscribe = (notify: () => void) => {
    state.notify = notify;
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  };
  return { subscribe, isOpen: () => state.open, set, onPointerLeave };
}

export function useSidebarPeek() {
  const [peek] = useState(createSidebarPeek);
  return { peeking: useSyncExternalStore(peek.subscribe, peek.isOpen), peek: peek.set, onPointerLeave: peek.onPointerLeave };
}
