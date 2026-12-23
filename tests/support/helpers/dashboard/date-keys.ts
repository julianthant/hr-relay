import { act } from "react";

export async function typeDateKeys(target: HTMLElement, keys: readonly string[], leave = true) {
  await act(async () => target.focus());
  for (const key of keys) {
    const event = /^[A-Z]/u.test(key) ? new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
      : new InputEvent("beforeinput", { data: key, inputType: "insertText", bubbles: true, cancelable: true });
    await act(async () => {
      (key === "Enter" ? document.activeElement ?? target : target).dispatchEvent(event);
    });
  }
  if (!leave) return;
  await act(async () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
}

export async function typeFocusedDate(keys: readonly string[]) {
  if (!(document.activeElement instanceof HTMLElement)) throw new Error("nothing is focused to type into");
  await typeDateKeys(document.activeElement, keys, false);
}
