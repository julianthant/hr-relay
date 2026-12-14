import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readSkipEntries, unmatchedSkips } from "../../../scripts/test/platform-skips.js";

const file = "tests/planted.test.ts";
const source = [
  'it("re-reads only the processes each census leaves unresolved until all resolve outside the roots", () => {});',
  'describe.skipIf(process.platform !== "darwin")("complete observations", () => {',
  '  it(dynamicTitle(), () => {});',
  '  for (const typed of [false, true]) it(`checks ${typed ? "typed" : "untyped"} names`, () => {});',
  '  it("accepts complete framing", () => {});',
  '  for (const type of ["", "VREG", "VDIR"]) it(`requires names with ${type || "no type"}`, () => {});',
  '  describe("nested", () => { it.each(["a", "b"])("handles %s", () => {}); });',
  "});",
  'it.runIf(process.platform === "win32")("allows reads while the lock is held", () => {});',
].join("\n");
const sources = (path: string) => path === file ? source : undefined;
const entry = (title: string, path = file) => ({ file: path, title, platform: "darwin" as const });

it("reports skip entries left behind by a test rename", () => {
  const stale = [
    entry("complete observations > re-reads only the processes left unresolved by a full census"),
    entry("complete observations > accepts an unresolved process that exited before its re-read"),
  ];
  expect(unmatchedSkips(stale, sources)).toEqual([
    `${file}: complete observations > re-reads only the processes left unresolved by a full census: matches no test`,
    `${file}: complete observations > accepts an unresolved process that exited before its re-read: matches no test`,
  ]);
});

it("rejects a listed loop value removed from an otherwise unchanged title template", () => {
  const title = "complete observations > requires names with VREG";
  const removed = source.replace('"VREG", ', "");
  expect(unmatchedSkips([entry(title)], () => removed)).toEqual([`${file}: ${title}: matches no test`]);
});

it("reports a skip entry whose file is gone", () => {
  expect(unmatchedSkips([entry("accepts complete framing", "tests/removed.test.ts")], sources))
    .toEqual(["tests/removed.test.ts: file not found"]);
});

it.each([
  "re-reads only the processes each census leaves unresolved until all resolve outside the roots",
  "complete observations > accepts complete framing",
  "complete observations > requires names with VREG",
  "complete observations > requires names with no type",
  "complete observations > checks untyped names",
  "complete observations > checks typed names",
  "complete observations > nested > handles b",
  "allows reads while the lock is held",
])("matches the collected title %s", title => {
  expect(unmatchedSkips([entry(title)], sources)).toEqual([]);
});

it.each([
  "accepts complete framing",
  "complete observations > allows reads while the lock is held",
  "complete observations > requires names with",
  "nested > handles b",
  "complete observations > nested > handles c",
  "complete observations > unrelated title",
])("reports the uncollected title %s", title => {
  expect(unmatchedSkips([entry(title)], sources)).toEqual([`${file}: ${title}: matches no test`]);
});

it("names a collected test in every entry of the repository's platform-skip list", () => {
  const root = process.cwd();
  const read = (path: string) => existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined;
  expect(unmatchedSkips(readSkipEntries(root), read)).toEqual([]);
});
