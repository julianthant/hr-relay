import { expect, it } from "vitest";
import { inspectStoredData, isAuthorityInspectionIntegrityFailure, isStoredRecordIntegrityFailure } from "../../../../src/backend/storage/sqlite/authority-errors.js";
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

it("recognizes invalid timeline record diagnostics without classifying unrelated errors", () => {
  expect(isStoredRecordIntegrityFailure(new TimelineRecordError("timeline-record-invalid"))).toBe(true);
  expect(isStoredRecordIntegrityFailure(new TimelineRecordError("timeline-record-invalid: strict span schema at $"))).toBe(true);
  expect(isStoredRecordIntegrityFailure(new TimelineRecordError("timeline-doctor-event-limit-exceeded"))).toBe(false);
  expect(isStoredRecordIntegrityFailure(new Error("timeline-record-invalid: strict span schema at $"))).toBe(false);
});
