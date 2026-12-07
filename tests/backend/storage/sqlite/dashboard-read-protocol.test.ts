import assert from "node:assert/strict";
import { it } from "vitest";
import { z } from "zod";
import { AuthoritySchemaVersionError } from "../../../../src/backend/storage/sqlite/authority-errors.js";
import { StorageDoctorObservationChangedError } from "../../../../src/backend/storage/sqlite/storage-span-reconciliation.js";
import { ReadLaneReadError } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";

const schemaError = new z.ZodError([]);
const catalogError = Object.assign(new Error("catalogued error"), { code: "STORAGE_PROFILE_NEWER_VERSION" });

it.each([
  { label: "catalogued", error: catalogError, code: "STORAGE_PROFILE_NEWER_VERSION" },
  { label: "unknown", error: Object.assign(new Error(), { code: "PRIVATE_RUNTIME_TOKEN" }), code: "ROW_REFUSAL_UNDESCRIBED" },
  { label: "aggregate", error: new AggregateError([new Error(), catalogError]), code: "STORAGE_PROFILE_NEWER_VERSION" },
  { label: "nested schema", error: new AggregateError([catalogError, new Error("wrapper", { cause: schemaError })]), code: "SCHEMA_INVALID" },
  { label: "source schema", error: schemaError, code: "SCHEMA_INVALID" },
  { label: "schema code", error: Object.assign(new Error(), { code: "SCHEMA_INVALID" }), code: "SCHEMA_INVALID" },
  { label: "bound without a code", error: new StorageDoctorObservationChangedError({ cause: new Error() }), code: "STORAGE_DOCTOR_OBSERVATION_CHANGED" },
  { label: "bound over an uncatalogued code", error: new AuthoritySchemaVersionError(Number.MAX_SAFE_INTEGER), code: "STORAGE_PROFILE_NEWER_VERSION" },
  { label: "empty", error: new Error(), code: "ROW_REFUSAL_UNDESCRIBED" },
])("selects the closed $label read cause", ({ error, code }) => {
  assert.equal(ReadLaneReadError.causeCode(error), code);
});
