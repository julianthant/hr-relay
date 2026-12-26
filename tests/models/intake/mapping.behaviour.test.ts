import assert from "node:assert/strict";
import { z } from "zod";
import { describe, it } from "vitest";
import { CANONICAL_FIELDS } from "../../../src/models/fields/registry.js";
import { defineIntakeProjection } from "../../../src/models/intake/projection.js";
describe("ref data-intake-and-edit-data §7 intake mapping boundary", () => {

  describe("the behavioural half", () => {
    it("refuses a target whose schema is a copy rather than the canonical object (#6)", () => {
      const Copied = z.strictObject({ emplId: z.string().regex(/^10\d{6}$/) });
      assert.throws(
        () => defineIntakeProjection(Copied, { emplId: CANONICAL_FIELDS.eid }),
        /must reuse the canonical eid schema object/,
      );
    });

    it("keeps two targets on one canonical concept separately bindable (#13)", () => {
      const NameInput = z.strictObject({
        employeeName: CANONICAL_FIELDS.fullName.schema,
        contactName: CANONICAL_FIELDS.fullName.schema,
      });
      const names = defineIntakeProjection(NameInput, {
        employeeName: CANONICAL_FIELDS.fullName,
        contactName: CANONICAL_FIELDS.fullName,
      });
      assert.deepEqual(
        names.targets.map((target) => target.targetFieldId).sort(),
        ["contactName", "employeeName"],
      );
    });
  });
});
