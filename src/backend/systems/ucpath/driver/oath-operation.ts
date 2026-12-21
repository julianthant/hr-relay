import type { ElementHandle, JSHandle } from "playwright";
import { UCPATH_PUBLIC_ORIGIN } from "../../../../models/trust/sign-in-registry.js";
import { UcpathOathDriverSchema, type UcpathOathDriver } from "../../../../models/ui/ucpath-oath-signature.js";
import type { OathTarget } from "../../../../models/systems/ucpath/oath-signature.js";
import { OathRefusalError } from "../../../../models/workflows/oath-signature/refusal.js";
import { oathProfileState } from "../../../../rules/ucpath/oath-signature.js";
import { clickWithMutationCapability } from "../../browser-shared/mutation-click.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { DateOnlySchema } from "../../../../rules/identity/ids.js";
import { openOathProfile, readOathSnapshot, parseOathDisplayDate, type OathPageAccess } from "./oath-profile.js";
import { UCPATH_OATH_RECIPES as recipes } from "./oath-ui-registry.js";

type OathSaveDispatch = "pending" | "accepted" | "refused";
type OathSaveVerdict = { dispatch: OathSaveDispatch; observedDate: string | undefined };
type OathSaveExpected = {
  emplId: string;
  displayedName: string;
  signatureDate: string;
  eidSelector: string;
  nameSelector: string;
  dateSelector: string;
  datesSelector: string;
};

function guardOathSave(button: Element, expected: OathSaveExpected) {
  const doc = button.ownerDocument, view = doc.defaultView, listen = new AbortController();
  if (!view) throw new Error("commit control has no active window");
  const snapshot = () => {
    const value = (selector: string) => {
      const [node, ...duplicates] = Array.from(doc.querySelectorAll(selector));
      if (duplicates.length !== 0 || !(node instanceof HTMLElement) || node.hidden) return;
      const style = view.getComputedStyle(node);
      if (style.display === "none" || style.display === "contents" || style.visibility === "hidden"
        || node.getClientRects().length === 0) return;
      return node.innerText.trim() || undefined;
    };
    const forms = [...doc.querySelectorAll('input[name="emplId"]')];
    if (value(expected.eidSelector) !== expected.emplId || value(expected.nameSelector) !== expected.displayedName
      || doc.querySelectorAll(expected.datesSelector).length !== 1
      || !(forms.length === 0 || (forms.length === 1 && forms[0] instanceof HTMLInputElement && forms[0].value === expected.emplId))) return;
    const rawDate = value(expected.dateSelector);
    const match = rawDate?.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u);
    return match ? `${match[3]}-${match[1]?.padStart(2, "0")}-${match[2]?.padStart(2, "0")}` : rawDate;
  };
  let observedDate = snapshot();
  let dispatch: OathSaveDispatch = observedDate === expected.signatureDate ? "pending" : "refused";
  const verdict = Promise.withResolvers<OathSaveVerdict>();
  if (dispatch === "refused") verdict.resolve({ dispatch, observedDate });
  const inspect = (event: Event) => {
    if (!event.composedPath().includes(button)) return;
    let accept = false;
    try {
      if (dispatch === "pending" && event.isTrusted) {
        observedDate = snapshot();
        accept = observedDate === expected.signatureDate;
      }
    } finally {
      if (!accept) {
        dispatch = "refused";
        event.preventDefault();
        event.stopImmediatePropagation();
      } else if (event.type === "click" && event.eventPhase === Event.BUBBLING_PHASE) dispatch = "accepted";
      if (dispatch !== "pending") verdict.resolve({ dispatch, observedDate });
    }
  };
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) view.addEventListener(type, inspect, { capture: true, signal: listen.signal });
  view.addEventListener("click", inspect, { signal: listen.signal });
  view.addEventListener("submit", event => {
    if (event.submitter !== button || dispatch === "accepted") return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true, signal: listen.signal });
  return { verdict: verdict.promise, stop() { listen.abort(); verdict.resolve({ dispatch, observedDate }); } };
}

type OathSaveGuard = ReturnType<typeof guardOathSave>;
type OathCapability = Parameters<UcpathOathDriver["saveOathSignature"]>[1];
type OathSaveButton = ElementHandle<HTMLElement | SVGElement>;
const REPLACED_CONTEXT = /Execution context was destroyed|Cannot find context with specified id/u;

async function stageOath(access: OathPageAccess, input: OathTarget) {
  const frame = await openOathProfile(access, input);
  if (oathProfileState(await readOathSnapshot(access, input, "persisted"), input) !== "absent") throw new OathRefusalError("OATH_DATE_CONFLICT");
  access.assertCurrent();
  await frame.locator(recipes.add).click();
  const date = frame.locator(recipes.dateInput);
  await date.waitFor({ state: "visible", timeout: 10_000 });
  const [year, month, day] = input.signatureDate.split("-");
  access.assertCurrent();
  await date.fill(`${month}/${day}/${year}`);
  if (parseOathDisplayDate(await date.inputValue()) !== input.signatureDate) throw new OathRefusalError("OATH_DATE_CONFLICT");
  access.assertCurrent();
  await frame.getByRole("button", { name: "OK", exact: true }).click();
  await date.waitFor({ state: "hidden", timeout: 10_000 });
  const profile = await readOathSnapshot(access, input, "staged");
  if (oathProfileState(profile, input) !== "present") throw new OathRefusalError("OATH_DATE_CONFLICT");
  return profile;
}

async function readOathGuard(observation: JSHandle<OathSaveGuard>, verdict: Promise<PromiseSettledResult<OathSaveVerdict>[]>): Promise<OathSaveVerdict> {
  const [stopped] = await Promise.allSettled([observation.evaluate(state => state.stop())]);
  const [disposed] = await Promise.allSettled([observation.dispose()]);
  const replaced = stopped.status === "rejected" && stopped.reason instanceof Error && REPLACED_CONTEXT.test(stopped.reason.message);
  if (stopped.status === "rejected" && !replaced) throw stopped.reason;
  const [read] = await verdict;
  if (read.status === "rejected") throw read.reason;
  if (stopped.status === "rejected" && read.value.dispatch !== "accepted") throw stopped.reason;
  if (disposed.status === "rejected") throw disposed.reason;
  return read.value;
}

async function clickCurrentOath(access: OathPageAccess, capability: OathCapability, button: OathSaveButton) {
  access.assertCurrent();
  return Promise.allSettled([clickWithMutationCapability(capability, button)]);
}

async function guardedOathClick(access: OathPageAccess, capability: OathCapability, button: OathSaveButton, expected: OathSaveExpected) {
  access.assertCurrent();
  const observation = await button.evaluateHandle(guardOathSave, expected);
  const verdict = Promise.allSettled([observation.evaluate(state => state.verdict)]);
  const [attempt] = await Promise.allSettled([clickCurrentOath(access, capability, button)]);
  const [read] = await Promise.allSettled([readOathGuard(observation, verdict)]);
  if (attempt.status === "rejected") throw attempt.reason;
  const [click] = attempt.value;
  if (read.status === "fulfilled" && read.value.dispatch === "refused") {
    const date = DateOnlySchema.safeParse(read.value.observedDate);
    throw new OathRefusalError(date.success && date.data !== expected.signatureDate ? "OATH_DATE_CONFLICT" : "OATH_IDENTITY_MISMATCH");
  }
  if (click.status === "rejected") throw click.reason;
  if (read.status === "rejected") throw read.reason;
  if (read.value.dispatch !== "accepted") throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
}

async function clickOathSave(access: OathPageAccess, capability: OathCapability, expected: OathSaveExpected) {
  const save = access.page.frameLocator(recipes.frame).getByRole("button", { name: "Save", exact: true });
  access.assertCurrent();
  const button = await save.elementHandle({ timeout: 10_000 });
  if (button === null) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
  const [outcome] = await Promise.allSettled([guardedOathClick(access, capability, button, expected)]);
  const [disposed] = await Promise.allSettled([button.dispose()]);
  if (outcome.status === "rejected") throw outcome.reason;
  if (disposed.status === "rejected") throw disposed.reason;
}

async function saveOath(access: OathPageAccess, input: OathTarget, capability: OathCapability) {
  const profile = await readOathSnapshot(access, input, "staged");
  if (oathProfileState(profile, input) !== "present") throw new OathRefusalError("OATH_DATE_CONFLICT");
  const answered = access.page.waitForResponse(response => response.request().method() === "POST"
    && response.request().frame().name() === "TargetContent"
    && new URL(response.url()).origin === UCPATH_PUBLIC_ORIGIN, { timeout: 15_000 })
    .then(response => ({ response }), (error: unknown) => ({ error }));
  access.assertCurrent();
  await clickOathSave(access, capability, {
    emplId: input.emplId,
    displayedName: profile.displayedName,
    signatureDate: input.signatureDate,
    eidSelector: recipes.displayedEid,
    nameSelector: recipes.displayedName,
    dateSelector: recipes.oathDateDisplay,
    datesSelector: recipes.dates,
  });
  const answer = await answered;
  if ("error" in answer) throw answer.error;
  if (!answer.response.ok()) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
  access.assertCurrent();
  await openOathProfile(access, input);
  return readOathSnapshot(access, input, "persisted");
}

export function createUcpathOathOperations(access: OathPageAccess): UcpathOathDriver {
  let staged: OathTarget | undefined;
  const operations: UcpathOathDriver = {
    async readOathProfile(input) {
      staged = undefined;
      await openOathProfile(access, input);
      return readOathSnapshot(access, input, "persisted");
    },
    async stageOathSignature(input) {
      staged = undefined;
      const profile = await stageOath(access, input);
      staged = input;
      return profile;
    },
    async saveOathSignature(input, capability) {
      if (staged === undefined || canonicalJsonStringify(staged) !== canonicalJsonStringify(input)) throw new OathRefusalError("OATH_DATE_CONFLICT");
      staged = undefined;
      return saveOath(access, input, capability);
    },
  };
  return UcpathOathDriverSchema.parse(operations);
}
