export function rereadFrom(button: HTMLElement, reread: () => void): void {
  button.closest<HTMLElement>('section[tabindex], [role="dialog"]')?.focus();
  reread();
}
