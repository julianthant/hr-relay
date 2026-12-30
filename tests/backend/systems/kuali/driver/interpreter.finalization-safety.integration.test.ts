import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from "vitest";
import { createKualiRrssDocumentDriver } from "../../../../../src/backend/systems/kuali/driver/interpreter.js";
import { KUALI_RRSS_SPACE_ID } from "../../../../../src/backend/systems/kuali/driver/ui-registry.js";
import { kualiFinalizationVerdict } from "../../../../../src/backend/systems/kuali/finalization-verdict.js";
import { stageSeparationFinalizationTask } from "../../../../../src/backend/systems/kuali/tasks/stage-separation-finalization.js";
import { KUALI_RRSS_SAVE_BUTTON } from "../../../../../src/models/ui/kuali-rrss-document.js";
import { KualiFinalizationTargetSchema } from "../../../../../src/models/ui/kuali-separation-finalization.js";
import { FingerprintSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { TaskError } from "../../../../../src/workflow-kit/errors.js";
import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
import { invocation } from "../../../../support/helpers/backend/kuali-task-world.js";
import { kualiFinalizationVariablesInput } from "../../../../support/helpers/kuali-finalization-input-fixtures.js";
import { ACTION_LIST_QUERY, SAVE_QUERY } from "../../../../support/fixtures/kuali-finalization-queries.js";

const ACTION_LIST_URL = `https://ucsd.kualibuild.com/build/space/${KUALI_RRSS_SPACE_ID}/actions`;
const DOCUMENT_NUMBER = "123456";
const DOCUMENT_ID = "fixture-document-id";
const TARGET = KualiFinalizationTargetSchema.parse({
  actionId: "123456789abcdef012345678",
  documentNumber: DOCUMENT_NUMBER,
  emplId: "10000000",
  variables: {
    ...kualiFinalizationVariablesInput(),
    timekeeperName: "Fixture Timekeeper",
    timekeeperComments: "Fixture finalization comment",
  },
});
const DOCUMENT_URL = `${ACTION_LIST_URL}/${TARGET.actionId}`;
const GRAPHQL_URL = "https://ucsd.kualibuild.com/app/api/v0/graphql";

let browser: Browser;
let context: BrowserContext;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true, args: ["--host-resolver-rules=MAP * ~NOTFOUND"] });
});
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  context = await browser.newContext({ serviceWorkers: "block" });
  await context.route("**/*", route => route.abort());
  page = await context.newPage();
});
afterEach(async () => { await context?.close(); });

function documentForm(transactionNumber = "", payrollTitle = "", emplId: string = TARGET.emplId): string {
  return `
    <title>Form - RRSS Separation Request Form - Kuali</title>
    <div role="dialog" aria-label="Action"><p>PLEASE REVIEW AND COMPLETE CHECKLIST - Task 1</p>
    <label>Employee Last Name, First Name*<input value="Fixture, Person"></label>
    <label>Location*<input value="Synthetic Hall"></label>
    <label>Type of Termination*<select><option>Move out of Area</option></select></label>
    <label>Division*<select><option>Example</option></select></label>
    <label>Employee Type*<select><option>Student</option></select></label>
    <label>Student Title Code*<select><option>4921</option></select></label>
    <label>Additional Separation Comments (Optional)<textarea></textarea></label>
    <h1>${DOCUMENT_NUMBER}</h1>
    <label>EID*<input value="${emplId}"></label>
    <label>Department*<select><option>- - -</option><option>${TARGET.variables.department}</option></select></label>
    <label>Payroll Title Code*<input></label>
    <label>Payroll Title*<input value="${payrollTitle}"></label>
    <label>Request Acknowledged - In Progress<input type="checkbox"></label>
    <label>Timekeeper Name:*<input></label>
    <label>Last Day Worked*<input></label>
    <label>Separation Date (Last day actively employed)*<input></label>
    <label>Termination Effective Date*<input></label>
    <label>Submitted Termination Template<input type="checkbox"></label>
    <label>Transaction Number:*<input value="${transactionNumber}"></label>
    <label>Submitted Final Pay Request<input type="radio" name="finalPay"></label>
    <label>Does not need Final Pay (student employee)<input type="radio" name="finalPay"></label>
    <label>Does not need Final Pay (transfer employee)<input type="radio" name="finalPay"></label>
    <label>Other<input type="radio" name="finalPay"></label>
    <label>Timekeeper/Approver Comments:<textarea></textarea></label>
    <button>Save</button></div>
    <script>
      document.addEventListener("input", () => document.body.dataset.edited = "yes");
      for (const control of document.querySelectorAll("input,select,textarea")) {
        control.__reactPropsFixture = {};
        control.addEventListener("input", () => { control.__reactPropsFixture = {}; });
      }
    </script>`;
}

const checklist = (task: string) => `<p>PLEASE REVIEW AND COMPLETE CHECKLIST - ${task}</p>`;
const taskOne = checklist("Task 1");
const taskTwo = checklist("Task 2");

function twoTaskForm(instruction: string) {
  return documentForm().replace(taskOne, `${instruction}<section aria-label="Task 1"><h2>Task 1</h2>`)
    .replace("Transaction Number:*<input", 'Transaction Number:*<input id="current"')
    .replace("<button>", `</section><section aria-label="Task 2"><h2>Task 2</h2>
      <label>Task 2 review<input id="review" type="checkbox"></label>
      <span>Prior Transaction Number: T009991122</span></section><button>`) + `
    <script>
      const dialog = document.querySelector('[role="dialog"][aria-label="Action"]');
      const current = dialog.querySelector('[aria-label="Task 1"] #current');
      const review = dialog.querySelector('[aria-label="Task 2"] #review');
      const prior = dialog.querySelector("span");
      const save = dialog.querySelector("button");
      const count = key => sessionStorage.setItem(key, String(Number(sessionStorage.getItem(key)) + 1));
      if ([current, review, prior, save].every(node => node.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
        && !current.disabled && !review.disabled && current.value === "" && !review.checked && prior.innerText.includes("T009991122")
        && document.querySelectorAll("button").length === 1 && save.innerText === "Save" && !save.disabled) count("ready");
      for (const event of ["input", "change"]) document.addEventListener(event, e => count(e.target === review ? "reviewEdits" : "edits"));
      save.addEventListener("click", () => count("saves"));
    </script>`;
}

function saveVariables(): {
  actionId: string;
  status: string;
  data: Record<string, unknown>;
  documentId: string;
  timeZone: string;
  overriddenFields: string[];
} {
  return {
    actionId: TARGET.actionId,
    documentId: DOCUMENT_ID,
    status: "saved",
    timeZone: "America/Los_Angeles",
    overriddenFields: [],
    data: {
      JPYGckVxcf: { id: "dept", label: TARGET.variables.department },
      "2FlOeR5pd9": TARGET.variables.payrollTitleCode,
      sVmpq6tG9X: TARGET.variables.payrollTitle,
      xKRU6vmYSY: [{ id: "acknowledged" }],
      QGJ63YrCom: TARGET.variables.timekeeperName,
      ER1WhBzjcm: Date.UTC(2026, 5, 9),
      oEcp1xtQkj: Date.UTC(2026, 5, 10),
      DoWSfJhpRm: Date.UTC(2026, 5, 11),
      "6Ejy-1rfQJ": [{ id: "submitted" }],
      wPyuyY0wT0: TARGET.variables.transactionNumber,
      "8CXaCSIvx5": { id: "student" },
      J_upFRq074: TARGET.variables.timekeeperComments,
    },
  };
}

async function stageSave(variables: ReturnType<typeof saveVariables>, query = SAVE_QUERY) {
  const { driver, received: lookups } = await setupActionList();
  const payload = { operationName: "submitDocumentV2", query, variables };
  const forwarded: unknown[] = [];
  await context.route(DOCUMENT_URL, route => route.fulfill({
    contentType: "text/html",
    body: documentForm(),
  }));
  await context.route(GRAPHQL_URL, async route => {
    const received: unknown = route.request().postDataJSON();
    if (typeof received === "object" && received !== null
      && "operationName" in received && received.operationName === "OldActions") {
      await route.fallback();
      return;
    }
    forwarded.push(received);
    const observedEnvelope = isDeepStrictEqual(received, payload);
    await route.fulfill({ json: observedEnvelope
      ? { data: { submitDocumentV2: { status: "Ok", validations: null } } }
      : { errors: [{ message: "fixture received a different Save envelope" }] } });
  });
  await driver.stageSeparationFinalization(TARGET);
  await page.evaluate(({ graphqlUrl, payload }) => {
    const submit = async () => {
      try {
        await fetch(graphqlUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
      } catch { return; }
    };
    document.querySelector("button")?.addEventListener("click", () => { void submit(); });
  }, { graphqlUrl: GRAPHQL_URL, payload });
  const capability = mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => 30_000);
  return { driver, forwarded, lookups, payload, commit: () => driver.commit(KUALI_RRSS_SAVE_BUTTON, capability) };
}

function actionListEdge(number: string, id: string) {
  return {
    node: {
      id,
      type: "Task",
      createdAt: "1784000000000",
      handlerUrl: `/action/${id}`,
      display: { id: "RRSS Separation Request Form", documentTitle: number, type: "Task Form" },
      details: { serialNumber: number, documentId: DOCUMENT_ID, stepLabel: "Fixture" },
    },
  };
}

async function setupActionList(options: {
  initial?: string;
  links?: string;
  rowsUnchanged?: boolean;
  failure?: boolean;
  edges?: ReturnType<typeof actionListEdge>[];
} = {}) {
  const initial = options.initial ?? "";
  const received: unknown[] = [];
  await context.route(ACTION_LIST_URL, route => route.fulfill({
    contentType: "text/html",
    body: `
      <input aria-label="Search" value="${initial}">
      <button>GO</button>
      <div id="rows">${options.links ?? ""}</div>
      <script>
        let previous = ${JSON.stringify(initial)};
        document.querySelector("button").onclick = async () => {
          const query = document.querySelector("input").value;
          if (query === previous) return;
          previous = query;
          const response = await fetch(${JSON.stringify(GRAPHQL_URL)}, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              operationName: "OldActions",
              variables: { args: { skip: 0, limit: 25, sort: ["-createdAt"], query } },
              query: ${JSON.stringify(ACTION_LIST_QUERY)},
            }),
          });
          if (!response.ok) {
            document.querySelector("#neighbor")?.remove();
            return;
          }
          const { data } = await response.json();
          if (${String(options.rowsUnchanged ?? false)}) return;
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
    received.push(route.request().postDataJSON());
    const edges = options.edges ?? [actionListEdge(DOCUMENT_NUMBER, TARGET.actionId)];
    await route.fulfill({
      status: options.failure ? 500 : 200,
      json: options.failure ? { errors: [{ message: "fixture lookup failed" }] }
        : { data: { actions: { totalCount: edges.length, edges } } },
    });
  });
  return { driver: createKualiRrssDocumentDriver(() => undefined, page, systemClock), received };
}

describe("Kuali finalization safety", () => {
  it("resolves a filtered result by its exact document number", async () => {
    const { driver } = await setupActionList({
      links: '<a href="/neighbor">654321</a>',
      edges: [actionListEdge(DOCUMENT_NUMBER, TARGET.actionId), actionListEdge("9123456", "abcdef0123456789abcdef01")],
    });
    const observation = await driver.readActionListForDocument({ documentNumber: DOCUMENT_NUMBER });
    assert.deepEqual(observation.matchedLinks, [{ name: DOCUMENT_NUMBER, href: DOCUMENT_URL }]);
  });

  it("accepts the same rendered row when a fresh filter verifies its action ID", async () => {
    const { driver } = await setupActionList({
      links: `<a href="${DOCUMENT_URL}">${DOCUMENT_NUMBER}</a>`, rowsUnchanged: true,
    });
    const observation = await driver.readActionListForDocument({ documentNumber: DOCUMENT_NUMBER });
    assert.deepEqual(observation.matchedLinks, [{ name: DOCUMENT_NUMBER, href: DOCUMENT_URL }]);
  }, 25_000);

  it("gets a fresh filter when Kuali would skip the already selected search term", async () => {
    const { driver, received } = await setupActionList({
      initial: DOCUMENT_NUMBER, links: `<a href="${DOCUMENT_URL}">${DOCUMENT_NUMBER}</a>`, rowsUnchanged: true,
    });
    const observation = await driver.readActionListForDocument({ documentNumber: DOCUMENT_NUMBER });
    assert.deepEqual(observation.matchedLinks, [{ name: DOCUMENT_NUMBER, href: DOCUMENT_URL }]);
    assert.deepEqual(received, [DOCUMENT_NUMBER.slice(0, -1), DOCUMENT_NUMBER].map(query => ({
      operationName: "OldActions",
      variables: { args: { skip: 0, limit: 25, sort: ["-createdAt"], query } },
      query: ACTION_LIST_QUERY,
    })));
  }, 25_000);

  it("rejects stale exact links when a failed filter coincides with unrelated list churn", async () => {
    const { driver } = await setupActionList({
      links: `<a id="neighbor" href="/neighbor">654321</a><a href="${DOCUMENT_URL}">${DOCUMENT_NUMBER}</a>`,
      failure: true,
    });
    await assert.rejects(driver.readActionListForDocument({ documentNumber: DOCUMENT_NUMBER }), /outcome is unknown/u);
  });

  it("reports an unknown lookup when the Action List submits unreadable GraphQL", async () => {
    await context.route(ACTION_LIST_URL, route => route.fulfill({
      contentType: "text/html",
      body: `
        <input aria-label="Search">
        <button>GO</button>
        <a href="${DOCUMENT_URL}">${DOCUMENT_NUMBER}</a>
        <script>
          document.querySelector("button").onclick = () => fetch(${JSON.stringify(GRAPHQL_URL)}, {
            method: "POST", headers: { "content-type": "application/json" }, body: "{",
          });
        </script>`,
    }));
    await context.route(GRAPHQL_URL, route => route.fulfill({ status: 400 }));
    const driver = createKualiRrssDocumentDriver(() => undefined, page, systemClock);

    await assert.rejects(driver.readActionListForDocument({ documentNumber: DOCUMENT_NUMBER }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /outcome is unknown/u);
      assert.ok(error.cause instanceof Error);
      assert.equal(error.cause.message, "Kuali Action List GraphQL request body is unreadable");
      return true;
    });
  }, 25_000);

  it("allows a confirmed empty filter result even while an old exact row is still visible", async () => {
    const { driver } = await setupActionList({
      links: `<a href="${DOCUMENT_URL}">${DOCUMENT_NUMBER}</a>`, rowsUnchanged: true, edges: [],
    });
    const observation = await driver.readActionListForDocument({ documentNumber: DOCUMENT_NUMBER });
    assert.deepEqual(observation.matchedLinks, []);
    assert.deepEqual(observation.listedDocumentNumbers, []);
  }, 25_000);

  it("reports an unknown lookup when GO leaves a stale list without a proved match", async () => {
    await context.route(ACTION_LIST_URL, route => route.fulfill({
      contentType: "text/html",
      body: `
        <input aria-label="Search">
        <button>GO</button>
        <a href="/previous">123455</a>`,
    }));
    const driver = createKualiRrssDocumentDriver(() => undefined, page, systemClock);

    await assert.rejects(
      driver.readActionListForDocument({ documentNumber: DOCUMENT_NUMBER }),
      /Kuali Action List lookup for document 123456.*outcome is unknown/u,
    );
  }, 25_000);

  it("reports an unknown lookup when failed GO leaves an old exact-number row", async () => {
    await context.route(ACTION_LIST_URL, route => route.fulfill({
      contentType: "text/html",
      body: `
        <input aria-label="Search">
        <button>GO</button>
        <a href="${ACTION_LIST_URL}/abcdef0123456789abcdef01">${DOCUMENT_NUMBER}</a>`,
    }));
    const driver = createKualiRrssDocumentDriver(() => undefined, page, systemClock);

    await assert.rejects(
      driver.readActionListForDocument({ documentNumber: DOCUMENT_NUMBER }),
      /Kuali Action List lookup for document 123456.*outcome is unknown/u,
    );
  }, 25_000);

  it.each([taskOne, taskTwo, "", taskOne + taskTwo, checklist(""), checklist("Task 3"),
    checklist("Task 1 / Task 2"), checklist("Task 1 PLEASE REVIEW AND COMPLETE CHECKLIST - Task 2")])(
    "stages only for Task 1 with both control groups visible and instruction %j", async instruction => {
      const { driver, received } = await setupActionList();
      let active = taskOne;
      let visits = 0;
      await context.route(DOCUMENT_URL, route => {
        visits++;
        return route.fulfill({ contentType: "text/html", body: twoTaskForm(active) });
      });
      await page.goto(DOCUMENT_URL);
      assert.equal(kualiFinalizationVerdict(TARGET, await driver.readSavedSeparationFinalization(TARGET)).state, "absent");
      const intake = await driver.readSeparationDocument({ actionId: TARGET.actionId, documentNumber: DOCUMENT_NUMBER });
      assert.equal(intake.state === "read" && intake.document.finalTransactions.transactionNumber.state, "absent");
      active = instruction;
      const allowed = active === taskOne;
      const read = await driver.readSeparationDocument({ actionId: TARGET.actionId, documentNumber: DOCUMENT_NUMBER });
      assert.equal(read.state, allowed ? "read" : "document-unavailable");
      assert.equal((await driver.readSavedSeparationFinalization(TARGET)).state, allowed ? "absent" : "unknown");
      assert.equal(await page.evaluate(() => sessionStorage.getItem("edits")), null);
      if (allowed) {
        const staged = await driver.stageSeparationFinalization(TARGET);
        assert.equal(staged.stagedFields.transactionNumber, TARGET.variables.transactionNumber);
        assert.ok(await page.evaluate(() => Number(sessionStorage.getItem("edits")) > 0));
      } else {
        await assert.rejects(driver.stageSeparationFinalization(TARGET), /checklist/iu);
        assert.equal(await page.evaluate(() => sessionStorage.getItem("edits")), null);
        assert.equal(await page.locator("body").getAttribute("data-edited"), null);
        assert.deepEqual(await page.locator("input:checked, select option:checked:not(:first-child)").allTextContents(), []);
        assert.equal(await page.getByRole("textbox", { name: "Payroll Title*" }).inputValue(), "");
      }
      assert.equal(await page.locator("#current").inputValue(), allowed ? TARGET.variables.transactionNumber : "");
      assert.equal(await page.locator("#review").isChecked(), false);
      assert.equal(await page.evaluate(() => sessionStorage.getItem("reviewEdits")), null);
      assert.equal(await page.evaluate(() => Number(sessionStorage.getItem("ready"))), visits);
      assert.equal(await page.evaluate(() => sessionStorage.getItem("saves")), null);
      assert.deepEqual(received.map(request => typeof request === "object" && request !== null
        && "operationName" in request && request.operationName), ["OldActions"]);
    },
  );

  it.each(["heading", "field", "Save"])("refuses a detached %s before filling", async part => {
    const { driver } = await setupActionList();
    const boundary = part === "heading" ? "</p>" : part === "field" ? "<label>Payroll Title*" : "<button>Save";
    const body = documentForm().replace(boundary, "</div>" + boundary);
    await context.route(DOCUMENT_URL, route => route.fulfill({ contentType: "text/html", body }));
    await assert.rejects(driver.stageSeparationFinalization(TARGET), /Action|checklist/iu);
    assert.equal(await page.locator("body").getAttribute("data-edited"), null);
  });
  it.each(["nested", "replacement"])("refuses edits in a %s dialog", async variant => {
    const { driver } = await setupActionList();
    const body = variant === "nested"
      ? documentForm().replace("<label>Payroll Title Code*<input></label>", '<div role="dialog" aria-label="Foreign"><label>Payroll Title Code*<input></label></div>')
      : documentForm() + `<script>
        const field = document.querySelectorAll("input")[3];
        field.disabled = true;
        Object.defineProperty(field, "__hrautoStagedProps", { set() {
          setTimeout(() => {
            const action = document.querySelector("[role=dialog]");
            const copy = action.cloneNode(true);
            copy.querySelector("[disabled]").disabled = false;
            copy.querySelector("p").textContent = "PLEASE REVIEW AND COMPLETE CHECKLIST - Task 2";
            action.replaceWith(copy);
          }, 300);
        } });
      </script>`;
    await context.route(DOCUMENT_URL, route => route.fulfill({ contentType: "text/html", body }));
    await assert.rejects(driver.stageSeparationFinalization(TARGET));
    assert.equal(await page.getByRole("textbox", { name: "Payroll Title Code*" }).inputValue(), "");
    if (variant === "nested") assert.equal(await page.locator("body").getAttribute("data-edited"), null);
    else assert.match(await page.locator("p").innerText(), /Task 2/u);
  });

  it("stops filling when the checklist advances during the first edit", async () => {
    const { driver } = await setupActionList();
    const body = documentForm() + `<script>document.addEventListener("input", () => {
      document.querySelector("p").textContent = "PLEASE REVIEW AND COMPLETE CHECKLIST - Task 2";
    });</script>`;
    await context.route(DOCUMENT_URL, route => route.fulfill({ contentType: "text/html", body }));
    await assert.rejects(driver.stageSeparationFinalization(TARGET), /checklist/iu);
    assert.equal(await page.getByRole("textbox", { name: "Payroll Title Code*" }).inputValue(), "");
  });

  it("refuses Save when the staged checklist advances", async () => {
    const fixture = await stageSave(saveVariables());
    await page.locator("p").evaluate(node => { node.textContent = "PLEASE REVIEW AND COMPLETE CHECKLIST - Task 2"; });
    await assert.rejects(fixture.commit(), /checklist/iu);
    assert.deepEqual(fixture.forwarded, []);
  });
  it.each(["transient task", "persistent task", "renamed button", "external label"])("blocks the Save handler after pointerdown with %s", async variant => {
    const fixture = await stageSave(saveVariables());
    await page.getByRole("button", { name: "Save" }).evaluate((button, change) => {
      const label = document.createElement("span");
      label.id = "other-action";
      label.textContent = "Mark Complete";
      document.body.append(label);
      button.addEventListener("click", () => {
        document.body.dataset.wrongTask = "clicked";
        const instruction = document.querySelector("p");
        if (instruction && change === "transient task") instruction.textContent = "PLEASE REVIEW AND COMPLETE CHECKLIST - Task 1";
      }, true);
      button.addEventListener("pointerdown", () => {
        if (change === "external label") return button.setAttribute("aria-labelledby", label.id);
        if (change === "renamed button") return button.setAttribute("aria-label", "Mark Complete");
        const instruction = document.querySelector("p");
        if (instruction) instruction.textContent = "PLEASE REVIEW AND COMPLETE CHECKLIST - Task 2";
      });
    }, variant);
    await assert.rejects(fixture.commit(), /checklist/iu);
    assert.equal(await page.locator("body").getAttribute("data-wrong-task"), null);
    assert.deepEqual(fixture.forwarded, []);
  });

  it("reports a different saved number as a conflict requiring review", async () => {
    await context.route(DOCUMENT_URL, route => route.fulfill({
      contentType: "text/html",
      body: documentForm("T009991122"),
    }));
    await page.goto(DOCUMENT_URL);
    const driver = createKualiRrssDocumentDriver(() => undefined, page, systemClock);

    const verdict = kualiFinalizationVerdict(TARGET, await driver.readSavedSeparationFinalization(TARGET));
    assert.equal(verdict.state, "unknown");
    assert.match(verdict.reason, /finalization conflict.*different saved transaction number.*review/iu);
  });

  it("refuses to stage if partial finalization appears after a proved absence", async () => {
    let payrollTitle = "";
    const { driver } = await setupActionList();
    await context.route(DOCUMENT_URL, route => route.fulfill({
      contentType: "text/html",
      body: documentForm("", payrollTitle),
    }));
    await page.goto(DOCUMENT_URL);
    assert.equal(kualiFinalizationVerdict(TARGET, await driver.readSavedSeparationFinalization(TARGET)).state, "absent");

    payrollTitle = "Prior title";
    await assert.rejects(driver.stageSeparationFinalization(TARGET), /finalization conflict.*partial.*review/iu);
    assert.equal(await page.getByRole("textbox", { name: "Payroll Title*" }).inputValue(), "Prior title");
    const verdict = kualiFinalizationVerdict(TARGET, await driver.readSavedSeparationFinalization(TARGET));
    assert.equal(verdict.state, "unknown");
    assert.match(verdict.reason, /finalization conflict.*partial.*review/iu);
  });

  it("refuses to stage if the fresh Action List shows a different action for the document", async () => {
    const { driver } = await setupActionList({
      edges: [actionListEdge(DOCUMENT_NUMBER, "abcdef0123456789abcdef01")],
    });
    await assert.rejects(driver.stageSeparationFinalization(TARGET), /staging could not verify the requested action/u);
    assert.equal(page.url(), ACTION_LIST_URL);
  });

  it("refuses a different employee's document before interacting with fields or Save", async () => {
    const { driver } = await setupActionList();
    await context.route(DOCUMENT_URL, route => route.fulfill({
      contentType: "text/html",
      body: `${documentForm("", "", "10800001")}
        <script>
          document.body.dataset.fieldInteractions = "0";
          document.body.dataset.saveClicks = "0";
          for (const event of ["focusin", "input", "change", "click"]) {
            document.addEventListener(event, ({ target }) => {
              if (target instanceof Element && target.matches("input, select, textarea")) {
                document.body.dataset.fieldInteractions++;
              }
            });
          }
          document.querySelector("button").addEventListener("click", () => {
            document.body.dataset.saveClicks++;
          });
        </script>`,
    }));

    const call = invocation(stageSeparationFinalizationTask, TARGET, driver);
    await assert.rejects(call.run(), (error: unknown) => error instanceof TaskError
      && error.code === "subject-mismatch");
    assert.equal(await page.locator("body").getAttribute("data-save-clicks"), "0");
    assert.equal(await page.locator("body").getAttribute("data-field-interactions"), "0");
  });

  it("blocks a Save for a different action before the request is forwarded", async () => {
    const variables = { ...saveVariables(), actionId: "abcdef0123456789abcdef01" };
    const fixture = await stageSave(variables);
    await assert.rejects(fixture.commit(), /save targeted action/iu);
    assert.deepEqual(fixture.forwarded, []);

    const retry = await page.evaluate(({ url, payload }) => fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }).then(() => "answered", () => "aborted"), { url: GRAPHQL_URL, payload: fixture.payload });
    assert.equal(retry, "aborted");
    assert.deepEqual(fixture.forwarded, []);
  });

  it("blocks a Save missing a staged field before the request is forwarded", async () => {
    const variables = saveVariables();
    delete variables.data["wPyuyY0wT0"];
    const fixture = await stageSave(variables);
    await assert.rejects(fixture.commit(), /staged.*(?:transactionNumber|wPyuyY0wT0)/iu);
    assert.deepEqual(fixture.forwarded, []);
  });

  it("blocks a Save for a different document ID even when the action ID matches", async () => {
    const fixture = await stageSave({ ...saveVariables(), documentId: "another-document-id" });
    await assert.rejects(fixture.commit(), /save targeted a different document ID/iu);
    assert.deepEqual(fixture.forwarded, []);
    assert.equal(fixture.lookups.length, 1);
  });

  it("blocks a submission that would advance the workflow", async () => {
    const fixture = await stageSave({ ...saveVariables(), status: "submitted" });
    await assert.rejects(fixture.commit(), /save status/u);
    assert.deepEqual(fixture.forwarded, []);
  });

  it.each([
    ["a missing executable document", ""],
    ["a mislabeled mutation", SAVE_QUERY.replace("  submitDocumentV2(", "  advanceDocument(")],
    ["an additional root mutation", `${SAVE_QUERY.slice(0, -1)}  advanceDocument { status }\n}`],
    ["a substituted action argument", SAVE_QUERY.replace("actionId: $actionId", "actionId: $documentId")],
  ])("blocks %s before forwarding", async (_description, query) => {
    const fixture = await stageSave(saveVariables(), query);
    await assert.rejects(fixture.commit(), /save shape|Save operation/u);
    assert.deepEqual(fixture.forwarded, []);
  });

  it("blocks unexpected variables in the Save envelope", async () => {
    const variables = { ...saveVariables(), extensions: { unexpected: true } };
    const fixture = await stageSave(variables);
    await assert.rejects(fixture.commit(), /save shape/u);
    assert.deepEqual(fixture.forwarded, []);
  });

  it("forwards one valid Save and still requires persisted values after reload", async () => {
    const variables = saveVariables();
    const fixture = await stageSave(variables);
    assert.deepEqual(fixture.forwarded, []);
    assert.equal((await fixture.commit()).performed, true);
    assert.deepEqual(fixture.forwarded, [fixture.payload]);
    assert.equal(kualiFinalizationVerdict(TARGET, await fixture.driver.readSavedSeparationFinalization(TARGET)).state, "absent");
    assert.deepEqual(fixture.forwarded, [fixture.payload]);
  });
});
