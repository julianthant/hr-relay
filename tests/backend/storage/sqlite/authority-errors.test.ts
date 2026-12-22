import { expect, it } from "vitest";
import { inspectStoredData, isAuthorityInspectionIntegrityFailure, isStoredRecordIntegrityFailure, namedRead, storedRunFailure } from "../../../../src/backend/storage/sqlite/authority-errors.js";
import { TimelineRecordError } from "../../../../src/backend/storage/sqlite/timeline-repository.js";

it.each([
  { kind: "busy", errcode: 5, corrupt: false },
  { kind: "corrupt", errcode: 11, corrupt: true },
])("classifies a $kind SQLite read through a record validation wrapper", ({ errcode, corrupt }) => {
  const sqliteError = Object.assign(new Error("SQLite read failed"), { code: "ERR_SQLITE_ERROR", errcode });
  const wrapper = new Error("settings read failed", { cause: sqliteError });
  const validationError = new SyntaxError("invalid settings record", { cause: wrapper });
  expect(() => inspectStoredData(() => { throw validationError; })).toThrow(validationError);
  expect(isAuthorityInspectionIntegrityFailure(validationError)).toBe(corrupt);
});

it("refuses to certify damage from a combined failure with a SQLite corruption cause", () => {
  const corruption = Object.assign(new Error("database disk image is malformed"), { errcode: 11 });
  const combined = new AggregateError([corruption, new Error("source changed")], "SQLite read and source check failed", {
    cause: corruption,
  });
  expect(isAuthorityInspectionIntegrityFailure(combined)).toBe(false);
});

it("names a damaged parent instead of the child whose read reached it", () => {
  const childId = "00000000-0000-4000-8000-000000000001", parentId = "00000000-0000-4000-8000-000000000002";
  const damage = new Error("damaged parent row");
  const read = () => namedRead(true, childId, "i9-check", () => namedRead(true, parentId, undefined, () => { throw damage; }));
  let caught: unknown;
  try { read(); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ cause: damage });
  expect(storedRunFailure(caught)).toEqual({ runId: parentId });
  expect(storedRunFailure(caught, () => "i9-check-start")).toEqual({ runId: parentId, workflow: "i9-check-start" });
  expect(storedRunFailure(caught, () => { throw new Error("runs row unreadable"); })).toEqual({ runId: parentId });
});

it.each([
  { label: "an unnamed read", daily: false, id: "00000000-0000-4000-8000-000000000001" },
  { label: "a row without a readable run ID", daily: true, id: "damaged" },
])("keeps the original error for $label", ({ daily, id }) => {
  const damage = new Error("damaged row");
  expect(() => namedRead(daily, id, "i9-check", () => { throw damage; })).toThrow(damage);
});

it("recognizes invalid timeline record diagnostics without classifying unrelated errors", () => {
  expect(isStoredRecordIntegrityFailure(new TimelineRecordError("timeline-record-invalid"))).toBe(true);
  expect(isStoredRecordIntegrityFailure(new TimelineRecordError("timeline-record-invalid: strict span schema at $"))).toBe(true);
  expect(isStoredRecordIntegrityFailure(new TimelineRecordError("timeline-doctor-event-limit-exceeded"))).toBe(false);
  expect(isStoredRecordIntegrityFailure(new Error("timeline-record-invalid: strict span schema at $"))).toBe(false);
});
