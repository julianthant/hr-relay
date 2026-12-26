import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { detectColumns, headerFingerprint, sourceColumnId } from "../../../src/models/intake/mapping.js";

describe("ref data-intake-and-edit-data §2.1/§2.3 column identity and layout fingerprint", () => {
  it("gives two identically-spelled columns distinct ids", () => {
    const detected = detectColumns(["Name", "Name", "EID"]);
    assert.notEqual(detected[0].sourceColumnId, detected[1].sourceColumnId);
    assert.deepEqual(detected.map((column) => column.occurrence), [1, 2, 1]);
  });

  it("normalizes case and whitespace into one id", () => {
    assert.equal(sourceColumnId("  Employee   ID#  ", 1), sourceColumnId("EMPLOYEE ID#", 1));
  });

  it("is order-insensitive but never collides across element boundaries", () => {
    assert.equal(
      headerFingerprint(detectColumns(["EID", "Name"])),
      headerFingerprint(detectColumns(["Name", "EID"])),
    );
    assert.notEqual(
      headerFingerprint(detectColumns(["a b", "c"])),
      headerFingerprint(detectColumns(["a", "b c"])),
    );
  });

  it("changes when a duplicate count changes", () => {
    assert.notEqual(
      headerFingerprint(detectColumns(["Name", "EID"])),
      headerFingerprint(detectColumns(["Name", "Name", "EID"])),
    );
  });
});
