import assert from "node:assert/strict";
import { describe,it } from "vitest";
import { z } from "zod";
import { ONBASE_EXAMPLE_INPUT } from "../../../src/models/systems/onbase/import-document.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { OnbaseWorkflowInputSchema } from "../../../src/models/workflows/onbase/input.js";
import {
assertAuditedCanonicalInput,
defineCanonicalInput,
parseCanonicalInputSnapshot,
} from "../../../src/models/workflow/canonical-input.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";
import { OnbaseCanonicalInput } from "../../../src/workflows/onbase/workflow.js";

/** The ref workflow-model worked example: ingress applies two defaults, canonical does not. */
const PersonLookupInput = z.union([
  z.strictObject({
    name: z.string().min(1),
    keepNonHdh: z.boolean().default(false),
    includeCrmDates: z.boolean().default(false),
  }),
  z.strictObject({
    emplId: EidSchema,
    name: z.string().min(1).optional(),
    keepNonHdh: z.boolean().default(false),
    includeCrmDates: z.boolean().default(false),
  }),
]);

const PersonLookupCanonical = z.union([
  z.strictObject({
    name: z.string().min(1),
    keepNonHdh: z.boolean(),
    includeCrmDates: z.boolean(),
  }),
  z.strictObject({
    emplId: EidSchema,
    name: z.string().min(1).optional(),
    keepNonHdh: z.boolean(),
    includeCrmDates: z.boolean(),
  }),
]);

const SAMPLES = [
  { name: "Ada Lovelace" },
  { emplId: "10800000", keepNonHdh: true, includeCrmDates: true },
  { emplId: "10800001", name: "Grace Hopper" },
] as const;

describe("canonical input snapshots", () => {
  it("accepts a transform-free canonical schema that round-trips every ingress arm", () => {
    const canonical = defineCanonicalInput(PersonLookupInput, PersonLookupCanonical, SAMPLES);
    assert.deepEqual(
      canonical.parse({ name: "Ada Lovelace", keepNonHdh: false, includeCrmDates: false }),
      { name: "Ada Lovelace", keepNonHdh: false, includeCrmDates: false },
    );
  });

  it("rejects a canonical schema that would re-apply a default on resume", () => {
    assert.throws(
      () => defineCanonicalInput(
        PersonLookupInput,
        z.union([
          z.strictObject({
            name: z.string().min(1),
            keepNonHdh: z.boolean().default(false),
            includeCrmDates: z.boolean(),
          }),
          z.strictObject({
            emplId: EidSchema,
            name: z.string().min(1).optional(),
            keepNonHdh: z.boolean(),
            includeCrmDates: z.boolean(),
          }),
        ]),
        SAMPLES,
      ),
      /must be transform-free.*uses default/s,
    );
  });

  it("refuses a canonical schema that silently drops a field the ingress schema produced", () => {
    assert.throws(
      () => defineCanonicalInput(
        PersonLookupInput,
        z.union([
          z.strictObject({ name: z.string().min(1), keepNonHdh: z.boolean(), includeCrmDates: z.boolean() }),
          z.strictObject({ emplId: EidSchema, keepNonHdh: z.boolean(), includeCrmDates: z.boolean() }),
        ]),
        SAMPLES,
      ),
      // The third sample carries a name alongside emplId; a canonical arm that
      // omits it makes the snapshot non-round-tripping.
      /does not round-trip|Unrecognized key/,
    );
  });

  it("rejects a nested overwrite even when the registration sample round-trips", () => {
    const input = z.strictObject({ people: z.array(z.strictObject({ name: z.string() })) });
    const canonical = z.strictObject({ people: z.array(z.strictObject({
      name: z.string().overwrite(value => value.trim()),
    })) });
    const samples = [{ people: [{ name: "Ada" }] }] as const;
    assert.deepEqual(canonical.parse(input.parse(samples[0])), samples[0]);
    assert.throws(
      () => defineCanonicalInput(input, canonical, samples),
      /must be transform-free.*canonicalInput\.people\[\]\.name uses overwrite/s,
    );
  });

  it("keeps OnBase ingress trimming and rejects padded saved values under the existing hash", () => {
    const raw = { ...ONBASE_EXAMPLE_INPUT, referenceName: " Ada ", fallback: { firstName: " Ada " } };
    const saved = { ...ONBASE_EXAMPLE_INPUT, referenceName: "Ada", fallback: { firstName: "Ada" } };
    const schemaHash = deriveSchemaHash(OnbaseWorkflowInputSchema, "output");
    assert.deepEqual(OnbaseWorkflowInputSchema.parse(raw), saved);
    assert.deepEqual(parseCanonicalInputSnapshot(OnbaseCanonicalInput, { schemaHash, value: saved }), saved);
    for (const value of [
      { ...saved, referenceName: raw.referenceName },
      { ...saved, fallback: raw.fallback },
    ]) {
      assert.throws(
        () => parseCanonicalInputSnapshot(OnbaseCanonicalInput, { schemaHash, value }),
        /stored canonical input snapshot is invalid/,
      );
    }
  });

  it("rejects an ingress schema that is not boundary-safe before auditing canonical", () => {
    assert.throws(
      () => defineCanonicalInput(
        z.strictObject({ anything: z.unknown() }),
        z.strictObject({ anything: z.unknown() }),
        [{ anything: 1 }],
      ),
      /workflow input schema is not boundary-safe/,
    );
  });

  it("fails loud on a corrupted stored snapshot instead of re-deriving it", () => {
    const canonical = defineCanonicalInput(PersonLookupInput, PersonLookupCanonical, SAMPLES);
    assert.deepEqual(
      parseCanonicalInputSnapshot(canonical, { schemaHash: deriveSchemaHash(canonical, "output"), value: { name: "Ada", keepNonHdh: false, includeCrmDates: false } }),
      { name: "Ada", keepNonHdh: false, includeCrmDates: false },
    );
    // A missing flag is exactly the case a default would have papered over.
    assert.throws(
      () => parseCanonicalInputSnapshot(canonical, { schemaHash: deriveSchemaHash(canonical, "output"), value: { name: "Ada", keepNonHdh: false } }),
      /stored canonical input snapshot is invalid and will not be re-derived from ingress/,
    );
    assert.throws(
      () => parseCanonicalInputSnapshot(canonical, { schemaHash: deriveSchemaHash(canonical, "output"), value: { name: "Ada", keepNonHdh: false, includeCrmDates: "yes" } }),
      /stored canonical input snapshot is invalid/,
    );
  });

  it("only accepts a schema that actually went through the audit", () => {
    const canonical = defineCanonicalInput(PersonLookupInput, PersonLookupCanonical, SAMPLES);
    assert.doesNotThrow(() => { assertAuditedCanonicalInput(canonical); });
    assert.throws(
      () => { assertAuditedCanonicalInput(z.strictObject({ name: z.string() })); },
      /requires the exact schema returned by defineCanonicalInput/,
    );
  });

  it("requires at least one sample, so the round-trip claim is never vacuous", () => {
    // @ts-expect-error samples is a non-empty tuple by construction
    assert.throws(() => defineCanonicalInput(PersonLookupInput, PersonLookupCanonical, []));
  });
});
