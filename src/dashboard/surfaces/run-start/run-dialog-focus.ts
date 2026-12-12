import { useEffect, useRef } from "react";

const DIALOG = '[role="dialog"].launch-dialog';

export function useKeepFocusInDialog(active: boolean): void {
  const held = useRef(false);
  useEffect(() => {
    const dialog = active ? document.querySelector<HTMLElement>(DIALOG) : null;
    if (dialog === null) { held.current = false; return; }
    const focused = document.activeElement;
    if (focused !== null && focused !== document.body && !(focused instanceof HTMLButtonElement && focused.disabled)) { held.current = dialog.contains(focused); return; }
    if (held.current) dialog.focus({ preventScroll: true });
  });
}
