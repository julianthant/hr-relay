import { useCallback, useMemo, useRef, type MouseEvent } from "react";

export function useReportRetryFocus<ElementType extends HTMLElement = HTMLElement>(scope: string | undefined, settledWithoutRetry: boolean, retry?: () => void) {
  const region = useRef<ElementType>(null);
  const recovery = useMemo(() => ({ scope, settledWithoutRetry }), [scope, settledWithoutRetry]);
  const requested = useRef<typeof recovery | undefined>(undefined);
  const action = useCallback((node: HTMLButtonElement | null) => {
    if (node === null || requested.current !== recovery) return;
    requested.current = undefined;
    if (document.activeElement === region.current) node.focus({ preventScroll: true });
  }, [recovery]);
  const run = (event?: MouseEvent<HTMLButtonElement>) => {
    if (event?.detail === 0 && document.activeElement === event.currentTarget && region.current) {
      region.current.focus({ preventScroll: true });
      requested.current = recovery;
    }
    retry?.();
  };
  const cancel = () => {
    requested.current = undefined;
  };
  return { region, action, run, cancel };
}
