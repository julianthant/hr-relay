import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { gitVisibleFiles } from "../support/helpers/guard-files.js";
import baseline from "./helpers/text-parsing-baseline.json" with { type: "json" };

it.each([
  'text.split("\\n")',
  'text["split"]("\\r\\n")',
  'text.split(/\\r?\\n/u)',
  'text.split(`\\n  ${key}:\\n`)',
  '/^heading$/gmu.test(text)',
  'new RegExp("^heading", "mu")',
  'RegExp(pattern, "m")',
])("directs new line parsing to the Markdown tree for %s", source => {
  const file = "scripts/ci/planted.ts";
  expect(violations(new Map([[file, source]]), {})).toEqual([
    expect.stringContaining("scripts/ci/planted.ts: 1 unapproved use(s). Use scripts/ci/markdown-tree.ts"),
  ]);
});

it("ignores sample source, unrelated splits and ordinary regular expressions", () => {
  const source = String.raw`const example = 'text.split("\n")'; path.split("/"); /item/gu.test(text);`;
  expect(violations(new Map([["scripts/test/control.ts", source]]), {})).toEqual([]);
});

it("holds each script and architecture guard to its exact parsing count", () => {
  const files = gitVisibleFiles(["scripts/ci", "scripts/test", "tests/architecture"]).filter(path => /\.[cm]?[jt]sx?$/u.test(path));
  expect(files.length).toBeGreaterThan(0);
  expect(violations(new Map(files.map(path => [path, readFileSync(path, "utf8")])), baseline)).toEqual([]);
});
