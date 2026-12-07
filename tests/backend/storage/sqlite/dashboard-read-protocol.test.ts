import assert from "node:assert/strict";
import { it } from "vitest";
import { z } from "zod";
import { ReadLaneReadError } from "../../../../src/backend/storage/sqlite/dashboard-read-protocol.js";

const schemaError = new z.ZodError([]);
const catalogError = Object.assign(new Error("catalogued error"), { code: "STORAGE_PROFILE_NEWER_VERSION" });

it.each([
  { label: "catalogued", error: catalogError, code: "STORAGE_PROFILE_NEWER_VERSION" },
  { label: "unknown", error: Object.assign(new Error(), { code: "PRIVATE_RUNTIME_TOKEN" }), code: "ROW_REFUSAL_UNDESCRIBED" },
  { label: "aggregate", error: new AggregateError([new Error(), catalogError]), code: "STORAGE_PROFILE_NEWER_VERSION" },
  { label: "nested schema", error: new AggregateError([catalogError, new Error("wrapper", { cause: schemaError })]), code: "SCHEMA_INVALID" },
  { label: "source schema", error: schemaError, code: "SCHEMA_INVALID" },
  { label: "schema code", error: Object.assign(new Error(), { code: "SCHEMA_INVALID" }), code: "SCHEMA_INVALID" },
  { label: "empty", error: new Error(), code: "ROW_REFUSAL_UNDESCRIBED" },
])("selects the closed $label read cause", ({ error, code }) => {
  assert.equal(ReadLaneReadError.causeCode(error), code);
});
