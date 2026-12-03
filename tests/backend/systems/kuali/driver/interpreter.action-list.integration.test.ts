import assert from "node:assert/strict";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from "vitest";
import { createKualiRrssDocumentDriver } from "../../../../../src/backend/systems/kuali/driver/interpreter.js";
import { ConfigSchema } from "../../../../../src/models/config/schema.js";
import { classifyKualiActionResolution } from "../../../../../src/models/ui/kuali-action-list.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";

const KUALI_ENTRY = ConfigSchema.shape.urls.parse(undefined).kuali.prod.entry;
const ACTION_LIST_URL = `${KUALI_ENTRY}/actions`;
const GRAPHQL_URL = new URL("/app/api/v0/graphql", KUALI_ENTRY).href;
const DOCUMENT_NUMBER = "123456";
const FIRST_ACTION = "123456789abcdef012345678";
const SECOND_ACTION = "abcdef0123456789abcdef01";
const ACTION_LIST_QUERY = `query OldActions($args: ActionConnectionInput!) {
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
}`;

function actionEdge(id: string, serialNumber = DOCUMENT_NUMBER) {
  return {
    node: {
      id,
      type: "Task",
      createdAt: "1784000000000",
      display: {},
      details: { serialNumber, documentId: `fixture-document-${id}` },
      handlerUrl: `/action/${id}`,
    },
  };
}

function expectedFilterRequest(query: string) {
  return {
    method: "POST",
    body: {
      operationName: "OldActions",
      query: ACTION_LIST_QUERY,
      variables: { args: { skip: 0, limit: 25, sort: ["-createdAt"], query } },
    },
  };
}

describe("Kuali Action List lookup", () => {
  let browser: Browser;
  let context: BrowserContext;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, args: ["--host-resolver-rules=MAP * ~NOTFOUND"] });
  });
  afterAll(async () => { await browser?.close(); });
  beforeEach(async () => {
    context = await browser.newContext({ serviceWorkers: "block", timezoneId: "America/Los_Angeles" });
    await context.route("**/*", route => route.abort());
  });
  afterEach(async () => { await context?.close(); });

  async function actionListFixture(edges: ReturnType<typeof actionEdge>[], submittedFilter?: string) {
    const requests: { method: string; body: unknown }[] = [];
    await context.route(ACTION_LIST_URL, route => route.fulfill({
      contentType: "text/html",
      body: `
        <input aria-label="Search">
        <button>GO</button>
        <div id="rows"></div>
        <script>
          document.querySelector("button").onclick = async () => {
            const query = ${JSON.stringify(submittedFilter ?? null)} ?? document.querySelector("input").value;
            const response = await fetch(${JSON.stringify(GRAPHQL_URL)}, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                operationName: "OldActions",
                query: ${JSON.stringify(ACTION_LIST_QUERY)},
                variables: { args: { skip: 0, limit: 25, sort: ["-createdAt"], query } },
              }),
            });
            const { data } = await response.json();
            document.querySelector("#rows").replaceChildren(...data.actions.edges.map(({ node }) => {
              const link = document.createElement("a");
              link.textContent = node.details.serialNumber;
              link.href = ${JSON.stringify(`${ACTION_LIST_URL}/`)} + node.id;
              return link;
            }));
          };
        </script>`,
    }));
    await context.route(GRAPHQL_URL, async route => {
      const request = route.request();
      requests.push({ method: request.method(), body: request.postDataJSON() });
      await route.fulfill({ json: { data: { actions: { totalCount: edges.length, edges } } } });
    });
    const page = await context.newPage();
    return { driver: createKualiRrssDocumentDriver(() => undefined, page, systemClock), page, requests };
  }

  it("reports no matching document when the filter returns no links", async () => {
    const { driver } = await actionListFixture([]);
    const observation = await driver.readActionListForDocument({ documentNumber: DOCUMENT_NUMBER });

    assert.deepEqual(observation.listedDocumentNumbers, []);
    assert.deepEqual(observation.matchedLinks, []);
    assert.equal(classifyKualiActionResolution(observation).state, "not-in-action-list");
  });

  it("sends the document filter and resolves the one exact link among substring results", async () => {
    const { driver, requests } = await actionListFixture([
      actionEdge(SECOND_ACTION, "9123456"),
      actionEdge(FIRST_ACTION),
    ]);
    const observation = await driver.readActionListForDocument({ documentNumber: DOCUMENT_NUMBER });

    assert.deepEqual(requests, [expectedFilterRequest(DOCUMENT_NUMBER)]);
    assert.deepEqual(observation.listedDocumentNumbers, ["9123456", DOCUMENT_NUMBER]);
    assert.deepEqual(observation.matchedLinks, [{ name: DOCUMENT_NUMBER, href: `${ACTION_LIST_URL}/${FIRST_ACTION}` }]);
    const verdict = classifyKualiActionResolution(observation);
    assert.equal(verdict.state, "resolved");
    assert.equal(verdict.resolution.actionId, FIRST_ACTION);
  });

  it("refuses to choose between distinct actions for the same document", async () => {
    const { driver } = await actionListFixture([actionEdge(FIRST_ACTION), actionEdge(SECOND_ACTION)]);
    const observation = await driver.readActionListForDocument({ documentNumber: DOCUMENT_NUMBER });

    assert.deepEqual(observation.matchedLinks, [
      { name: DOCUMENT_NUMBER, href: `${ACTION_LIST_URL}/${FIRST_ACTION}` },
      { name: DOCUMENT_NUMBER, href: `${ACTION_LIST_URL}/${SECOND_ACTION}` },
    ]);
    const verdict = classifyKualiActionResolution(observation);
    assert.equal(verdict.state, "ambiguous");
    assert.deepEqual(verdict.actionIds, [FIRST_ACTION, SECOND_ACTION]);
  });

  it("refuses a successful response to a different filter even when it renders the exact link", async () => {
    const otherFilter = "12345";
    const { driver, page, requests } = await actionListFixture([actionEdge(FIRST_ACTION)], otherFilter);

    await assert.rejects(driver.readActionListForDocument({ documentNumber: DOCUMENT_NUMBER }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /lookup for document 123456.*outcome is unknown/u);
      assert.ok(error.cause instanceof Error);
      assert.equal(error.cause.name, "TimeoutError");
      return true;
    });
    assert.deepEqual(requests, [expectedFilterRequest(otherFilter)]);
    const link = page.getByRole("link", { name: DOCUMENT_NUMBER, exact: true });
    assert.equal(await link.getAttribute("href"), `${ACTION_LIST_URL}/${FIRST_ACTION}`);
  }, 25_000);
});
