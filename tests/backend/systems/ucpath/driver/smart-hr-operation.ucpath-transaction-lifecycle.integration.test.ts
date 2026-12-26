import { singleResultAutoDrillPage } from "../../../../support/helpers/ucpath-findings-page.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { describe, it, vi } from "vitest";
import { scanTerminationTransactionsOnPage } from "../../../../../src/backend/systems/ucpath/driver/smart-hr-operation.js";
import { EidSchema, IsoInstantSchema } from "../../../../../src/rules/identity/ids.js";
import { createDeterministicUcpathDriverRow } from "../../../../support/helpers/ucpath-pending-row-fixtures.js";

const EID = EidSchema.parse("10203262");
const OBSERVED_AT = IsoInstantSchema.parse("2026-08-28T19:00:00.000Z");
const { transactionRow } = createDeterministicUcpathDriverRow(EID);

function timeoutError(message: string): Error {
  const error = new Error(message);
  error.name = "TimeoutError";
  return error;
}

function indeterminateSearchPage(
  evaluate: () => Promise<unknown>,
  settlementFailure: () => Error = () => timeoutError("fixture settlement wait expired"),
): Page {
  const locator = (selector: string) => {
    const value = {
      first: () => value,
      inputValue: async () => selector.endsWith("EMPLID") ? EID : selector.includes("$op") ? "2" : "",
      locator: () => ({ innerText: async () => "Equals" }),
      fill: async () => undefined,
      selectOption: async () => [],
      click: async () => undefined,
      count: async () => 0,
      isVisible: async () => false,
      waitFor: async () => {
        if (
          selector.startsWith('tr[id^="trPTS_CFG_CL_STD_RSL"]')
          || selector === "#UC_SS_TRANSACT_UC_TRANSACT_ID"
        ) {
          throw settlementFailure();
        }
      },
    };
    return value;
  };
  return {
    goto: async () => null,
    locator,
    getByRole: () => ({ click: async () => undefined, isChecked: async () => false }),
    getByText: () => {
      const value = {
        first: () => value,
        count: async () => 0,
        isVisible: async () => false,
        waitFor: async () => { throw settlementFailure(); },
      };
      return value;
    },
    evaluate,
    waitForFunction: async () => { throw settlementFailure(); },
  } as unknown as Page;
}


describe("SS Smart HR transaction scan", () => {
  it("settles visible rows, auto-detail and empty states after tsx browser serialization, but rejects hidden signals", async () => {
    const root = fileURLToPath(new URL("../../../../..", import.meta.url));
    const browserPredicateSource = JSON.parse(execFileSync(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e", `
        import { scanTerminationTransactionsOnPage } from "./src/backend/systems/ucpath/driver/smart-hr-operation.ts";
        let captured;
        let checkedCase = false;
        const locator = {
          first() { return this; }, async waitFor() {}, async fill() {},
          async selectOption() {}, async click() {}, async count() { return 0; },
          async isVisible() { return false; },
        };
        await scanTerminationTransactionsOnPage(() => undefined, {
          async goto() {},
          getByRole(role, options) {
            return { ...locator, async isChecked() {
              checkedCase = role === "checkbox" && options.name === "Case Sensitive";
              return false;
            } };
          },
          locator(selector) { return { ...locator,
            async inputValue() { return selector.endsWith("EMPLID") ? "10800000" : selector.includes("$op") ? "2" : ""; },
            locator() { return { async innerText() { return "Equals"; } }; },
          }; }, getByText() { return locator; },
          async waitForFunction(callback) { captured = callback.toString(); throw Error("captured"); },
        }, { emplId: "10800000" }, "2026-09-07T00:00:00.000Z");
        if (!checkedCase) throw Error("the employee search did not verify Case Sensitive");
        if (captured === undefined) throw Error("settlement callback was not reached");
        process.stdout.write(JSON.stringify(captured));
      `,
    ], { cwd: root, encoding: "utf8" })) as string;
    for (const [label, page, expected] of [
      ["detail", singleResultAutoDrillPage({ browserPredicateSource }), "read"],
      ["rows", singleResultAutoDrillPage({ receiptCount: 0, coPresent: "row", browserPredicateSource }), "read"],
      ["empty", singleResultAutoDrillPage({ receiptCount: 0, coPresent: "empty", browserPredicateSource }), "read"],
      ["hidden detail", singleResultAutoDrillPage({ browserPredicateSource, autoReceiptVisible: false }), "unreadable"],
    ] as const) {
      const scan = await scanTerminationTransactionsOnPage(() => undefined, page, { emplId: EID }, OBSERVED_AT);
      assert.equal(scan.state, expected, scan.state === "unreadable" ? `${label}: ${scan.reason}` : label);
    }
  });

  it("reads the one transaction when PeopleSoft auto-drills a single search result", async () => {
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage(),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.deepEqual(scan, {
      state: "read",
      emplId: EID,
      rows: [transactionRow()],
      scannedRowCount: 1,
      observedAt: OBSERVED_AT,
    });
  });

  it("refuses an auto-drilled detail page without one stable transaction id", async () => {
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({ transactionId: "not-a-transaction" }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /result identity does not match/u);
    assert.doesNotMatch(scan.reason, /rendered neither a result row/u);
  });

  it("refuses ambiguous transaction-id controls on an auto-drilled detail page", async () => {
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({ transactionId: "T009000001", receiptCount: 2 }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /auto-drilled detail exposed 2 transaction-id controls/u);
    assert.doesNotMatch(scan.reason, /rendered neither a result row/u);
  });

  it("refuses when the bound auto-drill reread resolves another transaction", async () => {
    const requestedId = "T009000001";
    const renderedId = "T009000999";
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({ transactionId: requestedId, rereadTransactionId: renderedId }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /detail identity differs from its bound result row/u);
    assert.match(scan.reason, /refusing to read one transaction as another/u);
    assert.ok(scan.reason.includes(requestedId));
    assert.ok(scan.reason.includes(renderedId));
  });

  it("refuses a co-present result row and auto-drilled detail as an ambiguous settlement", async () => {
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({ transactionId: "T009000001", coPresent: "row" }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /settled in 2 states/u);
  });

  it("refuses a co-present no-results marker and detail rather than manufacturing absence", async () => {
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({ transactionId: "T009000001", coPresent: "empty" }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /settled in 2 states/u);
  });

  it("returns an empty read only for one visible current no-results marker", async () => {
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({ transactionId: "", receiptCount: 0, coPresent: "empty" }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.deepEqual(scan, {
      state: "read",
      emplId: EID,
      rows: [],
      scannedRowCount: 0,
      observedAt: OBSERVED_AT,
    });
  });

  it("refuses duplicate no-results markers", async () => {
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({
        transactionId: "",
        receiptCount: 0,
        coPresent: "empty",
        resultRowTexts: [""],
        bodyText: "",
        resultRowVisibilities: [true],
        noResultsCount: 2,
      }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /exposed 2 no-results markers/u);
  });

  it("refuses a hidden no-results marker rather than manufacturing absence", async () => {
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({
        transactionId: "",
        receiptCount: 0,
        coPresent: "empty",
        resultRowTexts: [""],
        bodyText: "",
        resultRowVisibilities: [true],
        noResultsVisible: false,
      }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /rendered neither a result row/u);
  });

  it("refuses a populated result grid whose rows expose no stable transaction id", async () => {
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({ transactionId: "", receiptCount: 0, coPresent: "row" }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /result identity does not match/u);
  });

  for (const staleState of ["row", "empty", "detail"] as const) {
    it(`refuses a stale ${staleState} marker present before the current search`, async () => {
      const transactionId = staleState === "detail" ? "T009000001" : "";
      const scan = await scanTerminationTransactionsOnPage(() => undefined,
        singleResultAutoDrillPage({ transactionId, receiptCount: staleState === "detail" ? 1 : 0, preExisting: staleState }),
        { emplId: EID },
        OBSERVED_AT,
      );

      assert.equal(scan.state, "unreadable");
      if (scan.state !== "unreadable") return;
      assert.match(scan.reason, /before the current search was submitted/u);
    });
  }

  it("reads one stable transaction id from each populated result row", async () => {
    const firstId = "T009000001";
    const secondId = "T009000002";
    const firstFacts = {
      approvalStatus: "Pending",
      startDate: "06/11/2026",
      action: "TER",
      displayedName: "Person, First",
    } as const;
    const secondFacts = {
      approvalStatus: "Approved",
      startDate: "06/12/2026",
      action: "HIR",
      displayedName: "Person, Second",
    } as const;
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({
        transactionId: firstId,
        receiptCount: 0,
        coPresent: "row",
        resultRowTexts: [`Transaction ${firstId}`, `Transaction ${secondId}`],
        bodyText: `${firstId} ${secondId}`,
        resultRowVisibilities: [true, true],
        detailFacts: { [firstId]: firstFacts, [secondId]: secondFacts },
      }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "read");
    if (scan.state !== "read") return;
    assert.deepEqual(scan, {
      state: "read",
      emplId: EID,
      rows: [
        transactionRow({ transactionId: firstId, ...firstFacts }),
        transactionRow({ transactionId: secondId, ...secondFacts }),
      ],
      scannedRowCount: 2,
      observedAt: OBSERVED_AT,
    });
  });

  it("filters a requested transaction only after reading every exact result detail", async () => {
    const firstId = "T009000001", secondId = "T009000002";
    const events: string[] = [];
    const page = singleResultAutoDrillPage({ transactionId: firstId, receiptCount: 0, coPresent: "row", resultRowTexts: [firstId, secondId], events });
    const opened = vi.spyOn(page, "goto");
    const scan = await scanTerminationTransactionsOnPage(() => undefined, page, { emplId: EID, transactionId: secondId }, OBSERVED_AT);
    assert.equal(scan.state, "read"); if (scan.state !== "read") throw new Error("read required");
    assert.deepEqual(scan.rows.map(row => row.transactionId), [secondId]);
    assert.equal(scan.scannedRowCount, 1);
    assert.equal(opened.mock.calls.length, 1);
    assert.equal(opened.mock.calls.some(([url]) => url.includes("UC_TRANSACT_ID=")), false);
    assert.deepEqual(events.filter(event => event.startsWith("drill:")), [`drill:${firstId}`, `drill:${secondId}`]);
  });

  it("returns no requested row when the complete population contains a different transaction", async () => {
    const firstId = "T009000001";
    const page = singleResultAutoDrillPage({ transactionId: firstId });
    const opened = vi.spyOn(page, "goto");
    const scan = await scanTerminationTransactionsOnPage(() => undefined, page, { emplId: EID, transactionId: "T999999999" }, OBSERVED_AT);
    assert.equal(scan.state, "read"); if (scan.state !== "read") throw new Error("read required");
    assert.deepEqual(scan.rows, []);
    assert.equal(opened.mock.calls.some(([url]) => url.includes("UC_TRANSACT_ID=")), false);
  });

  it("refuses a keyed result-row reread whose receipt is absent", async () => {
    const transactionId = "T009000001";
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({
        transactionId,
        receiptCount: 0,
        coPresent: "row",
        resultRowTexts: [transactionId],
        bodyText: transactionId,
        resultRowVisibilities: [true],
        keyedReceiptPresent: false,
      }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /fixture keyed detail receipt unavailable/u);
  });

  it("refuses a keyed result-row reread whose receipt is present but hidden", async () => {
    const transactionId = "T009000001";
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({
        transactionId,
        receiptCount: 0,
        coPresent: "row",
        resultRowTexts: [transactionId],
        bodyText: transactionId,
        resultRowVisibilities: [true],
        keyedReceiptVisible: false,
      }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /fixture keyed detail receipt unavailable/u);
  });

  it("refuses a row with no id even when an unrelated body id masks the count", async () => {
    const unrelatedId = "T009000002";
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({
        transactionId: unrelatedId,
        receiptCount: 0,
        coPresent: "row",
        resultRowTexts: ["Transaction identity unavailable"],
        bodyText: unrelatedId,
      }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /result identity does not match/u);
  });

  it("refuses duplicate transaction ids across distinct result rows", async () => {
    const duplicateId = "T009000001";
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({
        transactionId: duplicateId,
        receiptCount: 0,
        coPresent: "row",
        resultRowTexts: [duplicateId, duplicateId],
        bodyText: `${duplicateId} T009000002`,
      }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /repeats transaction IDs/u);
  });

  it("refuses a result set containing a hidden row", async () => {
    const firstId = "T009000001";
    const secondId = "T009000002";
    const scan = await scanTerminationTransactionsOnPage(() => undefined,
      singleResultAutoDrillPage({
        transactionId: firstId,
        receiptCount: 0,
        coPresent: "row",
        resultRowTexts: [firstId, secondId],
        bodyText: `${firstId} ${secondId}`,
        resultRowVisibilities: [true, false],
      }),
      { emplId: EID },
      OBSERVED_AT,
    );

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /result row was not visible/u);
  });

  it("preserves an early settlement failure without attempting diagnostic capture", async () => {
    let evaluationCount = 0;
    const page = indeterminateSearchPage(
      async () => {
        evaluationCount += 1;
        throw new Error("diagnostic evaluation must not run");
      },
      () => new Error("fixture page closed during settlement"),
    );

    const scan = await scanTerminationTransactionsOnPage(() => undefined, page, { emplId: EID }, OBSERVED_AT);

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.equal(
      scan.reason,
      "the SS Smart HR transaction scan failed: fixture page closed during settlement",
    );
    assert.deepEqual(scan.diagnostic, {
      state: "not-attempted",
      cause: "not-indeterminate-settlement",
    });
    assert.equal(evaluationCount, 0);
  });

  it("retains the settlement timeout and returns only redacted diagnostic facts", async () => {
    const page = indeterminateSearchPage(async () => ({
      state: "captured",
      banner: "positive-count",
      oldRowCount: 2,
      route: "ss-smart-hr-search",
      iframeCount: 0,
      errorRegionCount: 0,
      searchVisible: true,
      searchEnabled: true,
    }));

    const scan = await scanTerminationTransactionsOnPage(() => undefined, page, { emplId: EID }, OBSERVED_AT);

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.doesNotMatch(scan.reason, new RegExp(String(EID), "u"));
    assert.doesNotMatch(scan.reason, new RegExp(String(EID).slice(-4), "u"));
    assert.match(scan.reason, /SS Smart HR transaction scan/u);
    assert.match(
      scan.reason,
      /SS Smart HR search rendered neither a result row, an auto-drilled transaction detail, nor PeopleSoft's no-results marker/u,
    );
    assert.match(scan.reason, /45000ms/u);
    assert.deepEqual(Reflect.get(scan, "diagnostic"), {
      state: "captured",
      banner: "positive-count",
      oldRowCount: 2,
      route: "ss-smart-hr-search",
      iframeCount: 0,
      errorRegionCount: 0,
      searchVisible: true,
      searchEnabled: true,
    });
  });

  it("keeps the settlement timeout primary when diagnostic evaluation fails", async () => {
    const page = indeterminateSearchPage(async () => {
      throw new Error("raw evaluation failure that must not escape");
    });

    const scan = await scanTerminationTransactionsOnPage(() => undefined, page, { emplId: EID }, OBSERVED_AT);

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.equal(
      scan.reason,
      "the SS Smart HR transaction scan failed: the SS Smart HR search "
      + "rendered neither a result row, an auto-drilled transaction detail, nor PeopleSoft's "
      + "no-results marker within 45000ms",
    );
    assert.deepEqual(Reflect.get(scan, "diagnostic"), {
      state: "capture-failed",
      cause: "page-evaluation-failed",
    });
    assert.equal(JSON.stringify(scan).includes("raw evaluation failure"), false);
  });

  it("returns capture-failed when diagnostic evaluation does not settle", async () => {
    vi.useFakeTimers();
    try {
      const page = indeterminateSearchPage(
        async () => await new Promise<never>(() => undefined),
      );
      const scanPromise = scanTerminationTransactionsOnPage(() => undefined, page, { emplId: EID }, OBSERVED_AT);
      await vi.advanceTimersByTimeAsync(0);
      const outcomePromise = Promise.race([
        scanPromise.then((scan) => ({ state: "settled" as const, scan })),
        new Promise<{ readonly state: "still-pending" }>((resolve) => {
          setTimeout(() => { resolve({ state: "still-pending" }); }, 2_000);
        }),
      ]);

      await vi.advanceTimersByTimeAsync(2_000);
      const outcome = await outcomePromise;

      assert.equal(outcome.state, "settled");
      if (outcome.state !== "settled") return;
      assert.equal(outcome.scan.state, "unreadable");
      if (outcome.scan.state !== "unreadable") return;
      assert.equal(
        outcome.scan.reason,
        "the SS Smart HR transaction scan failed: the SS Smart HR search "
        + "rendered neither a result row, an auto-drilled transaction detail, nor PeopleSoft's "
        + "no-results marker within 45000ms",
      );
      assert.deepEqual(outcome.scan.diagnostic, {
        state: "capture-failed",
        cause: "page-evaluation-failed",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks unreadable failures outside settlement as diagnostic capture not attempted", async () => {
    const page = {
      goto: async () => { throw new Error(`search page navigation failed for ${EID}, suffix ${String(EID).slice(-4)}, transaction T1234567`); },
    } as unknown as Page;

    const scan = await scanTerminationTransactionsOnPage(() => undefined, page, { emplId: EID }, OBSERVED_AT);

    assert.equal(scan.state, "unreadable");
    if (scan.state !== "unreadable") return;
    assert.match(scan.reason, /search page navigation failed/u);
    assert.ok(scan.reason.includes(String(EID)));
    assert.ok(scan.reason.includes("transaction T1234567"));
    assert.deepEqual(scan.diagnostic, {
      state: "not-attempted",
      cause: "not-indeterminate-settlement",
    });
  });
});
