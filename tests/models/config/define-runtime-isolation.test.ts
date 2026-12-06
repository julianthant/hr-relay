import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, it } from "vitest";
import { definePreviewRuntime, PreviewRuntimeRefusedError } from "../../../src/models/config/define-runtime-isolation.js";

const launch = { backendPort: 45100, lockPort: 45101, frontendPort: 45102, storeDirectory: join(tmpdir(), "preview") };

describe("preview runtime launch", () => {
  it("retains the three supplied ports and store directory", () => {
    assert.deepEqual(definePreviewRuntime(launch), launch);
  });

  it.each([
    ["backendPort", undefined],
    ["lockPort", 0],
    ["frontendPort", 65536],
    ["backendPort", 45102],
    ["frontendPort", 3940],
    ["lockPort", 3945],
    ["storeDirectory", undefined],
    ["storeDirectory", ""],
  ] as const)("names the invalid launch field %s (%s)", (field, value) => {
    assert.throws(() => definePreviewRuntime({ ...launch, [field]: value }), (error: unknown) =>
      error instanceof PreviewRuntimeRefusedError && error.field === field && error.message.includes(field));
  });
});
