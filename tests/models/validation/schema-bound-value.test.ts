import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { z } from "zod";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";

vi.mock("zod", async importOriginal => {
  const actual = await importOriginal<typeof import("zod")>();
  return { ...actual, z: { ...actual.z, toJSONSchema: vi.fn(actual.z.toJSONSchema) } };
});

it("projects each schema once per direction however often its hash is read", () => {
  const schema = z.strictObject({ eid: z.string().default("0") });
  const projected = vi.mocked(z.toJSONSchema);
  const before = projected.mock.calls.length;
  const output = deriveSchemaHash(schema, "output");
  const input = deriveSchemaHash(schema, "input");
  assert.notEqual(input, output);
  for (let read = 0; read < 3; read++) {
    assert.equal(deriveSchemaHash(schema, "output"), output);
    assert.equal(deriveSchemaHash(schema, "input"), input);
  }
  assert.equal(projected.mock.calls.length - before, 2);
  assert.equal(deriveSchemaHash(z.strictObject({ eid: z.string().default("0") }), "output"), output);
  assert.equal(projected.mock.calls.length - before, 3);
});
