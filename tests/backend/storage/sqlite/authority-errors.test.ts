import { expect, it } from "vitest";
import { inspectStoredData, isAuthorityInspectionIntegrityFailure } from "../../../../src/backend/storage/sqlite/authority-errors.js";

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
