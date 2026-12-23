import { useCallback, useSyncExternalStore } from "react";

export function inMacWindow(agent = window.navigator.userAgent): boolean {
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
