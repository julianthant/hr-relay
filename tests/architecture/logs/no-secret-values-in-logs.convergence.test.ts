import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { it } from "vitest";
import { findSecretInterpolations } from "./no-secret-values-in-logs.test.js";

function assertFinding(path: string, source: readonly string[], expected: string): void {
  runInNewContext("check()", {
    check: () => assert.deepEqual(findSecretInterpolations(path, source.join("\n")), [expected]),
  }, { timeout: 1000 });
}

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
  ];

  assertFinding(path, source, `${path}:3:8: diagnostic sink receives credential-named password`);
});

it("retains the wider argument rule when one binding can hold either sink kind", () => {
  const path = "src/core/reassigned-diagnostic-alias.ts";
  const source = [
    "function report(password: string, mode: string, ctx: { fail(code: string, message: string): never }) {",
    "  let send = ctx.fail;",
    '  if (mode === "log") send = console.error;',
    '  if (mode === "fail") send = ctx.fail;',
    "  const sink = { send };",
    '  sink.send(password, "safe");',
    "}",
  ];

  assertFinding(path, source, `${path}:6:13: diagnostic sink receives credential-named password`);
});
