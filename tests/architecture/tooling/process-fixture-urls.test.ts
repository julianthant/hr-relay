import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";
import { hiddenFixturePath } from "./helpers/process-fixture-urls.js";

it("requires imported URL exports for child process fixtures", () => {
  const files = gitVisibleFiles(["tests"]).filter(file => /\.[cm]?[jt]sx?$/u.test(file));
  expect(files.filter(file => hiddenFixturePath(file, readFileSync(join(REPO_ROOT, file), "utf8")))).toEqual([]);
});

it.each([
  'join(process.cwd(), "tests", "support", "processes", "child.ts")',
  'path.resolve(root, "tests/support/processes/child.ts")',
  'new URL("../processes/child.ts", import.meta.url)',
  'new URL("./child.ts", import.meta.url)',
  'join(root, "processes", name)',
])("rejects a hidden process edge in %s", expression => {
  expect(hiddenFixturePath(["tests/support", "processes/parent.ts"].join("/"), expression)).toBe(true);
});

it("accepts the URL owner and its consumer but refuses a different target", () => {
  const file = "tests/support/helpers/process-urls/child.ts";
  const owner = 'export const childUrl = new URL("../../processes/child.ts", import.meta.url);';
  expect(hiddenFixturePath(file, owner)).toBe(false);
  expect(hiddenFixturePath(file, owner.replace("child.ts", "other.ts"))).toBe(true);
  expect(hiddenFixturePath("tests/support/helpers/parent.ts", 'import { childUrl } from "./process-urls/child.js"; fork(childUrl);')).toBe(false);
});

it("distinguishes a graph-visible sibling import from a child launch", () => {
  const path = "tests/support/processes/parent.ts";
  expect(hiddenFixturePath(path, 'await import("./cases.js")')).toBe(false);
  expect(hiddenFixturePath(path, 'fork("./cases.js")')).toBe(true);
});
