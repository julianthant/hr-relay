import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { previewClosureCode } from "../../../../../src/backend/app/bootstrap/preview-dashboard.js";

describe("preview closure", () => {
  it("exits after a proved closure and exits non-zero when closure fails", async () => {
    assert.equal(await previewClosureCode(Promise.resolve()), 0);
    assert.equal(await previewClosureCode(Promise.reject(new Error("dashboard-preview-closure-unproved"))), 1);
  });
});
