import { act } from "react";

const PRESS = ["pointerdown", "mousedown", "pointerup", "mouseup"] as const;

export async function settleFocus() {
  for (let frame = 0; frame < 2; frame += 1) {
    await act(async () => {
      await new Promise<void>(resolve => {
        requestAnimationFrame(() => setTimeout(resolve, 0));
      });
    });
  }
}

function focusPressed(target: HTMLElement) {
  const focusable = target.closest<HTMLElement>("button, input, [tabindex]");
  if (focusable !== null) focusable.focus();
  else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

export async function pressMouse(target: HTMLElement, button = 0) {
  for (const type of [...PRESS, button === 0 ? "click" : "auxclick"]) {
    await act(async () => {
      const init = { bubbles: true, cancelable: true, composed: true, button, detail: 1 };
      const event = type.startsWith("pointer")
        ? new PointerEvent(type, { ...init, pointerType: "mouse", isPrimary: true, width: 1, height: 1, pressure: 0.5 })
        : new MouseEvent(type, init);
      if (target.dispatchEvent(event) && type === "mousedown") focusPressed(target);
    });
  }
  await settleFocus();
}
