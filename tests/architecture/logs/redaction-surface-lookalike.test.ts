import assert from "node:assert/strict";
import { it } from "vitest";
import { z } from "zod";
import { RedactedContactValueSchema } from "../../../src/models/processing/normalization/normalize-contact.js";
import { auditSurfaceOrigins, decidableLeaves, REDACTION_SURFACES, surfaceLeaves, type RedactionSurface } from "./helpers/redaction-surface-audit.js";

it("requires a declared origin for extra text in a redaction lookalike union arm", () => {
  const [drop, transformed, allowed] = RedactedContactValueSchema.options;
  const surface: RedactionSurface = {
    id: "fixture/redaction-lookalike",
    egress: "operator-loopback",
    module: "src/models/dashboard/run-detail.ts",
    schema: z.strictObject({
      before: z.discriminatedUnion("state", [drop, transformed, allowed.extend({ note: z.string() })]),
    }),
  };

  assert.match(auditSurfaceOrigins([surface], []).join("\n"), /leaf "before\.note" is free-text and carries no declared origin/u);
});

it("walks a changed field even when the redaction property names match", () => {
  const [drop, , allowed] = RedactedContactValueSchema.options;
  const lookalike = z.union([drop, allowed.extend({ value: z.strictObject({ note: z.string() }) })]);
  assert.deepEqual(decidableLeaves(lookalike), [{ path: "value.note", kind: "free-text" }]);
});

it("recognizes a canonical redacted field embedded in the evidence receipt", () => {
  const receipt = REDACTION_SURFACES.find(({ id }) => id === "durable/evidence-receipt");
  assert.ok(receipt);
  assert.deepEqual(
    surfaceLeaves(receipt.schema).filter(({ path }) => path.startsWith("input[].value")),
    [{ path: "input[].value", kind: "declared-redacted" }],
  );
});
