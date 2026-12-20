import { useLayoutEffect, useRef, type MouseEvent } from "react";

export function useReportRetryFocus(scope: string, state: "loading" | "failed" | "ready", retry?: () => void) {
  const region = useRef<HTMLDivElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const requested = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (requested.current !== scope || document.activeElement !== region.current) {
      requested.current = undefined;
      return;
    }
    if (state === "loading") return;
    requested.current = undefined;
    if (state === "failed") action.current?.focus({ preventScroll: true });
  }, [scope, state]);
  const run = (event?: MouseEvent<HTMLButtonElement>) => {
    if (event?.detail === 0 && action.current && document.activeElement === action.current && region.current) {
      region.current.focus({ preventScroll: true });
      requested.current = scope;
    }
    retry?.();
  };
  return { region, action, run, cancel: () => { requested.current = undefined; } };
}
