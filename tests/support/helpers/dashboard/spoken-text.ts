export function spokenText(root: Element | null): string {
  if (root === null) return "";
  const copy = root.cloneNode(true);
  if (!(copy instanceof Element)) return "";
  for (const status of copy.querySelectorAll('[role="status"][aria-label]')) status.textContent = status.getAttribute("aria-label");
  return copy.textContent ?? "";
}
