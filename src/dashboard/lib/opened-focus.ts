let keyboard = false;

if (typeof document !== "undefined") {
  document.addEventListener("keydown", () => { keyboard = true; }, true);
  document.addEventListener("pointerdown", () => { keyboard = false; }, true);
}

export function focusOpened(target: HTMLElement | null | undefined): void {
  if (!target) return;
  if (!keyboard) {
    const clear = () => {
      delete target.dataset.quietFocus;
      target.removeEventListener("blur", clear);
      target.removeEventListener("keydown", clear);
    };
    target.dataset.quietFocus = "";
    target.addEventListener("blur", clear);
    target.addEventListener("keydown", clear);
  }
  target.dataset.openedFocus = "";
  target.focus({ preventScroll: true });
  delete target.dataset.openedFocus;
}
