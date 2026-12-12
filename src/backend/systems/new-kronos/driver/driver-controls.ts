import type { FrameLocator, Locator, Page } from "playwright";
import type { Clock } from "../../../../rules/time/clock.js";
import type { ElementId } from "../../../../rules/identity/ids.js";
import { NEW_KRONOS_UI_REGISTRY } from "./ui-registry.js";

export const CONTROL_TIMEOUT_MS = 15_000;
export const POLL_INTERVAL_MS = 200;
export type PanelRoot = FrameLocator | Page;
export type PanelContext = "portal-frame" | "top-level";

export class NewKronosDriverError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`[new-kronos] ${message}`, options);
    this.name = "NewKronosDriverError";
  }
}
const ELEMENTS = new Map(NEW_KRONOS_UI_REGISTRY.elements.map((element) => [element.id, element]));

function elementDefinition(id: ElementId) {
  const element = ELEMENTS.get(id);
  if (element === undefined) {
    throw new NewKronosDriverError(`semantic element ${id} is not published in the New Kronos UI registry`);
  }
  return element;
}

export function resolveRecipe(root: PanelRoot, id: ElementId): Locator {
  const { locator } = elementDefinition(id);
  switch (locator.kind) {
    case "role-exact-name":
      return root.getByRole(locator.role, { name: locator.name, exact: locator.exact });
    case "dom-id":
      return root.locator(`#${locator.domId}`);
    case "css":
      return root.locator(locator.selector);
    case "exact-text":
      return root.getByText(locator.text, { exact: true });
  }
}

export async function exactlyOne(assertCurrent: () => void, clock: Clock, root: PanelRoot, id: ElementId): Promise<Locator> {
  const candidates = resolveRecipe(root, id);
  assertCurrent();
  const settled = await pollUntil(clock, CONTROL_TIMEOUT_MS, async () => {
    assertCurrent();
    const count = await candidates.count();
    assertCurrent();
    return count === 0 ? null : count;
  });
  if (settled.value === 1) {
    assertCurrent();
    return candidates;
  }
  const observed = settled.value === null ? 0 : settled.value;
  throw new NewKronosDriverError(
    `semantic element ${id} resolved to ${String(observed)} nodes after ${String(settled.waitedMs)}ms, `
    + "expected exactly 1 — refusing to guess which one",
  );
}

export async function tick(ms: number): Promise<void> {
  await new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}

export async function pollUntil<T>(
  clock: Clock,
  timeoutMs: number,
  check: () => Promise<T | null>,
): Promise<{ readonly value: T; readonly waitedMs: number } | { readonly value: null; readonly waitedMs: number }> {
  const startedAt = clock.monotonicMs();
  for (;;) {
    const value = await check();
    const waitedMs = clock.monotonicMs() - startedAt;
    if (value !== null) return { value, waitedMs };
    if (waitedMs >= timeoutMs) return { value: null, waitedMs };
    await tick(POLL_INTERVAL_MS);
  }
}

export interface KronosVisit {
  assertCurrent: () => void;
  page: Page;
  clock: Clock;
  nowIso: () => string;
}
