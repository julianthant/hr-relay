import { useCallback, useMemo, useRef, useState, type MouseEvent } from "react";
import { useDashboardCommandBinding } from "../../state/client-context-model.js";

export function useReportRetryFocus<ElementType extends HTMLElement = HTMLElement>(
  scope: string | undefined, settledWithoutRetry: boolean, retry?: () => void, options?: { owner?: object; reading?: boolean },
) {
  const binding = useDashboardCommandBinding();
  const epoch = binding?.authority.epoch;
  const actor = binding?.scope.actorId;
  const { owner, reading } = options ?? {};
  const identity = useMemo(() => ({ scope, owner, epoch, actor }), [scope, owner, epoch, actor]);
  const region = useRef<ElementType>(null);
  const requested = useRef<{ identity: typeof identity; target: ElementType }>(undefined);
  const removed = useRef<{ identity: typeof identity; button: HTMLButtonElement }>(undefined);
  const [joined, setJoined] = useState<typeof identity>();
  const joining = joined === identity && reading === true;
  const action = useCallback((node: HTMLButtonElement | null) => {
    if (node === null) return;
    const request = requested.current;
    if (request?.identity === identity) {
      requested.current = undefined;
      if (document.activeElement === request.target) node.focus({ preventScroll: true });
    }
    return () => {
      if (document.activeElement === node) removed.current = { identity, button: node };
    };
  }, [identity]);
  const settle = (target: HTMLElement | null) => {
    if (joined && !joining) setJoined(undefined);
    const loss = removed.current;
    removed.current = undefined;
    if (settledWithoutRetry || requested.current?.identity !== identity) requested.current = undefined;
    if (settledWithoutRetry && loss?.identity === identity && !loss.button.isConnected
      && document.activeElement === document.body) target?.focus({ preventScroll: true });
  };
  const attachRegion = (node: ElementType | null) => {
    region.current = node;
    if (node) settle(node);
  };
  const run = (event?: MouseEvent<HTMLButtonElement>) => {
    const target = region.current;
    if (event?.detail === 0 && document.activeElement === event.currentTarget && target) {
      target.focus({ preventScroll: true });
      requested.current = { identity, target };
    }
    if (reading) setJoined(identity);
    else retry?.();
  };
  const cancel = () => {
    requested.current = undefined;
  };
  return { region, attachRegion, action, run, cancel, identity, joining, settle };
}
