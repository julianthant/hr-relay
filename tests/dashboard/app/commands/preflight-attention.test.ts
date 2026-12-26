import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { preflightAttention } from "../../../../src/dashboard/app/commands/preflight-attention.js";

describe("startup checks", () => {
  it("names Network ports and stays quiet for a data-store-only failure", () => {
    const notice = preflightAttention({ results: [
      { check: "ports.available", status: "fail" },
      { check: "authority.health", status: "fail" },
    ] });
    assert.deepEqual(notice, { sentence: "Check failed · Network ports" });
    assert.equal(notice !== undefined && ("action" in notice || "sticky" in notice), false);
    assert.equal(preflightAttention({ results: [{ check: "authority.health", status: "fail" }] }), undefined);
    assert.equal(preflightAttention({ results: [{ check: "ports.available", status: "pass" }] }), undefined);
  });
});
