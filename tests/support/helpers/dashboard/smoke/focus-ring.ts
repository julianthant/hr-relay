import type { Locator } from "@playwright/test";

export const focusRing = (control: Locator) => control.evaluate(element => {
  const style = getComputedStyle(element);
  const reach = style.outlineStyle === "none" ? 0 : parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
  const box = element.getBoundingClientRect();
  const cut: string[] = [];
  for (let frame = element.parentElement; frame !== null; frame = frame.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(frame);
    const edge = frame.getBoundingClientRect();
    const left = edge.left + frame.clientLeft;
    const top = edge.top + frame.clientTop;
    if (overflowX !== "visible" && box.left - reach < left - 0.5) cut.push("left");
    if (overflowX !== "visible" && box.right + reach > left + frame.clientWidth + 0.5) cut.push("right");
    if (overflowY !== "visible" && box.top - reach < top - 0.5) cut.push("top");
    if (overflowY !== "visible" && box.bottom + reach > top + frame.clientHeight + 0.5) cut.push("bottom");
    if (frame.getAttribute("role") === "dialog") break;
  }
  return { reach, cut };
});
