import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { it } from "vitest";
import { findSecretInterpolations } from "./no-secret-values-in-logs.test.js";

it("converges on distinct sink kinds and keeps unrelated bindings separate", () => {
  const path = "src/core/mixed-diagnostic-aliases.ts";
  const source = [
    "function report(password: string) {",
    "  const send = console.error;",
    "  send(password);",
    "}",
    "function fail(password: string, ctx: { fail(code: string, message: string): never }) {",
    "  const send = ctx.fail;",
    '  send(password, "safe");',
    "}",
    "function unrelated(password: string, send: (value: string) => void) {",
    "  send(password);",
    "}",
  ].join("\n");

  runInNewContext("check()", {
    check: () => assert.deepEqual(findSecretInterpolations(path, source), [
      `${path}:3:8: diagnostic sink receives credential-named password`,
    ]),
  }, { timeout: 1000 });
});
