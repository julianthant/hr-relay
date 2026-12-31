import type { StateRuleContext } from "./state-rules.js";

export function buttonColors() {
  const host = document.querySelector("[data-app-root]") ?? document.body;
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (context === null) throw new Error("the gallery page cannot read colours");
  const rgba = (color: string): [number, number, number, number] => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [red = 0, green = 0, blue = 0, alpha = 0] = context.getImageData(0, 0, 1, 1).data;
    return [red, green, blue, alpha];
  };
  const token = (name: string) => {
    const probe = document.createElement("span");
    probe.style.backgroundColor = `var(${name})`;
    host.append(probe);
    const color = rgba(getComputedStyle(probe).backgroundColor);
    probe.remove();
    return color;
  };
  const luminance = ([red, green, blue]: readonly number[]) => [red, green, blue].map(channel => {
    const value = (channel ?? 0) / 255;
    return value <= 0.039_28 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }).reduce((sum, value, index) => sum + value * ([0.2126, 0.7152, 0.0722][index] ?? 0), 0);
  const contrast = (first: readonly number[], second: readonly number[]) => {
    const [light, dark] = [luminance(first), luminance(second)].sort((left, right) => right - left);
    return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
  };
  const accent = token("--ds-accent");
  const canvasSurface = token("--ds-surface-page");
  const same = (first: readonly number[], second: readonly number[]) => first.every((channel, index) => Math.abs(channel - (second[index] ?? 0)) <= 2);
  return { rgba, contrast, accent, canvasSurface, same };
}

function inspectButtons({ rgba, contrast, accent, canvasSurface, same }: ReturnType<typeof buttonColors>) {
  const visible = (button: HTMLElement) => {
    if (button.getAttribute("role") === "checkbox") return false;
    const box = button.getBoundingClientRect();
    return box.width > 1 && box.height > 1;
  };
  const found: string[] = [];
  for (const button of document.querySelectorAll<HTMLElement>('body :is(button, [role="button"], a[data-slot="button"])')) {
    if (!visible(button)) continue;
    const paintStyle = getComputedStyle(button);
    const fill = rgba(paintStyle.backgroundColor);
    const declared = button.className.includes("bg-[var(--ds-accent)]") || button.className.includes("text-[color:var(--ds-accent-fg)]");
    const loud = fill[3] >= 250 && contrast(fill, canvasSurface) >= 3;
    if (!declared && !loud) continue;
    if (button.matches(":disabled") && same(fill, rgba(paintStyle.getPropertyValue("--ds-button-off-bg")))) continue;
    if (fill[3] < 250 || fill.some((channel, index) => Math.abs(channel - (accent[index] ?? 0)) > 2)) {
      const paint = fill[3] < 250 ? "has no solid fill" : `is filled rgb(${fill.slice(0, 3).join(", ")})`;
      found.push(`the button "${(button.getAttribute("aria-label") ?? button.innerText).trim().slice(0, 40)}" ${paint}, `
        + `not the accent rgb(${accent.slice(0, 3).join(", ")})`);
    }
  }
  return found;
}

export async function primaryButtonAccent({ page }: StateRuleContext): Promise<readonly string[]> {
  const colors = await page.evaluateHandle(buttonColors);
  try {
    return await colors.evaluate(inspectButtons);
  } finally {
    await colors.dispose();
  }
}

export function noDeadDisabledControl({ page }: StateRuleContext): Promise<readonly string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    const disabled = (element: Element) => element.matches(':disabled, [aria-disabled="true"]');
    const name = (element: Element) => (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 40);
    const explained = (control: HTMLElement) => {
      for (let holder = control.parentElement; holder !== null; holder = holder.parentElement) {
        const tooltip = ["closed", "delayed-open", "instant-open"].includes(holder.getAttribute("data-state") ?? "") && !holder.hasAttribute("aria-expanded") && holder.getAttribute("role") !== "tab";
        const reason = (holder.getAttribute("aria-label") ?? "").trim();
        const own = (control.getAttribute("aria-label") ?? control.textContent ?? "").trim();
        if (tooltip && reason !== "" && reason !== own) return true;
      }
      return false;
    };
    for (const control of document.querySelectorAll<HTMLElement>('body :is(select, [role="combobox"], [aria-haspopup])')) {
      if (!disabled(control) || control.getBoundingClientRect().width <= 1) continue;
      if (control.matches('[aria-haspopup][aria-busy="true"]')) continue;
      if (explained(control)) continue;
      if (control instanceof HTMLSelectElement && [...control.options].filter(option => !option.disabled).length > 1) continue;
      found.push(`the picker "${name(control)}" is shown switched off with nothing to choose`);
    }
    for (const group of document.querySelectorAll('body :is([role="radiogroup"], [role="group"], fieldset)')) {
      const choices = [...group.querySelectorAll('input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"], [role="switch"]')]
        .filter(choice => !(disabled(choice) && choice.closest("[data-settled]") !== null && ((choice as HTMLInputElement).checked || choice.getAttribute("aria-checked") === "true")));
      if (choices.length > 0 && choices.every(disabled)) found.push(`every choice in "${name(group)}" is switched off`);
    }
    return found;
  });
}
