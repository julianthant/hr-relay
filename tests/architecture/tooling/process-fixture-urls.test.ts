import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";
import { hiddenFixturePath } from "./helpers/process-fixture-urls.js";

it("requires imported URL exports for child process fixtures", () => {
  const files = gitVisibleFiles(["tests", "scripts", "src"]).filter(file => /\.[cm]?[jt]sx?$/u.test(file));
  for (const root of ["tests", "scripts", "src"]) expect(files.some(file => file.startsWith(`${root}/`))).toBe(true);
  expect(files.filter(file => hiddenFixturePath(file, readFileSync(join(REPO_ROOT, file), "utf8")))).toEqual([]);
});

const parentPath = ["tests/support", "processes/parent.ts"].join("/");

it.each([
  'join(process.cwd(), "tests", "support", "processes", "child.ts")',
  'path.resolve(root, "tests/support/processes/child.ts")',
  'new URL("../processes/child.ts", import.meta.url)',
  'new URL("./child.ts", import.meta.url)',
  'fork(join(import.meta.dirname, "debug-event-child.ts"))',
  'fork(resolve(import.meta.dirname, "debug-event-child.ts"))',
  'new URL("debug-event-child.ts", import.meta.url)',
  'const child = "debug-event-child.ts"; fork(child)',
  'join(root, "processes", name)',
])("rejects a hidden process edge in %s", expression => {
  expect(hiddenFixturePath(parentPath, expression)).toBe(true);
});

it("accepts the URL owner and its consumer but refuses a different target", () => {
  const file = "tests/support/helpers/process-urls/child.ts";
  const owner = 'export const childUrl = new URL("../../processes/child.ts", import.meta.url);';
  expect(hiddenFixturePath(file, owner)).toBe(false);
  expect(hiddenFixturePath(file, owner.replace("child.ts", "other.ts"))).toBe(true);
  expect(hiddenFixturePath("tests/support/helpers/parent.ts", 'import { childUrl } from "./process-urls/child.js"; fork(childUrl);')).toBe(false);
});

it("distinguishes a graph-visible sibling import from a child launch", () => {
  expect(hiddenFixturePath(parentPath, 'await import("./cases.js")')).toBe(false);
  expect(hiddenFixturePath(parentPath, 'fork("./cases.js")')).toBe(true);
});

it.each([
  'import { fork as launch } from "node:child_process"; const dir = "tests/support/processes"; launch(join(dir, "debug-event-child.ts"));',
  'const dir = "tests/support/processes"; fork(join(dir, "debug-event-child.ts"));',
  'const dir = "../processes"; fork(path.resolve(base, dir, "debug-event-child.ts"));',
  'const child = "../processes/debug-event-child.ts"; fork(new URL(child, import.meta.url));',
  'const child = "../processes/debug-event-child.ts"; const alias = child; fork(alias);',
])("rejects a second consumer with a variable path in %s", text => {
  expect(hiddenFixturePath("tests/support/helpers/extra.ts", text)).toBe(true);
});

it.each(["scripts/extra.ts", "src/extra.ts"])("rejects hidden process launches in %s", file => {
  expect(hiddenFixturePath(file, 'fork(resolve(root, "tests/support/processes", "debug-event-child.ts"))')).toBe(true);
});
