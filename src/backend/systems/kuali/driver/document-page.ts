import type { Locator, Page } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import type { ElementId } from "../../../../rules/identity/ids.js";
import { KUALI_RRSS_EID_FIELD, KualiActionIdSchema, KualiDocumentNumberSchema } from "../../../../models/ui/kuali-rrss-document.js";
import { KUALI_RRSS_SPACE_ID, KUALI_UI_REGISTRY } from "./ui-registry.js";
import type { KualiLocatorRecipe } from "./ui-registry.js";
import type { StagedExpectation } from "./save-wire.js";

export const KUALI_HOST = "ucsd.kualibuild.com";
export const NAVIGATION_TIMEOUT_MS = 60_000;
export const STATE_TIMEOUT_MS = 30_000;
export const FIELD_TIMEOUT_MS = 10_000;
export function elementLocator(id: ElementId): KualiLocatorRecipe {
  const element = KUALI_UI_REGISTRY.elements.find((candidate) => candidate.id === id);
  if (element === undefined) throw new Error(`Kuali UI registry has no element ${id}`);
  return element.locator;
}

function elementRecipe(id: ElementId): Extract<KualiLocatorRecipe, { kind: "role-exact-name" }> {
  const locator = elementLocator(id);
  if (locator.kind !== "role-exact-name") {
    throw new Error(`Kuali element ${id} is not addressed by an exact accessible name (${locator.kind})`);
  }
  return locator;
}

export async function exactlyOne(assertCurrent: () => void, page: Page, id: ElementId): Promise<Locator> {
  const recipe = elementRecipe(id);
  const locator = page.getByRole(recipe.role, { name: recipe.name, exact: recipe.exact });
  try {
    assertCurrent();
    await locator.first().waitFor({ state: "visible", timeout: FIELD_TIMEOUT_MS });
  } catch (error) {
    assertCurrent();
    throw new Error(
      `Kuali ${id} never became visible for role="${recipe.role}" name="${recipe.name}" within `
      + `${String(FIELD_TIMEOUT_MS)}ms; refusing to act on a page that does not show it`,
      { cause: error },
    );
  }
  assertCurrent();
  const count = await locator.count();
  if (count !== 1) {
    throw new Error(
      `Kuali ${id} resolved ${String(count)} nodes for role="${recipe.role}" name="${recipe.name}"; `
      + "exactly one is required and there is no fallback — refusing to act on an ambiguous page",
    );
  }
  assertCurrent();
  return locator;
}

export function documentUrl(actionId: string): string {
  return `https://${KUALI_HOST}/build/space/${KUALI_RRSS_SPACE_ID}/actions/${actionId}`;
}

export function assertExactKualiDocumentUrl(rawUrl: string, actionId: string): void {
  const url = new URL(rawUrl);
  const expected = `/build/space/${KUALI_RRSS_SPACE_ID}/actions/${actionId}`;
  if (url.protocol !== "https:" || url.hostname !== KUALI_HOST
    || (url.pathname !== expected && url.pathname !== `${expected}/view`)) {
    throw new Error(
      `Kuali navigation expected ${documentUrl(actionId)} but landed on ${url.origin}${url.pathname}`,
    );
  }
}

const DOCUMENT_NUMBER_HEADING_NAME = /^\s*\d{3,8}\s*$/u;

type DocumentNumberProbe =
  | { readonly state: "read"; readonly documentNumber: string }
  | { readonly state: "unavailable"; readonly reason: string };

export async function probeDocumentNumberHeading(assertCurrent: () => void, page: Page, actionId: string): Promise<DocumentNumberProbe> {
  const heading = page.getByRole("heading", { level: 1, name: DOCUMENT_NUMBER_HEADING_NAME });
  try {
    assertCurrent();
    await heading.first().waitFor({ state: "attached", timeout: STATE_TIMEOUT_MS });
  } catch {
    assertCurrent();
  }
  assertCurrent();
  const count = await heading.count();
  if (count === 0) {
    assertCurrent();
    return {
      state: "unavailable",
      reason: `Kuali action ${actionId} did not render a document-number heading within `
        + `${String(STATE_TIMEOUT_MS)}ms; the action id may be stale (a completed step redirects to the `
        + "Action List) — refusing to treat this page as a document",
    };
  }
  if (count !== 1) {
    assertCurrent();
    return {
      state: "unavailable",
      reason: `Kuali action ${actionId} rendered ${String(count)} document-number headings; exactly one is `
        + "required and there is no fallback — refusing to identify an ambiguous page",
    };
  }
  assertCurrent();
  const raw = await heading.textContent({ timeout: STATE_TIMEOUT_MS });
  const trimmed = (raw ?? "").trim();
  const parsed = KualiDocumentNumberSchema.safeParse(trimmed);
  if (!parsed.success) {
    assertCurrent();
    return {
      state: "unavailable",
      reason: `Kuali action ${actionId} heading "${trimmed}" is not a document number`,
    };
  }
  assertCurrent();
  return { state: "read", documentNumber: parsed.data };
}

async function readDocumentNumberHeading(assertCurrent: () => void, page: Page, actionId: string): Promise<string> {
  assertCurrent();
  const probe = await probeDocumentNumberHeading(assertCurrent, page, actionId);
  if (probe.state === "unavailable") throw new Error(probe.reason);
  assertCurrent();
  return probe.documentNumber;
}

export async function readTrimmedInput(assertCurrent: () => void, page: Page, id: ElementId): Promise<string> {
  assertCurrent();
  const locator = await exactlyOne(assertCurrent, page, id);
  assertCurrent();
  const raw = await locator.inputValue({ timeout: FIELD_TIMEOUT_MS });
  assertCurrent();
  return raw.trim();
}

export async function readDisplayedEid(assertCurrent: () => void, page: Page): Promise<string> {
  assertCurrent();
  const value = await readTrimmedInput(assertCurrent, page, KUALI_RRSS_EID_FIELD);
  const parsed = EidSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `Kuali document displays "${value.slice(0, 4)}…" in the EID field, which is not a UCPath EID; `
      + "refusing to bind a subject to an unreadable identifier",
    );
  }
  assertCurrent();
  return parsed.data;
}
export const DOCUMENT_TITLE_FORM_NAME = /^Form - (.+) - Kuali$/u;

export async function readDocumentFormType(assertCurrent: () => void, page: Page): Promise<
  { readonly state: "read"; readonly formType: string }
  | { readonly state: "unreadable"; readonly observedTitle: string }
> {
  try {
    assertCurrent();
    await page.waitForFunction(
      (pattern: string) => new RegExp(pattern, "u").test(document.title),
      DOCUMENT_TITLE_FORM_NAME.source,
      { timeout: STATE_TIMEOUT_MS, polling: 100 },
    );
  } catch {
    assertCurrent();
  }
  assertCurrent();
  const title = await page.title();
  const matched = DOCUMENT_TITLE_FORM_NAME.exec(title);
  const formType = matched?.[1]?.trim();
  if (formType === undefined || formType.length === 0) {
    assertCurrent();
    return { state: "unreadable", observedTitle: title };
  }
  assertCurrent();
  return { state: "read", formType };
}

async function waitForDocumentReady(assertCurrent: () => void, page: Page, actionId: string): Promise<string> {
  assertCurrent();
  assertExactKualiDocumentUrl(page.url(), actionId);
  assertCurrent();
  const documentNumber = await readDocumentNumberHeading(assertCurrent, page, actionId);
  assertCurrent();
  await exactlyOne(assertCurrent, page, KUALI_RRSS_EID_FIELD);
  assertCurrent();
  return documentNumber;
}

export async function openDocument(visit: KualiVisit, input: Readonly<{
  actionId: string;
  documentNumber: string;
}>): Promise<Readonly<{
  actionId: string;
  documentNumber: string;
  observedEid: string;
}>> {
  const { assertCurrent, page } = visit;
  const actionId = KualiActionIdSchema.parse(input.actionId);
  const expectedNumber = KualiDocumentNumberSchema.parse(input.documentNumber);
  visit.staged = undefined;
  assertCurrent();
  await page.goto(documentUrl(actionId), {
    waitUntil: "domcontentloaded",
    timeout: NAVIGATION_TIMEOUT_MS,
  });
  assertCurrent();
  recordBrowserAction("opened", "kuali.separation-document");
  assertCurrent();
  const observedNumber = await waitForDocumentReady(assertCurrent, page, actionId);
  if (observedNumber !== expectedNumber) {
    throw new Error(
      `Kuali action ${actionId} opened document ${observedNumber}, but the run named ${expectedNumber}; `
      + "action ids are not stable across workflow steps — refusing to act on a different document",
    );
  }
  assertCurrent();
  const result = {
    actionId,
    documentNumber: observedNumber,
    observedEid: await readDisplayedEid(assertCurrent, page),
  };
  assertCurrent();
  return result;
}

export function checklistRefusal(text: string): string | undefined {
  const instructions = text.split("PLEASE REVIEW AND COMPLETE CHECKLIST");
  if (instructions.length !== 2) return "Kuali checklist instruction is missing or ambiguous";
  const instruction = instructions[1] ?? "";
  if (/^\s*-\s*Task 1\b/u.test(instruction)) return undefined;
  if (/^\s*-\s*Task 2\b/u.test(instruction)) {
    return "Kuali checklist is on Task 2. Verify completed Task 1 independently before proceeding";
  }
  return "Kuali checklist does not identify an active Task 1";
}

export async function readChecklistRefusal({ page, assertCurrent }: KualiVisit): Promise<string | undefined> {
  assertCurrent();
  const dialog = page.getByRole("dialog", { name: "Action", exact: true });
  if (await dialog.count() !== 1 || !await dialog.isVisible()) return "Kuali checklist requires one visible Action dialog";
  const text = await dialog.innerText();
  assertCurrent();
  return checklistRefusal(text);
}

export interface KualiVisit {
  assertCurrent: () => void;
  page: Page;
  clock: Clock;
  now: () => string;
  staged: StagedExpectation | undefined;
  matchedActionListNumber: string | undefined;
}
