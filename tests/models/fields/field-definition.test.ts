import assert from "node:assert/strict";
import { it } from "vitest";
import { CANONICAL_FIELDS, defineCanonicalField } from "../../../src/models/fields/registry.js";

it("checks every canonical example at the fixed registry instant", () => {
  const field = CANONICAL_FIELDS.eid;
  const times: string[] = [];
  defineCanonicalField({
    ...field,
    coerce(raw, location) {
      times.push(location.readAt);
      return field.coerce(raw, location);
    },
  });
  assert.deepEqual(times, field.examples.map(() => "2026-01-01T00:00:00.000Z"));
});
