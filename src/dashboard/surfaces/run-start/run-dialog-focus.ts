import { useEffect, useRef } from "react";

const DIALOG = '[role="dialog"].launch-dialog';

function disabledButton(target: EventTarget | null): boolean {
  return target instanceof HTMLButtonElement && target.disabled;
}

function landing(target: EventTarget | null): boolean {
  return target instanceof Element && target.isConnected && !disabledButton(target);
}

export function useKeepFocusInDialog(active: boolean, onFocusMove: () => void): void {
  const held = useRef(false);
  const arriving = useRef<EventTarget | null>(null);
  useEffect(() => {
    const dialog = active ? document.querySelector<HTMLElement>(DIALOG) : null;
    if (dialog === null) {
      held.current = false;
      arriving.current = null;
    } else {
      const focused = document.activeElement;
      if (focused !== null && focused !== document.body && !disabledButton(focused)) held.current = dialog.contains(focused);
      else if (held.current && !landing(arriving.current)) dialog.focus({ preventScroll: true });
    }
    if (!active) return;
    const leave = (event: FocusEvent) => { arriving.current = event.relatedTarget; };
    const arrive = (event: FocusEvent) => {
      arriving.current = null;
      const currentDialog = dialog ?? document.querySelector(DIALOG);
      held.current = currentDialog !== null && event.target instanceof Node && currentDialog.contains(event.target);
      if (held.current && event.relatedTarget instanceof Node && currentDialog?.contains(event.relatedTarget)) onFocusMove();
    };
    document.addEventListener("focusout", leave, true);
    document.addEventListener("focusin", arrive, true);
    return () => {
      document.removeEventListener("focusout", leave, true);
      document.removeEventListener("focusin", arrive, true);
    };
  });
}
