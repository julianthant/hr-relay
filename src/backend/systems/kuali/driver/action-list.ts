import { setTimeout as delay } from "node:timers/promises";
import type { Locator, Page, Request } from "playwright";
import { recordBrowserAction } from "../../browser-shared/action-notes.js";
import { z } from "zod";
import { JsonValueSchema } from "../../../../rules/validation/canonical-json.js";
import {
  KUALI_ACTION_LIST_DOCUMENT_LINK,
  KUALI_ACTION_LIST_READY,
  KUALI_ACTION_LIST_SEARCH_GO_BUTTON,
  KUALI_ACTION_LIST_SEARCH_INPUT,
  KualiActionListObservationSchema,
  parseKualiActionHref,
} from "../../../../models/ui/kuali-action-list.js";
import type { KualiActionListLink, KualiActionListObservation } from "../../../../models/ui/kuali-action-list.js";
import { KualiActionIdSchema, KualiDocumentNumberSchema } from "../../../../models/ui/kuali-rrss-document.js";
import { KUALI_RRSS_SPACE_ID } from "./ui-registry.js";
import type { KualiVisit } from "./document-page.js";
import { KUALI_HOST, NAVIGATION_TIMEOUT_MS, FIELD_TIMEOUT_MS, elementLocator, exactlyOne } from "./document-page.js";
import { isKualiGraphqlUrl, graphqlDocumentSignature, WireDocumentIdSchema } from "./save-wire.js";

function actionListUrl(): string {
  return `https://${KUALI_HOST}/build/space/${KUALI_RRSS_SPACE_ID}/actions`;
}

function actionListDocumentLinks(page: Page, documentNumber: string): Locator {
  const recipe = elementLocator(KUALI_ACTION_LIST_DOCUMENT_LINK);
  if (recipe.kind !== "role-anchored-value-name") {
    throw new Error(
      `Kuali element ${KUALI_ACTION_LIST_DOCUMENT_LINK} is not an anchored-value recipe (${recipe.kind})`,
    );
  }

  return page.getByRole(recipe.role, { name: new RegExp(`^\\s*${documentNumber}\\s*$`, "u") });
}

const ACTION_LIST_FILTER_TIMEOUT_MS = 15_000;
const ACTION_LIST_FILTER_POLL_MS = 100;

async function readActionListLinks(links: Locator): Promise<KualiActionListLink[]> {
  return links.evaluateAll(elements => elements.map(element => ({
    name: (element.textContent ?? "").trim(),
    href: element.getAttribute("href"),
  })));
}

const ACTION_LIST_QUERY_SIGNATURE = graphqlDocumentSignature(`query OldActions($args: ActionConnectionInput!) {
  actions: actionsConnection(args: $args) {
    totalCount
    edges {
      node {
        id
        type
        createdAt
        display
        details
        handlerUrl
        __typename
      }
      __typename
    }
    __typename
  }
}`);

const ActionListRequestSchema = z.strictObject({
  operationName: z.literal("OldActions"),
  query: z.string().refine(query => graphqlDocumentSignature(query) === ACTION_LIST_QUERY_SIGNATURE),
  variables: z.strictObject({
    args: z.strictObject({
      skip: z.literal(0),
      limit: z.literal(25),
      sort: z.tuple([z.literal("-createdAt")]),
      query: z.string(),
    }),
  }),
});

const ActionListResultSchema = z.strictObject({
  data: z.strictObject({
    actions: z.strictObject({
      totalCount: z.number().int().nonnegative(),
      edges: z.array(z.strictObject({
        node: z.strictObject({
          id: z.string(),
          type: z.string(),
          createdAt: z.string(),
          display: z.record(z.string(), JsonValueSchema),
          details: z.record(z.string(), JsonValueSchema),
          handlerUrl: z.string(),
          __typename: z.string().optional(),
        }),
        __typename: z.string().optional(),
      })),
      __typename: z.string().optional(),
    }),
  }),
});

function isRequestedActionListFilter(request: Request, searchText: string): boolean {
  if (request.method() !== "POST" || !isKualiGraphqlUrl(new URL(request.url()))) return false;
  let body: unknown;
  try {
    body = request.postDataJSON();
  } catch {
    throw new Error("Kuali Action List GraphQL request body is unreadable");
  }
  const parsed = ActionListRequestSchema.safeParse(body);
  return parsed.success && parsed.data.variables.args.query === searchText;
}

async function submitActionListFilter(visit: KualiVisit, search: Locator, go: Locator, searchText: string) {
  const { assertCurrent, page } = visit;
  assertCurrent();
  await search.fill(searchText, { timeout: FIELD_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("typed", KUALI_ACTION_LIST_SEARCH_INPUT, searchText);

  let submitted: Request | undefined;
  const requestFailed = Promise.withResolvers<never>();
  const observeRequest = (request: Request): void => {
    if (submitted !== undefined) return;
    try {
      if (isRequestedActionListFilter(request, searchText)) submitted = request;
    } catch (error) {
      requestFailed.reject(error);
    }
  };
  page.on("request", observeRequest);
  try {
    const settled = Promise.race([
      page.waitForResponse(response => response.request() === submitted, { timeout: ACTION_LIST_FILTER_TIMEOUT_MS }),
      requestFailed.promise,
    ]);
    void settled.catch(() => {});
    assertCurrent();
    await go.click({ timeout: FIELD_TIMEOUT_MS });
    assertCurrent();
    recordBrowserAction("clicked", KUALI_ACTION_LIST_SEARCH_GO_BUTTON);

    const response = await settled;
    assertCurrent();
    if (!response.ok()) {
      throw new Error(`OldActions returned HTTP ${String(response.status())}`);
    }
    const body: unknown = await response.json();
    assertCurrent();
    return ActionListResultSchema.parse(body).data.actions;
  } finally {
    page.off("request", observeRequest);
  }
}

function indexActions(result: z.infer<typeof ActionListResultSchema>["data"]["actions"], documentNumber: string) {
  if (result.totalCount !== result.edges.length) {
    throw new Error("OldActions did not return the complete filtered result set");
  }
  const listedDocumentNumbers: string[] = [];
  const documentIdsByAction = new Map<string, string>();
  for (const { node } of result.edges) {
    const serial = KualiDocumentNumberSchema.parse(node.details["serialNumber"]);
    listedDocumentNumbers.push(serial);
    if (serial !== documentNumber) continue;
    const actionId = KualiActionIdSchema.parse(node.id);
    if (node.handlerUrl !== `/action/${actionId}`) {
      throw new Error("OldActions returned inconsistent action ID and handler URL");
    }
    const documentId = WireDocumentIdSchema.parse(node.details["documentId"]);
    const priorId = documentIdsByAction.get(actionId);
    if (priorId !== undefined && priorId !== documentId) {
      throw new Error("OldActions returned conflicting document IDs for the same action");
    }
    documentIdsByAction.set(actionId, documentId);
  }
  return { listedDocumentNumbers, documentIdsByAction };
}

async function waitForLinks(visit: KualiVisit, documentNumber: string, documentIdsByAction: ReadonlyMap<string, string>, deadline: number) {
  const { assertCurrent, clock, page } = visit;
  let matchedLinks: KualiActionListLink[] = [];
  if (documentIdsByAction.size > 0) {
    const links = actionListDocumentLinks(page, documentNumber);
    for (;;) {
      assertCurrent();
      const observed = await readActionListLinks(links);
      assertCurrent();
      const actionIds = new Set(observed.map(({ name, href }) => {
        if (name !== documentNumber || href === null || !URL.canParse(href, actionListUrl())
          || new URL(href, actionListUrl()).origin !== `https://${KUALI_HOST}`) return undefined;
        return parseKualiActionHref(href, KUALI_RRSS_SPACE_ID);
      }));
      if (actionIds.size === documentIdsByAction.size
        && [...documentIdsByAction.keys()].every(actionId => actionIds.has(actionId))) {
        matchedLinks = observed;
        break;
      }
      if (clock.monotonicMs() >= deadline) {
        throw new Error("Rendered Action List links did not match the answered OldActions filter");
      }
      await delay(ACTION_LIST_FILTER_POLL_MS);
    }
  }
  return matchedLinks;
}

export async function lookupActionList(visit: KualiVisit, requestedNumber: string): Promise<{
  observation: KualiActionListObservation;
  documentIdsByAction: ReadonlyMap<string, string>;
}> {
  const { assertCurrent, page, clock, now } = visit;
  const documentNumber = KualiDocumentNumberSchema.parse(requestedNumber);
  visit.staged = undefined;
  visit.matchedActionListNumber = undefined;
  assertCurrent();
  await page.goto(actionListUrl(), { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
  assertCurrent();
  recordBrowserAction("opened", "kuali.action-list");

  assertCurrent();
  const search = await exactlyOne(assertCurrent, page, KUALI_ACTION_LIST_SEARCH_INPUT);
  assertCurrent();
  const go = await exactlyOne(assertCurrent, page, KUALI_ACTION_LIST_SEARCH_GO_BUTTON);
  try {
    assertCurrent();
    const initialSearch = await search.inputValue({ timeout: FIELD_TIMEOUT_MS });
    assertCurrent();
    if (initialSearch === documentNumber) {
      await submitActionListFilter(visit, search, go, documentNumber.slice(0, -1));
    }

    const deadline = clock.monotonicMs() + ACTION_LIST_FILTER_TIMEOUT_MS;
    const result = await submitActionListFilter(visit, search, go, documentNumber);
    assertCurrent();
    const { listedDocumentNumbers, documentIdsByAction } = indexActions(result, documentNumber);
    const matchedLinks = await waitForLinks(visit, documentNumber, documentIdsByAction, deadline);
    assertCurrent();
    const observation = KualiActionListObservationSchema.parse({
      pageStateId: KUALI_ACTION_LIST_READY,
      space: KUALI_RRSS_SPACE_ID,
      requestedDocumentNumber: documentNumber,
      matchedLinks,
      listedDocumentNumbers,
      observedAt: now(),
    });
    if (matchedLinks.length > 0) visit.matchedActionListNumber = documentNumber;
    return { observation, documentIdsByAction };
  } catch (error) {
    assertCurrent();
    throw new Error(
      `Kuali Action List lookup for document ${documentNumber} could not prove the filtered result; the outcome is unknown`,
      { cause: error },
    );
  }
}

export async function readActionListForDocument(visit: KualiVisit, input: Readonly<{
  documentNumber: string;
}>): Promise<KualiActionListObservation> {
  const { assertCurrent } = visit;
  const { observation } = await lookupActionList(visit, input.documentNumber);
  assertCurrent();
  return observation;
}
