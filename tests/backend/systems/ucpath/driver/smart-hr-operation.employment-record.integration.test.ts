import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { describe, it } from "vitest";
import { WriteParkedError } from "../../../../../src/backend/runtime/writes/write-sequencer.js";
import { ucpathSmartHrOperations } from "../../../../../src/backend/systems/ucpath/driver/smart-hr-operation.js";
import { ucpathElementById } from "../../../../../src/backend/systems/ucpath/driver/registry-locators.js";
import { ucpathTerminationFilingPresence, ucpathTerminationVerdict } from "../../../../../src/backend/systems/ucpath/termination-verdict.js";
import {
  UCPATH_SMART_HR_DETAILS_EID_INPUT, UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON,
  UCPATH_SMART_HR_CONTINUE_BUTTON, UCPATH_SMART_HR_LAST_DATE_WORKED_INPUT,
  UCPATH_SMART_HR_CREATE_TRANSACTION_BUTTON, UCPATH_SMART_HR_TERMINATION_STAGED,
  UCPATH_SMART_HR_REASON_CODE_SELECT, UcpathTerminationTargetSchema,
} from "../../../../../src/models/ui/ucpath-smart-hr-termination.js";
import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
import { FingerprintSchema, PositiveIntSchema, IsoInstantSchema, type ElementId } from "../../../../../src/rules/identity/ids.js";
import { assertTerminationReceipt } from "../../../../../src/rules/separations/index.js";
import {
  TERMINATION_IDEMPOTENCY_KEY,
  TERMINATION_NODE,
  compositionClaimRunning,
  compositionContext,
  compositionHarness,
  compositionQueuedRun,
} from "../../../../support/helpers/separations-composition-fixtures.js";
import { createDeterministicUcpathDriverRow } from "../../../../support/helpers/ucpath-pending-row-fixtures.js";

const input = UcpathTerminationTargetSchema.parse({ emplId: "10800000", expectedName: "Deterministic Person",
  emplRecord: "4", effectiveDate: "06/11/2026", template: "UC_VOL_TERM", reasonCode: "Resign - No Reason Given",
  lastDateWorked: "06/10/2026", initiatorComments: "Synthetic approved separation" });
const observedAt = "2026-08-13T10:18:00.000Z";

function selector(id: ElementId): string {
  const recipe = ucpathElementById(id).locator;
  assert.equal(recipe.kind, "css");
  if (recipe.kind !== "css") throw new Error("fixture expects the registered CSS control");
  return recipe.selector;
}

function wizard(observedRecord: string, options: { changeOnContinue?: string; eid?: string; date?: string; transactionId?: string; checked?: boolean } = {}) {
  const events: string[] = [];
  const values = new Map<string, string>([
    ["#HR_TBH_WRK_EMPL_RCD_CHAR", observedRecord],
    ["#HR_TBH_WRK_JOB_EFFDT", options.date ?? input.effectiveDate],
    ["#UC_SS_TRANSACT_UC_TRANSACT_ID", options.transactionId ?? "NEW"],
  ]);
  let checked = options.checked ?? false;
  if (checked) values.set(selector(UCPATH_SMART_HR_LAST_DATE_WORKED_INPUT), "06/09/2026");
  function locator(key: string) {
    return {
      waitFor: async () => undefined,
      fill: async (value: string) => { events.push(`fill:${key}`); values.set(key, value); },
      inputValue: async () => {
        events.push(`read:${key}`);
        const value = values.get(key);
        if (value === undefined) throw new Error(`fixture has no value for ${key}`);
        return value;
      },
      innerText: async () => "Deterministic Person",
      evaluate: async () => key === selector(UCPATH_SMART_HR_REASON_CODE_SELECT)
        ? [{ value: "RES", label: input.reasonCode }] : true,
      selectOption: async () => { events.push(`select:${key}`); return ["RES"]; },
      click: async () => {
        events.push(`click:${key}`);
        if (key === selector(UCPATH_SMART_HR_CONTINUE_BUTTON) && options.changeOnContinue) values.set(options.changeOnContinue, "changed");
      },
      isChecked: async () => checked,
      check: async () => { events.push(`check:${key}`); checked = true; },
      blur: async () => undefined,
    };
  }
  const page = { locator, goto: async () => null, keyboard: { press: async () => {
    if (options.eid !== undefined) values.set(selector(UCPATH_SMART_HR_DETAILS_EID_INPUT), options.eid);
  } } } as unknown as Page;
  return { page, events };
}

describe("actual termination staging employment record", () => {
  it.each(["", "10800001"])("refuses a resolved Employee ID of %j before filling", async eid => {
    const w = wizard("4", { eid });
    await assert.rejects(ucpathSmartHrOperations.stageTermination(() => undefined, w.page, input, observedAt), /Employee ID/u);
    assert.equal(w.events.some(event => event.startsWith("select:") || event.startsWith("check:")), false);
  });

  const fields = ["HR_TBH_WRK_EMPLID_PROMPT2", "HR_TBH_WRK_EMPL_RCD_CHAR", "HR_TBH_WRK_JOB_EFFDT"];
  it.each(fields)("leaves Information untouched when %s changes on Continue", async field => {
    const w = wizard("4", { changeOnContinue: `#${field}` });
    await assert.rejects(ucpathSmartHrOperations.stageTermination(() => undefined, w.page, input, observedAt));
    const continued = w.events.indexOf(`click:${selector(UCPATH_SMART_HR_CONTINUE_BUTTON)}`);
    assert.ok(continued >= 0);
    assert.deepEqual(w.events.slice(continued + 1).filter(event => /^(fill|check|select):/u.test(event)), []);
  });

  it.each(fields)("blocks the Submit handler if %s changes on pointerdown", submitJob);
  it("dispatches Submit for an unchanged job", () => submitJob("unchanged"));

  async function submitJob(field: string) {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const change = field === "unchanged" ? "" : `document.getElementById('${field}').value=''`;
      await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `
        <input id="HR_TBH_WRK_TBH_TMPL_ID"><input id="UC_HR_TBH_WRK_TRANSACTION_DATE"><button id="HR_TBH_WRK_TBH_ADD">Create</button>
        <input id="HR_TBH_WRK_EMPLID_PROMPT2"><span id="PERSON_NAME_NAME_DISPLAY">Deterministic Person</span>
        <input id="HR_TBH_WRK_EMPL_RCD_CHAR" value="4"><input id="HR_TBH_WRK_JOB_EFFDT" value="06/11/2026">
        <select id="HR_TBH_WRK_ACTION_REASON"><option value="RES">${input.reasonCode}</option></select>
        <button id="HR_TBH_WRK_TBH_NEXT">Continue</button><input type="checkbox" id="HR_TBH_SCR_WRK_TBH_CHK2$0">
        <input id="HR_TBH_SCR_WRK_TBH_DATE$0"><textarea id="HR_TBH_WRK_DESCRLONG_NOTES"></textarea><textarea id="UC_SS_TRANSACT_COMMENTS"></textarea>
        <span id="UC_SS_TRANSACT_UC_TRANSACT_ID">NEW</span><div id="result"></div>
        <button id="HR_TBH_WRK_TBH_SAVE" onpointerdown="${change}"
          onclick="document.getElementById('result').textContent='submitted'">Submit</button>` }));
      await ucpathSmartHrOperations.stageTermination(() => undefined, page, input, observedAt);
      const capability = mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => 5000);
      const submit = ucpathSmartHrOperations.commit(() => undefined, page, UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON, capability);
      if (field === "unchanged") {
        assert.equal((await submit).performed, true);
        assert.equal(await page.locator("#result").textContent(), "submitted");
        return;
      }
      await assert.rejects(submit);
      assert.equal(await page.locator("#result").textContent(), "");
      assert.equal(await page.locator(`#${field}`).inputValue(), "");
    } finally {
      await browser.close();
    }
  }
  for (const record of ["0", "", "   "]) {
    it(`refuses observed record ${JSON.stringify(record)} before continuing the wizard`, async () => {
      const w = wizard(record);
      await assert.rejects(ucpathSmartHrOperations.stageTermination(() => undefined, w.page, input, observedAt), /employment record/iu);
      assert.equal(w.events.includes(`click:${selector(UCPATH_SMART_HR_CONTINUE_BUTTON)}`), false);
      assert.equal(w.events.includes(`fill:${selector(UCPATH_SMART_HR_LAST_DATE_WORKED_INPUT)}`), false);
      assert.equal(w.events.includes("fill:#HR_TBH_WRK_EMPL_RCD_CHAR"), false);
    });
  }
  it("retains the matching observed record without selecting a record", async () => {
    const w = wizard("4");
    const staging = await ucpathSmartHrOperations.stageTermination(() => undefined, w.page, input, observedAt);
    assert.equal(staging.observedEmplRecord, "4");
    assert.ok(w.events.includes("read:#HR_TBH_WRK_JOB_EFFDT"));
    assert.equal(w.events.includes("fill:#HR_TBH_WRK_JOB_EFFDT"), false);
    assert.equal(w.events.includes(`click:${selector(UCPATH_SMART_HR_CONTINUE_BUTTON)}`), true);
    assert.equal(w.events.includes("fill:#HR_TBH_WRK_EMPL_RCD_CHAR"), false);
    assert.deepEqual(w.events.filter(event => event.startsWith("click:")), [
      `click:${selector(UCPATH_SMART_HR_CREATE_TRANSACTION_BUTTON)}`,
      `click:${selector(UCPATH_SMART_HR_CONTINUE_BUTTON)}`,
    ]);
    assert.equal(staging.stagedPageState, UCPATH_SMART_HR_TERMINATION_STAGED);
    assert.equal(staging.transactionIdDisplay, "NEW");
  });

  it("refuses a different derived effective date before Continue without filling it", async () => {
    const w = wizard("4", { date: "06/12/2026" });
    await assert.rejects(ucpathSmartHrOperations.stageTermination(() => undefined, w.page, input, observedAt),
      /derived job effective date.*06\/12\/2026/u);
    assert.equal(w.events.includes("fill:#HR_TBH_WRK_JOB_EFFDT"), false);
    assert.equal(w.events.includes(`click:${selector(UCPATH_SMART_HR_CONTINUE_BUTTON)}`), false);
  });

  it("keeps a checked override and replaces the prefilled last day with the requested day", async () => {
    const w = wizard("4", { checked: true });
    const staging = await ucpathSmartHrOperations.stageTermination(() => undefined, w.page, input, observedAt);
    assert.equal(w.events.some(event => event.startsWith("check:")), false);
    assert.equal(staging.lastDateWorkedOverridden, true);
    assert.equal(staging.lastDateWorked, input.lastDateWorked);
  });

  it("refuses staging when the wizard already has a transaction ID", async () => {
    const w = wizard("4", { transactionId: "T009000001" });
    await assert.rejects(ucpathSmartHrOperations.stageTermination(() => undefined, w.page, input, observedAt),
      /displays Transaction ID "T009000001"/u);
  });
});

it("parks a submitted termination whose read-back cannot prove the employment record", async () => {
  const harness = await compositionHarness();
  try {
    harness.ucpath.employmentRecordsReadable = false;
    const { run, claim } = compositionClaimRunning(harness.database, harness.clock, compositionQueuedRun(), TERMINATION_NODE);
    await assert.rejects(
      harness.bound(() => harness.sequencer.executeTransaction(compositionContext(run, claim, TERMINATION_NODE))),
      WriteParkedError,
    );
    const intent = harness.database.authority.writeIntents.findByPermanentKey("ucpath", TERMINATION_IDEMPOTENCY_KEY);
    assert.equal(intent?.status, "parked");
    assert.equal(harness.ucpath.rows.length, 1);
    assert.equal(harness.ucpath.events.filter((event) => event.startsWith("commit:")).length, 1);
    assert.deepEqual(harness.kuali.events, []);
  } finally {
    await harness.dispose();
  }
});

describe("termination verification for a specific employment record", () => {
  const target = { ...input, emplRecord: "0", positionNumber: "40012345" };
  const { transactionRow } = createDeterministicUcpathDriverRow(target.emplId);
  const row = transactionRow({ approvalStatus: "Approved" });
  const scan = {
    state: "read" as const,
    emplId: target.emplId,
    rows: [row],
    scannedRowCount: 1,
    observedAt: IsoInstantSchema.parse(observedAt),
  };
  const receipt = assertTerminationReceipt({
    transactionNumber: row.transactionId,
    approvalStatus: row.approvalStatus,
    approvedEmplId: target.emplId,
    approvedName: target.expectedName,
    effectiveDate: target.effectiveDate,
  });

  const exactObservation = { transactionId: row.transactionId, emplRecord: "0", positionNumber: target.positionNumber,
    comments: target.initiatorComments, initiatorComments: target.initiatorComments };
  for (const [label, employmentRecords] of [
    ["missing record evidence", []],
    ["another position", [{ ...exactObservation, positionNumber: "40012346" }]],
    ["other comments", [{ ...exactObservation, comments: "unrelated" }]],
    ["other initiator comments", [{ ...exactObservation, initiatorComments: "unrelated" }]],
    ["an unreadable record on the exact T-number", [{ ...exactObservation, emplRecord: "" }]],
    ["record 1 on the exact T-number", [{ ...exactObservation, emplRecord: "1" }]],
    ["record 0 bound to another T-number", [{ ...exactObservation, transactionId: "T009000002" }]],
    ["conflicting records on the exact T-number", [exactObservation, { ...exactObservation, emplRecord: "1" }]],
  ] as const) {
    it(`returns unknown at both checks with ${label}`, () => {
      const observed = { ...scan, employmentRecords: [...employmentRecords] };
      const verdict = ucpathTerminationVerdict(target, observed);
      const filing = ucpathTerminationFilingPresence(receipt, observed, target);
      assert.deepEqual([verdict.state, filing.state], ["unknown", "unknown"]);
    });
  }

  it("accepts only a readable matching record independently observed for the exact filing", () => {
    const observed = { ...scan, employmentRecords: [exactObservation] };
    assert.equal(ucpathTerminationVerdict(target, observed).state, "present");
    assert.equal(ucpathTerminationFilingPresence(receipt, observed, target).state, "present");
  });

  it("returns unknown in the Kuali-only path without an independent expected record", () => {
    const observed = { ...scan, employmentRecords: [exactObservation] };
    assert.equal(ucpathTerminationFilingPresence(receipt, observed).state, "unknown");
  });
});
