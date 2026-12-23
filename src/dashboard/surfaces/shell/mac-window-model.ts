import { createContext, useCallback, useState, useSyncExternalStore } from "react";

export const MacWindowContext = createContext(false);

export function inMacWindow(agent: string): boolean {
  return /\bMacintosh\b.*\bElectron\//u.test(agent);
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
    if (state.open && event.key === "Escape" && document.querySelector(OPEN_POPUPS) === null) set(false);
  };
  const subscribe = (notify: () => void) => {
    state.notify = notify;
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  };
  return { subscribe, isOpen: () => state.open, set };
}

export function useSidebarPeek(): readonly [boolean, (open: boolean) => void] {
  const [peek] = useState(createSidebarPeek);
  return [useSyncExternalStore(peek.subscribe, peek.isOpen), peek.set];
}
