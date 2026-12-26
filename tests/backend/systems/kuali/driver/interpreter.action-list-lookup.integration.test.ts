import assert from "node:assert/strict";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from "vitest";
import { createKualiRrssDocumentDriver } from "../../../../../src/backend/systems/kuali/driver/interpreter.js";
import { ConfigSchema } from "../../../../../src/models/config/schema.js";
import { KUALI_ACTION_LIST_MATCHED_NUMBER } from "../../../../../src/models/ui/kuali-action-list.js";
import { KUALI_RRSS_SAVE_BUTTON } from "../../../../../src/models/ui/kuali-rrss-document.js";
import { KualiFinalizationTargetSchema } from "../../../../../src/models/ui/kuali-separation-finalization.js";
import { FingerprintSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
import { kualiFinalizationVariablesInput } from "../../../../support/helpers/kuali-finalization-input-fixtures.js";

const KUALI_ENTRY = ConfigSchema.shape.urls.parse(undefined).kuali.prod.entry;
const ACTION_LIST_URL = `${KUALI_ENTRY}/actions`;
const GRAPHQL_URL = new URL("/app/api/v0/graphql", KUALI_ENTRY).href;
const TARGET = KualiFinalizationTargetSchema.parse({
  actionId: "123456789abcdef012345678",
  documentNumber: "123456",
  emplId: "10000000",
  variables: {
    ...kualiFinalizationVariablesInput(),
    timekeeperName: "Fixture Timekeeper",
  },
});
const DOCUMENT_URL = `${ACTION_LIST_URL}/${TARGET.actionId}`;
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

describe("Kuali Action List lookup proof", () => {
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

  async function actionListFixture(renderedHref = DOCUMENT_URL) {
    const clock = manualClock(new Date("2026-06-12T00:00:00Z"));
    await context.route(ACTION_LIST_URL, route => route.fulfill({
      contentType: "text/html",
      body: `
        <input aria-label="Search">
        <button>GO</button>
        <a href="${renderedHref}">${TARGET.documentNumber}</a>
        <script>
          document.querySelector("button").onclick = () => fetch(${JSON.stringify(GRAPHQL_URL)}, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              operationName: "OldActions",
              query: ${JSON.stringify(ACTION_LIST_QUERY)},
              variables: { args: { skip: 0, limit: 25, sort: ["-createdAt"], query: document.querySelector("input").value } },
            }),
          });
        </script>`,
    }));
    await context.route(GRAPHQL_URL, async route => {
      clock.advanceMonotonic(60_000);
      await route.fulfill({ json: { data: { actions: { totalCount: 1, edges: [{ node: {
        id: TARGET.actionId,
        type: "Task",
        createdAt: "1784000000000",
        display: {},
        details: { serialNumber: TARGET.documentNumber, documentId: "fixture-document-id" },
        handlerUrl: `/action/${TARGET.actionId}`,
      } }] } } } });
    });
    const page = await context.newPage();
    return { driver: createKualiRrssDocumentDriver(() => undefined, page, clock), page };
  }

  it("refuses a rendered exact-number link for an action absent from the answered filter", async () => {
    const wrongHref = `${ACTION_LIST_URL}/abcdef0123456789abcdef01`;
    const { driver, page } = await actionListFixture(wrongHref);

    await assert.rejects(driver.readActionListForDocument({ documentNumber: TARGET.documentNumber }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /could not prove the filtered result; the outcome is unknown/u);
      assert.ok(error.cause instanceof Error);
      assert.equal(error.cause.message, "Rendered Action List links did not match the answered OldActions filter");
      return true;
    });
    assert.equal(await page.getByRole("link", { name: TARGET.documentNumber }).getAttribute("href"), wrongHref);
    await assert.rejects(driver.read(KUALI_ACTION_LIST_MATCHED_NUMBER), /no Action-List resolve has matched/u);
  });

  it("checks the opened document number after the Action List verifies the action", async () => {
    const { driver, page } = await actionListFixture();
    await context.route(DOCUMENT_URL, route => route.fulfill({
      contentType: "text/html",
      body: `<h1>654321</h1><label>EID*<input value="${TARGET.emplId}"></label>`,
    }));

    await assert.rejects(driver.stageSeparationFinalization(TARGET), /opened document 654321, but the run named 123456/u);
    assert.equal(page.url(), DOCUMENT_URL);
  });

  it("invalidates Save staging when an Action List read navigates away from the staged document", async () => {
    const { driver, page } = await actionListFixture();
    await context.route(DOCUMENT_URL, route => route.fulfill({
      contentType: "text/html",
      body: `
        <div role="dialog" aria-label="Action">PLEASE REVIEW AND COMPLETE CHECKLIST - Task 1</div>
        <h1>${TARGET.documentNumber}</h1>
        <label>EID*<input value="${TARGET.emplId}"></label>
        <label>Department*<select><option>- - -</option><option>${TARGET.variables.department}</option></select></label>
        <label>Payroll Title Code*<input></label>
        <label>Payroll Title*<input></label>
        <label>Request Acknowledged - In Progress<input type="checkbox"></label>
        <label>Timekeeper Name:*<input></label>
        <label>Last Day Worked*<input></label>
        <label>Separation Date (Last day actively employed)*<input></label>
        <label>Termination Effective Date*<input></label>
        <label>Submitted Termination Template<input type="checkbox"></label>
        <label>Transaction Number:*<input></label>
        <label>Submitted Final Pay Request<input type="radio" name="finalPay"></label>
        <label>Does not need Final Pay (student employee)<input type="radio" name="finalPay"></label>
        <label>Does not need Final Pay (transfer employee)<input type="radio" name="finalPay"></label>
        <label>Other<input type="radio" name="finalPay"></label>
        <label>Timekeeper/Approver Comments:<textarea></textarea></label>
        <button>Save</button>
        <script>
          for (const control of document.querySelectorAll("input,select,textarea")) {
            control.__reactPropsFixture = {};
            control.addEventListener("input", () => { control.__reactPropsFixture = {}; });
          }
        </script>`,
    }));

    const staging = await driver.stageSeparationFinalization(TARGET);
    assert.equal(staging.documentNumber, TARGET.documentNumber);
    assert.equal(page.url(), DOCUMENT_URL);

    await driver.readActionListForDocument({ documentNumber: TARGET.documentNumber });
    assert.equal(page.url(), ACTION_LIST_URL);
    assert.equal(await driver.read(KUALI_ACTION_LIST_MATCHED_NUMBER), TARGET.documentNumber);

    const capability = mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => 30_000);
    await assert.rejects(driver.commit(KUALI_RRSS_SAVE_BUTTON, capability), /without a staging on this exact page/u);
  });
});
