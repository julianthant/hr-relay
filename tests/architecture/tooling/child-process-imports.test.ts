import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { gitVisibleFiles } from "../support/helpers/guard-files.js";
import baseline from "./helpers/child-process-imports-baseline.json" with { type: "json" };
import { walkSource } from "./helpers/runner-source-ast.js";

const helper = "tests/support/helpers/owned-child.ts";
const planted = "tests/nested/new.test.ts";
const direct = 'import { spawn } from "node:child_process"';

it.each([
  direct,
  'export * from "child_process"',
  'const child = await import("node:child_process")',
  'const child = require("child_process")',
  'import child = require("node:child_process")',
  'type Child = import("node:child_process").ChildProcess',
])("points new test imports at the owned child helper for %s", source => {
  expect(audit(planted, source, {})).toEqual([`${planted}: 1 child process imports exceed 0. Use ${helper}.`]);
});

it("allows the owner, fixture text, and reductions but rejects growth in a pinned file", () => {
  const limits = { [planted]: 1 };
  expect(audit(helper, direct, {})).toEqual([]);
  expect(audit(planted, `const fixture = '${direct}'`, {})).toEqual([]);
  expect(audit(planted, direct, limits)).toEqual([]);
  expect(audit(planted, "", limits)).toEqual([]);
  expect(audit(planted, `${direct}; import "child_process"`, limits)).toHaveLength(1);
});

it("limits direct child process imports in each test file", () => {
  const files = gitVisibleFiles(["tests"]).filter(path => /\.[cm]?[jt]sx?$/u.test(path));
  expect(files).toContain(helper);
  expect(files.flatMap(path => audit(path, readFileSync(path, "utf8"), baseline))).toEqual([]);
});
