import { useCallback, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { useDashboardCommandBinding } from "../../state/client-context-model.js";

export function useReportRetryFocus<ElementType extends HTMLElement = HTMLElement>(scope: string | undefined, settledWithoutRetry: boolean, retry?: () => void, options?: { owner?: object; reading?: boolean }) {
  const binding = useDashboardCommandBinding();
  const epoch = binding?.authority.epoch;
  const actor = binding?.scope.actorId;
  const { owner, reading } = options ?? {};
  const identity = useMemo(() => ({ scope, owner, epoch, actor }), [scope, owner, epoch, actor]);
  const region = useRef<ElementType>(null);
  const requested = useRef<typeof identity | undefined>(undefined);
  const removed = useRef<typeof identity | undefined>(undefined);
  const [joined, setJoined] = useState<typeof identity>();
  const joining = joined === identity && reading === true;
  if (joined && !joining) setJoined(undefined);
  const action = useCallback((node: HTMLButtonElement | null) => {
    if (node === null) return;
    if (requested.current === identity) {
      requested.current = undefined;
      if (document.activeElement === region.current) node.focus({ preventScroll: true });
    }
    return () => {
      if (document.activeElement === node) removed.current = identity;
    };
  }, [identity]);
  useLayoutEffect(() => {
    const lostRetry = removed.current === identity && document.activeElement === document.body;
    removed.current = undefined;
    if (settledWithoutRetry || requested.current !== identity) requested.current = undefined;
    if (settledWithoutRetry && lostRetry) region.current?.focus({ preventScroll: true });
  });
  const run = (event?: MouseEvent<HTMLButtonElement>) => {
    if (event?.detail === 0 && document.activeElement === event.currentTarget && region.current) {
      region.current.focus({ preventScroll: true });
      requested.current = identity;
    }
    if (reading) setJoined(identity);
    else retry?.();
  };
  const cancel = () => {
    requested.current = undefined;
  };
  return { region, action, run, cancel, identity, joining };
}
