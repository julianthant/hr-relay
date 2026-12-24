import { expect, it } from "vitest";
import { searchDailyRecords } from "../../../../src/backend/runs/queries/daily-records-search.js";
import type { DailyRecord } from "../../../../src/models/dashboard/daily-records.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { dailyRecordsFixture } from "../../../support/fixtures/dashboard/daily-records-fixture.js";

const keyOf = (eid: string) => FingerprintSchema.parse(eid.padStart(64, "0"));
const [first] = dailyRecordsFixture({ month: "2026-12", from: "2026-12-21", to: "2026-12-21" }).rows;

function row(id: string, person: DailyRecord["person"], restricted?: true): DailyRecord {
  if (!first) throw new Error("the record fixture has no rows");
  return { ...first, id, person, ...(restricted ? { identityRestricted: restricted } : {}) };
}

const rows = [
  row("named", { key: keyOf("10000001"), label: "O'Example, Zoë Ann-Marie" }),
  row("nameless", { key: keyOf("10000002"), label: null }),
  row("restricted", { key: keyOf("10000003"), label: "Example, Zoe" }, true),
  row("unidentified", null),
];

it.each([
  ["zoe", ["named"]],
  ["ZOË oexample", ["named"]],
  ["marie ann", ["named"]],
  ["zoe 10000001", ["named"]],
  ["zoe 10000002", []],
  ["10000002", ["nameless"]],
  ["1000000", []],
  ["10000003", []],
  ["unidentified", []],
  ["--", []],
  [undefined, ["named", "nameless", "restricted", "unidentified"]],
])("finds %s", (search, found) => {
  expect(searchDailyRecords(rows, search, keyOf).map(({ id }) => id)).toEqual(found);
});
