import assert from "node:assert/strict";
import { it, vi } from "vitest";

vi.mock("../../../src/models/trust/evidence-classification.js", () => {
  throw new Error("Dashboard receipts must not load the workflow classification registry");
});

it("validates dashboard receipts without loading workflow classification rows", async () => {
  const { ReceiptSectionSchema } = await import("../../../src/models/dashboard/run-context.js");
  assert.equal(ReceiptSectionSchema.safeParse({}).success, false);
});
