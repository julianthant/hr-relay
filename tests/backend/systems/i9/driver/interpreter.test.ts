import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createI9Driver } from "../../../../../src/backend/systems/i9/driver/interpreter.js";
import { I9LookupError } from "../../../../../src/models/systems/i9/read-section2-signer.js";
import { fakeI9Page, i9SearchRow } from "../../../../support/helpers/browser/fake-i9-page.js";

const input = { lastName: "Example", firstName: "Person" };
const record = { profileId: "900001", i9Id: "900002" };
const auditUnverified = (error: unknown) => error instanceof I9LookupError && error.code === "I9_AUDIT_INCONCLUSIVE"
  && error.cause instanceof Error && error.cause.message === "i9-audit-completion-unverified";
const driverFor = (options: Parameters<typeof fakeI9Page>[0] = {}) => {
  const fixture = fakeI9Page(options);
  return { ...fixture, driver: createI9Driver(() => undefined, fixture.page) };
};

describe("I-9 employee search and summary", () => {
  it("searches the exact fields but refuses a signer when only the audit header and rows are visible", async () => {
    const { driver, fields, actions } = driverFor();
    await assert.rejects(driver.readSection2Signer({ ...input, ssn: "123456789" }), auditUnverified);
    assert.equal(fields.get("Last Name"), input.lastName);
    assert.equal(fields.get("/First Name/u"), input.firstName);
    assert.equal(fields.get("Social Security Number"), "123-45-6789");
    assert.ok(actions.includes("goto:https://wwwe.i9complete.com/form-I9/summary/900001/900002"));
    assert.ok(actions.includes("wait:header:visible"));
  });

  it("distinguishes a proved empty search from restricted access", async () => {
    assert.deepEqual(await driverFor({ rows: [] }).driver.readSection2Signer(input), { i9Status: "not-found", signerName: "" });
    assert.deepEqual(await driverFor({ rows: [], restricted: true }).driver.readSection2Signer(input), { i9Status: "unable-to-access", signerName: "" });
    await assert.rejects(driverFor({ rows: [], restrictedProbeFails: true }).driver.readSection2Signer(input), /restriction probe detached/u);
    await assert.rejects(driverFor({ rows: [], missingResults: true }).driver.readSection2Signer(input), /never rendered/u);
  });

  it("refuses an unproved empty audit and distinguishes incomplete records and historical imports", async () => {
    await assert.rejects(driverFor({ signedRows: 0 }).driver.readSection2Signer(input), auditUnverified);
    const incomplete = driverFor({ rows: [i9SearchRow({ nextAction: " Complete   Section 2 ", i9Id: "" })] });
    await assert.rejects(incomplete.driver.readSection2Signer(input), { code: "I9_SEARCH_INCOMPLETE_RECORD" });
    assert.equal(incomplete.actions.some(action => action.includes("/summary/")), false);
    const historical = driverFor({ summaryRoute: "https://wwwe.i9complete.com/form-I9-historical/900001/900002/0", missingAudit: true });
    assert.deepEqual(await historical.driver.readSection2Signer(input), { i9Status: "historical", signerName: "", ...record });
  });

  it("selects the first eligible record only within one exact-name employee profile", async () => {
    const { driver, actions } = driverFor({ rows: [i9SearchRow({ nextAction: "Complete Section 1", i9Id: "" }), i9SearchRow()] });
    await assert.rejects(driver.readSection2Signer(input), auditUnverified);
    assert.ok(actions.includes("goto:https://wwwe.i9complete.com/form-I9/summary/900001/900002"));
    for (const rows of [
      [i9SearchRow(), i9SearchRow({ profileId: "900003" })],
      [i9SearchRow({ firstName: "Other Person" })],
    ]) await assert.rejects(driverFor({ rows }).driver.readSection2Signer(input), error => error instanceof I9LookupError && error.code === "I9_LOOKUP_AMBIGUOUS");
  });

  it("skips a blank next action before selecting the Purge record for the same profile", async () => {
    const { driver, actions } = driverFor({
      rows: [i9SearchRow({ nextAction: " \t ", i9Id: "900004" }), i9SearchRow()],
      summaryRoute: "https://wwwe.i9complete.com/form-I9-historical/900001/900002/0",
    });
    assert.deepEqual(await driver.readSection2Signer(input), { i9Status: "historical", signerName: "", ...record });
    assert.deepEqual(actions.filter(action => action.startsWith("goto:")), [
      "goto:https://wwwe.i9complete.com", "goto:https://wwwe.i9complete.com/form-I9/summary/900001/900002",
    ]);
  });

  it("refuses an eligible row with a missing I-9 ID", async () => {
    const { driver, actions } = driverFor({ rows: [i9SearchRow({ i9Id: "" }), i9SearchRow({ i9Id: "900004" })] });
    await assert.rejects(driver.readSection2Signer(input), { code: "I9_LOOKUP_FAILED" });
    assert.equal(actions.some(action => action.includes("/summary/")), false);
  });

  it("fails malformed rows, missing audit and mismatched summary routes", async () => {
    for (const options of [
      { rows: [["too", "short"]] },
      { missingAudit: true, signedRows: 0 },
      { summaryRoute: "https://wwwe.i9complete.com/form-I9/summary/900003/900004" },
      { summaryRoute: "https://wwwe.i9complete.com/Account/Login" },
      { routeAfterAudit: "https://wwwe.i9complete.com/form-I9/summary/900003/900004" },
      { summaryRoute: "https://example.test/form-I9/summary/900001/900002" },
    ]) await assert.rejects(driverFor(options).driver.readSection2Signer(input));
  });

  it("offers profile and I-9 employee searches without treating those IDs as UCPath EIDs", async () => {
    const { driver, fields } = driverFor();
    await driver.searchEmployees({ profileId: record.profileId, employeeId: "I9-EMP-1" });
    assert.equal(fields.get("Profile ID"), record.profileId);
    assert.equal(fields.get("Employee ID"), "I9-EMP-1");
    await assert.rejects(driver.searchEmployees({ firstName: "Person" }));
  });

  it.each([0, 1])("rejects an audit with %i rows before an additional row arrives", async initialRows => {
    let rows = initialRows;
    const samples: number[] = [];
    const { driver } = driverFor({ signedRows: () => {
      samples.push(rows);
      if (samples.length === 1) queueMicrotask(() => { rows++; });
      return rows;
    } });
    await assert.rejects(driver.readSection2Signer(input), auditUnverified);
    assert.deepEqual(samples, [initialRows]);
    assert.equal(rows, initialRows + 1);
  });

  it("distinguishes conflicting rows already visible at the first count", async () => {
    await assert.rejects(driverFor({ signedRows: 2 }).driver.readSection2Signer(input),
      error => error instanceof I9LookupError && error.code === "I9_AUDIT_INCONCLUSIVE"
        && error.cause instanceof Error && error.cause.message === "i9-audit-conflicting-rows");
  });

  it("makes no further page reads when navigation revokes session authority", async () => {
    let active = true;
    const fixture = fakeI9Page({ onGoto: () => { active = false; } });
    const driver = createI9Driver(() => { if (!active) throw new Error("session revoked"); }, fixture.page);
    await assert.rejects(driver.readSection2Signer(input), /session revoked/u);
    assert.equal(fixture.actions.length, 1);
  });
});
