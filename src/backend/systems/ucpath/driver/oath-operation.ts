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
type OathSaveVerdict = {
  dispatch: OathSaveDispatch;
  refusal?: ConstructorParameters<typeof OathRefusalError>[0];
  observedDate?: string;
};
type OathSaveExpected = {
  emplId: string;
  displayedName: string;
  signatureDate: string;
  eidSelector: string;
  nameSelector: string;
  dateSelector: string;
  datesSelector: string;
};

function oathSaveSnapshot(button: Element, expected: OathSaveExpected) {
  const doc = button.ownerDocument, view = doc.defaultView;
  if (!view) throw new Error("commit control has no active window");
  return (submitForm?: HTMLFormElement | null): OathSaveVerdict => {
    const fields = {
      value(selector: string) {
        const [node, ...duplicates] = Array.from(doc.querySelectorAll(selector));
        if (duplicates.length !== 0 || !(node instanceof HTMLElement) || node.hidden) return;
        const style = view.getComputedStyle(node);
        return ["none", "contents"].includes(style.display) || style.visibility === "hidden" || node.getClientRects().length === 0 ? undefined : node.innerText.trim() || undefined;
      },
      postedValue(owner: HTMLFormElement, name: string) {
        const [field, ...duplicates] = Array.from(owner.elements).filter(field => field.getAttribute("name") === name);
        return duplicates.length === 0 && field instanceof HTMLInputElement && !field.matches(":disabled, datalist *")
          && !["button", "reset", "submit", "image", "file"].includes(field.type)
          && (!["checkbox", "radio"].includes(field.type) || field.checked) ? field.value : undefined;
      },
    };
    const eid = fields.value(expected.eidSelector);
    const name = fields.value(expected.nameSelector);
    const forms = [...doc.querySelectorAll('input[name="emplId"]')];
    if ((eid && eid !== expected.emplId) || (name && name !== expected.displayedName)) return { dispatch: "refused", refusal: "OATH_IDENTITY_MISMATCH" };
    if (!eid || !name || doc.querySelectorAll(expected.datesSelector).length !== 1) return { dispatch: "refused", refusal: "OATH_PROFILE_UNREADABLE" };
    if (forms.length > 1 || !forms.every(input => input instanceof HTMLInputElement && input.value === expected.emplId)
      || (submitForm && fields.postedValue(submitForm, "emplId") !== expected.emplId)) return { dispatch: "refused", refusal: "OATH_IDENTITY_MISMATCH" };
    const dates = [fields.value(expected.dateSelector), ...(submitForm ? [fields.postedValue(submitForm, "date")] : [])];
    const observedDate = dates.map(raw => raw?.replace(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u,
      (_date, month: string, day: string, year: string) => `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`) ?? "")
      .find(date => date !== expected.signatureDate);
    return observedDate === undefined ? { dispatch: "pending" } : { dispatch: "refused", observedDate, refusal: "OATH_PROFILE_UNREADABLE" };
  };
}

function guardOathSave(button: Element, snapshot: ReturnType<typeof oathSaveSnapshot>) {
  const view = button.ownerDocument.defaultView, listen = new AbortController();
  if (!view) throw new Error("commit control has no active window");
  const control = button instanceof HTMLButtonElement || button instanceof HTMLInputElement ? button : undefined;
  const form = control?.form, nativeSubmit = form != null && control?.type === "submit";
  let state = snapshot(), clickReady = false;
  const verdict = Promise.withResolvers<OathSaveVerdict>();
  const guard = {
    eligible(event: Event) {
      return event instanceof SubmitEvent
        ? clickReady && !event.defaultPrevented && event.target === form && event.submitter === button && control?.form === form : !clickReady;
    },
    completesSave(event: Event) {
      return event.eventPhase === Event.BUBBLING_PHASE && (event.type === "submit" || (clickReady && !nativeSubmit));
    },
    inspect(event: Event) {
      if (event.type !== "submit" && !event.composedPath().includes(button)) return;
      let accept = false;
      try {
        if (state.dispatch !== "pending" || !event.isTrusted || !guard.eligible(event)) return;
        state = snapshot(event.type === "submit" ? form : undefined);
        accept = state.dispatch === "pending";
        if (accept && event.type === "click" && event.eventPhase === Event.BUBBLING_PHASE) clickReady = true;
        if (accept && guard.completesSave(event)) state = { dispatch: "accepted" };
      } finally {
        if (!accept) {
          if (state.dispatch === "pending") state = { dispatch: "refused", refusal: "OATH_PROFILE_UNREADABLE" };
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        if (state.dispatch !== "pending") verdict.resolve(state);
      }
    },
  };
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "submit"]) {
    view.addEventListener(type, event => guard.inspect(event), { capture: true, signal: listen.signal });
  }
  for (const type of ["click", "submit"]) view.addEventListener(type, event => guard.inspect(event), { signal: listen.signal });
  return {
    verdict: verdict.promise,
    stop() {
      listen.abort();
      verdict.resolve(state);
    },
  };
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
  if (disposed.status === "rejected" && read.value.dispatch === "pending") throw disposed.reason;
  return read.value;
}

async function clickCurrentOath(access: OathPageAccess, capability: OathCapability, button: OathSaveButton) {
  access.assertCurrent();
  return Promise.allSettled([clickWithMutationCapability(capability, button)]);
}

async function guardedOathClick(access: OathPageAccess, capability: OathCapability, button: OathSaveButton, expected: OathSaveExpected) {
  access.assertCurrent();
  const snapshot = await button.evaluateHandle(oathSaveSnapshot, expected);
  const [guarded] = await Promise.allSettled([button.evaluateHandle(guardOathSave, snapshot)]);
  const [snapshotDisposed] = await Promise.allSettled([snapshot.dispose()]);
  if (guarded.status === "rejected") throw guarded.reason;
  const observation = guarded.value;
  const verdict = Promise.allSettled([observation.evaluate(state => state.verdict)]);
  const attempt = snapshotDisposed.status === "rejected" ? snapshotDisposed
    : (await Promise.allSettled([clickCurrentOath(access, capability, button)]))[0];
  const [read] = await Promise.allSettled([readOathGuard(observation, verdict)]);
  if (attempt.status === "rejected") throw attempt.reason;
  const [click] = attempt.value;
  if (read.status === "fulfilled" && read.value.dispatch === "accepted") return;
  if (read.status === "fulfilled" && read.value.dispatch === "refused") {
    const date = DateOnlySchema.safeParse(read.value.observedDate);
    throw new OathRefusalError(date.success && date.data !== expected.signatureDate ? "OATH_DATE_CONFLICT" : read.value.refusal ?? "OATH_PROFILE_UNREADABLE");
  }
  if (click.status === "rejected") throw click.reason;
  if (read.status === "rejected") throw read.reason;
  throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
}

async function clickOathSave(access: OathPageAccess, capability: OathCapability, expected: OathSaveExpected) {
  const save = access.page.frameLocator(recipes.frame).getByRole("button", { name: "Save", exact: true });
  access.assertCurrent();
  const button = await save.elementHandle({ timeout: 10_000 });
  if (button === null) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
  const [outcome] = await Promise.allSettled([guardedOathClick(access, capability, button, expected)]);
  await Promise.allSettled([button.dispose()]);
  if (outcome.status === "rejected") throw outcome.reason;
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
