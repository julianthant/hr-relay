import assert from "node:assert/strict";
import { it } from "vitest";
import { causeTokens } from "../../../../src/backend/storage/sqlite/witness-write-worker.js";

it.each([
  { cause: "a system code", error: Object.assign(new Error("Synthetic Private Text"), { code: "ENOSPC" }), tokens: ["cause-enospc"] },
  { cause: "a code with underscores", error: Object.assign(new Error("Synthetic Private Text"), { code: "ERR_INVALID_STATE" }), tokens: ["cause-err-invalid-state"] },
  { cause: "only an error type", error: new TypeError("Synthetic Private Text"), tokens: ["cause-typeerror"] },
  { cause: "a SQLite result", error: Object.assign(new Error("Synthetic Private Text"), { code: "ERR_SQLITE_ERROR", errcode: 5 }), tokens: ["sqlite-errcode-5"] },
  { cause: "its own token before its code", error: new Error("outer-refused", { cause: Object.assign(new Error("inner-refused"), { code: "EACCES" }) }), tokens: ["outer-refused", "inner-refused"] },
])("reports $cause without the message", ({ error, tokens }) => {
  assert.deepEqual(causeTokens(error), tokens);
});
