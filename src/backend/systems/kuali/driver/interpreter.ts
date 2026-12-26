import type { Page, Request, Route } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { z } from "zod";
import type { Clock } from "../../../../rules/time/clock.js";
import { IsoInstantSchema } from "../../../../rules/identity/ids.js";
import type { ElementId, ObservationId } from "../../../../rules/identity/ids.js";
import { clickWithMutationCapability } from "../../browser-shared/mutation-click.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { KUALI_ACTION_LIST_MATCHED_NUMBER } from "../../../../models/ui/kuali-action-list.js";
import type { MutationCapability, UiActionProof } from "../../../../models/ui/driver.js";
import { UiActionProofSchema } from "../../../../models/ui/driver.js";
import { KUALI_RRSS_DISPLAYED_EID, KUALI_RRSS_SAVE_BUTTON, KualiRrssDocumentDriverSchema } from "../../../../models/ui/kuali-rrss-document.js";
import type { KualiRrssDocumentDriver } from "../../../../models/ui/kuali-rrss-document.js";
import type { KualiVisit } from "./document-page.js";
import { FIELD_TIMEOUT_MS, exactlyOne, readDisplayedEid } from "./document-page.js";
import type { StagedExpectation } from "./save-wire.js";
import {
  KUALI_SUBMIT_OPERATION,
  isKualiGraphqlUrl,
  validatedStagedSave,
  assertSubmitNotRefused,
} from "./save-wire.js";
import { readActionListForDocument } from "./action-list.js";
import { readSeparationDocument } from "./separation-read.js";
import { readFinalizationFields } from "./document-controls.js";
import { compareKualiFinalizationFields } from "../../../../models/ui/kuali-separation-finalization.js";
import { stageSeparationFinalization, readSavedSeparationFinalization } from "./finalization.js";

const SUBMIT_OBSERVE_TIMEOUT_MS = 30_000;

interface SaveRoute {
  saveRouteInstalled: ReturnType<Page["route"]> | undefined;
  forwardSave: ((route: Route) => Promise<void>) | undefined;
}

async function routeKualiGraphql(state: SaveRoute, route: Route): Promise<void> {
  const request = route.request();
  if (request.method() !== "POST") {
    await route.fallback();
  } else if (state.forwardSave !== undefined) {
    await state.forwardSave(route);
  } else if (request.postData()?.includes(KUALI_SUBMIT_OPERATION)) {
    await route.abort();
  } else {
    await route.fallback();
  }
}

async function read(visit: KualiVisit, id: ObservationId): Promise<string> {
  const { assertCurrent, page } = visit;
  if (id === KUALI_ACTION_LIST_MATCHED_NUMBER) {
    const matched = visit.matchedActionListNumber;
    if (matched === undefined) {
      throw new Error(
        `Kuali ${KUALI_ACTION_LIST_MATCHED_NUMBER} has no value on this page: no Action-List resolve has `
        + "matched a document here, and there is no number to read that would not be a guess",
      );
    }
    assertCurrent();
    return matched;
  }
  if (id === KUALI_RRSS_DISPLAYED_EID) {
    const result = await readDisplayedEid(assertCurrent, page);
    assertCurrent();
    return result;
  }
  throw new Error(`Kuali driver has no observation recipe for ${id}`);
}

function observeSave(visit: KualiVisit, state: SaveRoute, expectation: StagedExpectation) {
  const { page, assertCurrent } = visit;
  const refused = Promise.withResolvers<never>();
  let forwarded: Request | undefined;
  const answered = page.waitForResponse(
    response => response.request() === forwarded,
    { timeout: SUBMIT_OBSERVE_TIMEOUT_MS },
  ).catch((error: unknown) => {
    throw new Error(
      `Kuali Save on document ${expectation.documentNumber} issued no answered ${KUALI_SUBMIT_OPERATION} `
      + `within ${String(SUBMIT_OBSERVE_TIMEOUT_MS)}ms; the outcome is unknown`,
      { cause: error },
    );
  });
  const settled = Promise.race([answered, refused.promise]);
  void settled.catch(() => {});
  state.forwardSave = async route => {
    if (forwarded !== undefined) {
      await route.abort().catch(refused.reject);
      return;
    }
    const request = route.request();
    let validation: { state: "valid"; postData: string } | { state: "invalid"; error: unknown };
    try {
      assertCurrent();
      const postData = validatedStagedSave(request, expectation);
      forwarded = request;
      await expectation.verifyAction();
      assertCurrent();
      validation = { state: "valid", postData };
    } catch (error) {
      validation = { state: "invalid", error };
    }
    if (validation.state === "invalid") {
      const { error } = validation;
      state.forwardSave = undefined;
      await route.abort().then(() => refused.reject(error), refused.reject);
      return;
    }
    await route.fallback({ postData: validation.postData }).catch(refused.reject);
  };
  return settled;
}

async function commit(visit: KualiVisit, state: SaveRoute, id: ElementId, capability: MutationCapability): Promise<UiActionProof> {
  const { assertCurrent, page } = visit;
  assertMintedMutationCapability(capability);
  if (id !== KUALI_RRSS_SAVE_BUTTON) {
    throw new Error(`Kuali driver refuses to commit through ${id}; only ${KUALI_RRSS_SAVE_BUTTON} may be clicked`);
  }
  const expectation = visit.staged;
  if (expectation === undefined) {
    throw new Error(
      "Kuali driver refuses to click Save without a staging on this exact page; a Save with nothing "
      + "staged re-submits the document unchanged and Kuali still answers 200 with `Form saved`",
    );
  }
  visit.staged = undefined;
  assertCurrent();
  const save = await exactlyOne(assertCurrent, page, KUALI_RRSS_SAVE_BUTTON);
  assertCurrent();
  state.saveRouteInstalled ??= page.route(isKualiGraphqlUrl, route => routeKualiGraphql(state, route));
  await state.saveRouteInstalled;
  assertCurrent();
  if (await page.evaluate(() => Boolean(navigator.serviceWorker?.controller))) {
    throw new Error("Kuali Save cannot be intercepted on a page controlled by a service worker");
  }
  assertCurrent();
  const current = await readFinalizationFields(visit, expectation.documentNumber);
  if (compareKualiFinalizationFields(expectation.fields, current.fields).length) throw new Error("Review the staged Kuali fields.");
  await expectation.verifyAction();
  const settled = observeSave(visit, state, expectation);
  try {
    await clickWithMutationCapability(capability, save, FIELD_TIMEOUT_MS, expectation.owner);
    assertCurrent();
    recordBrowserAction("clicked", KUALI_RRSS_SAVE_BUTTON);
    const response = await settled;
    assertCurrent();
    await assertSubmitNotRefused(assertCurrent, response, expectation.documentNumber);
    assertCurrent();
    return UiActionProofSchema.parse({ elementId: id, effect: "external-commit", performed: true });
  } finally {
    state.forwardSave = undefined;
  }
}

export function createKualiRrssDocumentDriver(assertCurrent: () => void, page: Page, clock: Clock): KualiRrssDocumentDriver {
  const now = (): string => IsoInstantSchema.parse(clock.now().toISOString());
  const visit: KualiVisit = { assertCurrent, page, clock, now, staged: undefined, matchedActionListNumber: undefined };
  const state: SaveRoute = { saveRouteInstalled: undefined, forwardSave: undefined };
  const driver: KualiRrssDocumentDriver = {
    system: "kuali",
    read: id => read(visit, id),
    readActionListForDocument: input => readActionListForDocument(visit, input),
    readSeparationDocument: input => readSeparationDocument(visit, input),
    stageSeparationFinalization: input => stageSeparationFinalization(visit, input),
    readSavedSeparationFinalization: input => readSavedSeparationFinalization(visit, input),
    commit: (id, capability) => commit(visit, state, id, capability),
  };
  return Object.freeze(z.custom<KualiRrssDocumentDriver>(() => true).parse(
    KualiRrssDocumentDriverSchema.parse(driver),
  ));
}
