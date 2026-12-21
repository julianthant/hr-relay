import { expect, it } from "vitest";
import { ReadRetentionRow } from "../../../../src/models/workflows/i9-check/read-retention-row.js";
import { i9EmploymentCandidates, i9RetentionRow } from "../../../../src/rules/i9-check/retention.js";
import { i9Candidate, i9CheckInput, i9Search } from "../../../support/fixtures/i9-check.js";

const found = i9RetentionRow({ input: i9CheckInput, initial: { status: "found", eid: i9CheckInput.roster.rows[0].eid, name: i9CheckInput.person.name } });
const notFound = ReadRetentionRow.example;
const ambiguous = i9RetentionRow({ input: i9CheckInput,
  initial: { status: "not-found", candidateCount: 0 },
  candidates: i9EmploymentCandidates(i9Search([i9Candidate, { ...i9Candidate, emplId: "10000002" }])).candidates });

it.each([
  { result: found, change: { foundInUcpath: "Not found in UCPath" } },
  { result: found, change: { ucpathEmplId: "10000002" } },
  { result: found, change: { ucpathEmplId: "" } },
  { result: notFound, change: { foundInUcpath: "Yes" } },
  { result: notFound, change: { ucpathEmplId: "10000001" } },
  { result: notFound, change: { action: "Shred" } },
  { result: ambiguous, change: { foundInUcpath: "Not found in UCPath" } },
  { result: ambiguous, change: { ucpathEmplId: "10000001" } },
  { result: ambiguous, change: { action: "Keep" } },
])("refuses a $result.identity.status result with contradictory row $change", ({ result, change }) => {
  expect(() => ReadRetentionRow.output.parse({ ...result, row: { ...result.row, ...change } }))
    .toThrow("The retention row must agree with the UCPath identity outcome");
});

it("accepts the actual found, not-found and ambiguous child evidence", () => {
  expect(found.identity.status).toBe("found");
  expect(notFound.identity.status).toBe("not-found");
  expect(ambiguous.identity.status).toBe("ambiguous");
  for (const result of [found, notFound, ambiguous]) expect(ReadRetentionRow.output.parse(result)).toEqual(result);
  const withoutRoster = i9RetentionRow({ input: { ...i9CheckInput, roster: { rows: [] } }, initial: found.identity });
  expect(withoutRoster.row.action).toBe("");
  expect(ReadRetentionRow.output.parse(withoutRoster)).toEqual(withoutRoster);
});
