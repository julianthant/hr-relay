import { describe, expect, it } from "vitest";
import { createCrmOnboardingDriver } from "../../../../../src/backend/systems/crm/driver/interpreter.js";
import { fixturePage } from "./interpreter-page.js";
import { OATH_TARGET } from "../../../../support/fixtures/oath-signature.js";

function crmFixture(options: {
  signed?: boolean; eid?: string; firstDay?: string; timestamp?: string; duplicate?: boolean;
  historyHeader?: readonly string[]; historyRows?: readonly (readonly string[])[]; outerHistoryRows?: readonly (readonly string[])[];
} = {}) {
  const row = [options.timestamp ?? "11/1/2026 1:27 PM", "Fixture", "ProcessStageText", "Pending", "Witness Ceremony Oath New Hire Signed"] as const;
  const record = { eid: options.eid ?? OATH_TARGET.emplId, firstName: "Alex", lastName: "Example", firstDayOfService: options.firstDay ?? "11/05/2026", dateSigned: "11/02/2026" };
  return fixturePage({ searches: { [OATH_TARGET.emplId]: [{ fullName: OATH_TARGET.expectedName, rawStage: "Completed", recordId: "oath-record" }] },
    records: { "oath-record": record }, historyHeader: options.historyHeader, outerHistoryRows: options.outerHistoryRows,
    histories: { "oath-record": options.historyRows ?? (options.signed === false ? [] : options.duplicate === true ? [row, row] : [row]) } });
}

describe("CRM Oath Signature witness read", () => {
  it("binds the displayed employee and reads the witness transition independently of Date Signed", async () => {
    const driver = createCrmOnboardingDriver(() => {}, crmFixture());
    const read = await driver.readOathWitness(OATH_TARGET);
    expect(read.binding).toMatchObject({ state: "displayed-record", observedEid: OATH_TARGET.emplId });
    expect(read.output).toMatchObject({ state: "signed", emplId: OATH_TARGET.emplId, signatureDate: "2026-11-01", employmentDate: "2026-11-05", signatureTime: "1:27 PM" });
  });
  it("reports an unsigned record without fabricating a date", async () => {
    const read = await createCrmOnboardingDriver(() => {}, crmFixture({ signed: false })).readOathWitness(OATH_TARGET);
    expect(read.output.state).toBe("not-signed");
    expect("signatureDate" in read.output).toBe(false);
  });
  it("does not trust a fuzzy search result's employee ID", async () => {
    const read = await createCrmOnboardingDriver(() => {}, crmFixture({ eid: "10000002" })).readOathWitness({ emplId: OATH_TARGET.emplId });
    expect(read.binding.state).toBe("absent-query");
    expect(read.output).toEqual({ state: "no-record", emplId: OATH_TARGET.emplId });
  });
  it.each([
    { label: "reordered old and new columns", historyHeader: ["Date", "Created By", "Field", "New Value", "Old Value"] },
    { label: "missing header", historyHeader: [] },
    { label: "unaffiliated outer table row", signed: false, outerHistoryRows: [["11/1/2026 1:27 PM", "Fixture", "ProcessStageText", "Pending", "Witness Ceremony Oath New Hire Signed"]] },
    { label: "malformed unrelated transition", historyRows: [["bad timestamp", "Fixture", "ProcessStageText", "Pending", "Other"]] },
    { label: "ambiguous self-transition", historyRows: [["11/1/2026 1:27 PM", "Fixture", "ProcessStageText", "Witness Ceremony Oath New Hire Signed", "Witness Ceremony Oath New Hire Signed"]] },
    { label: "truncated data row", historyRows: [["11/1/2026 1:27 PM", "Fixture", "ProcessStageText", "Witness Ceremony Oath New Hire Signed"]] },
    { label: "single data cell", historyRows: [["Witness Ceremony Oath New Hire Signed"]] },
    { label: "unrelated field with a signed value", historyRows: [["11/1/2026 1:27 PM", "Fixture", "OtherField", "Pending", "Witness Ceremony Oath New Hire Signed"]] },
  ])("refuses $label instead of a signed or unsigned claim", async options => {
    await expect(createCrmOnboardingDriver(() => {}, crmFixture(options)).readOathWitness(OATH_TARGET)).rejects.toThrow();
  });
  it.each([
    { label: "invalid signed timestamp", timestamp: "11/1/2026" }, { label: "duplicate signed transitions", duplicate: true },
    { label: "missing employment date", firstDay: "" },
  ])("refuses $label", async options => {
    await expect(createCrmOnboardingDriver(() => {}, crmFixture(options)).readOathWitness(OATH_TARGET)).rejects.toThrow();
  });
});
