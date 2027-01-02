import { expect, it } from "vitest";
import { z } from "zod";
import { DashboardReadModelError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import { ModelRefusalError, refusalCauseOf, refusalDetailOf } from "../../../../../src/backend/storage/sqlite/read-model/refusal-cause.js";

const PRIVATE = "Pat Fictional";

it("names schema fields and hides observed keys and values", () => {
  const parsed = z.record(z.string(), z.strictObject({ concern: z.literal("backup") })).safeParse({ [PRIVATE]: { concern: PRIVATE } });
  const cause = refusalCauseOf(new Error(PRIVATE, { cause: parsed.error }));
  expect(cause.code).toBe("SCHEMA_INVALID");
  expect(cause.detail).toContain("invalid_value at *.concern");
  expect(cause.detail).not.toContain("Fictional");
});

it("locates a rejected queue field inside a union without printing its value", () => {
  const row = z.union([z.strictObject({ cardLine: z.literal("Saved") }), z.strictObject({ cardLine: z.number() })]);
  const parsed = z.strictObject({ recordMembers: row }).safeParse({ recordMembers: { cardLine: PRIVATE } });
  const cause = refusalCauseOf(parsed.error);
  expect(cause.detail).toContain("invalid_value at recordMembers.cardLine");
  expect(cause.detail).not.toContain(PRIVATE);
});

it("names the error class and stable code of a failure outside the schema", () => {
  const cause = refusalCauseOf(Object.assign(new TypeError(PRIVATE), { code: "ERR_FIXTURE_FAILED" }));
  expect(cause.detail).toMatch(/^TypeError ERR_FIXTURE_FAILED/u);
  expect(cause).not.toHaveProperty("code");
  expect(cause.detail).not.toContain("Fictional");
});

it.each([
  ["refusal", new DashboardReadModelError(new ModelRefusalError({ detail: "body-limit-exceeded" })), "body-limit-exceeded"],
  ["deadline", new DashboardReadModelError(new DOMException(PRIVATE, "TimeoutError")), "TimeoutError"],
  ["undescribed", new DashboardReadModelError(), undefined],
])("reads the detail of a %s", (_kind, error, detail) => {
  expect(refusalDetailOf(error)).toBe(detail);
});
