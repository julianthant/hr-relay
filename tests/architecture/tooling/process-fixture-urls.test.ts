import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";
import census from "./fixtures/process-entrypoints.json" with { type: "json" };
import { hiddenFixturePath } from "./helpers/process-fixture-urls.js";

it("requires imported URL exports for child process fixtures", () => {
  const files = gitVisibleFiles(["tests", "scripts", "src"]).filter(file => /\.[cm]?[jt]sx?$/u.test(file));
  for (const root of ["tests", "scripts", "src"]) expect(files.some(file => file.startsWith(`${root}/`))).toBe(true);
  const names = census.entrypoints.map(entry => basename(entry.file, ".ts"));
  expect(files.filter(file => file.startsWith("tests/support/helpers/process-urls/")).toSorted())
    .toEqual(names.map(name => `tests/support/helpers/process-urls/${name}.ts`).toSorted());
  expect(names.length).toBeGreaterThan(0);
  expect(files.filter(file => hiddenFixturePath(file, readFileSync(join(REPO_ROOT, file), "utf8"), names))).toEqual([]);
});

const hidden = (path: string, text: string) => hiddenFixturePath(path, text, ["sample-child", "stub", "cases"]);
const parentPath = ["tests/support", "processes/parent.ts"].join("/");

it.each([
  'join(process.cwd(), "tests", "support", "processes", "stub.ts")',
  'path.resolve(root, "tests/support/processes/stub.ts")',
  'new URL("../processes/stub.ts", import.meta.url)',
  'new URL("./stub.ts", import.meta.url)',
  'fork(join(import.meta.dirname, "sample-child.ts"))',
  'fork(resolve(import.meta.dirname, "sample-child.ts"))',
  'new URL("sample-child.ts", import.meta.url)',
  'const child = "sample-child.ts"; fork(child)',
  'const name = "sample-child"',
  'const name = `prefix/${dir}/sample-child.ts`',
  'const name = `sample-child${suffix}`',
  'const name = `${root}/sample-child${suffix}`',
  'const name = "prefix-sample-child-suffix"',
  'const name = "sample\\x2dchild.ts"',
])("rejects a hidden process edge in %s", expression => {
  expect(hidden(parentPath, expression)).toBe(true);
});

it("accepts the URL owner and its consumer but refuses a different target", () => {
  const file = "tests/support/helpers/process-urls/stub.ts";
  const owner = 'export const stubUrl = new URL("../../processes/stub.ts", import.meta.url);';
  expect(hidden(file, owner)).toBe(false);
  expect(hidden(file, owner.replace("stub.ts", "other.ts"))).toBe(true);
  expect(hidden("tests/support/helpers/parent.ts", 'import { stubUrl as url } from "./process-urls/stub.js"; runInheritedRuntimeChild(lock, url, args);')).toBe(false);
  expect(hidden("tests/support/helpers/parent.ts", 'import { stubUrl } from "./process-urls/stub.js"; fork(stubUrl);')).toBe(false);
});

it("distinguishes a graph-visible sibling import from a child launch", () => {
  expect(hidden(parentPath, 'await import("./support.js")')).toBe(false);
  expect(hidden(parentPath, 'fork("./cases.js")')).toBe(true);
});

it.each([
  'import { fork as launch } from "node:child_process"; const dir = "tests/support/processes"; launch(join(dir, "sample-child.ts"));',
  'const dir = root; join(dir, "sample-child.ts");',
  'const dir = "tests/support/processes"; runInheritedRuntimeChild(lock, pathToFileURL(join(dir, "sample-child.ts")), args);',
  'const launch = fork; launch(resolve(dir, "sample-child"));',
  'const dir = "tests/support/processes"; fork(join(dir, "sample-child.ts"));',
  'const dir = "../processes"; fork(path.resolve(base, dir, "sample-child.ts"));',
  'const child = "../processes/sample-child.ts"; fork(new URL(child, import.meta.url));',
  'const child = "../processes/sample-child.ts"; const alias = child; fork(alias);',
])("rejects a second consumer with a variable path in %s", text => {
  expect(hidden("tests/support/helpers/extra.ts", text)).toBe(true);
});

it.each(["scripts/extra.ts", "src/extra.ts"])("rejects hidden process launches in %s", file => {
  expect(hidden(file, 'fork(resolve(root, "tests/support/processes", "sample-child.ts"))')).toBe(true);
});
