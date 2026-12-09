import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { expect, it } from "vitest";
import { addPathReferences, pathReferenceLiterals } from "../../../scripts/test/path-references.js";

const folder = "tests/support/processes";
const helper = "tests/support/helpers/credential-source-retention.ts";

it("resolves every fixture path reference in the tracked files, including relative ones from tests/support/helpers", () => {
  const listed = execFileSync("git", ["ls-files", "-z", "--", "*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.mjs", "*.cjs"]);
  const tracked = listed.toString().split("\0").filter(file => file !== "" && existsSync(join(process.cwd(), file)));
  const files = new Map(tracked.map(file => [file, file]));
  const importers = new Map<string, string[]>();
  const literalsOf = (file: string) => pathReferenceLiterals(readFileSync(join(process.cwd(), file), "utf8"));
  addPathReferences(importers, files, literalsOf);

  const relative = literalsOf(helper).filter(literal => literal.startsWith("../processes/"));
  expect(relative.length).toBeGreaterThan(0);
  for (const literal of relative) {
    expect(importers.get(posix.join(posix.dirname(helper), literal))).toContain(helper);
  }
  const siblings = tracked.filter(file => posix.dirname(file) === folder)
    .flatMap(file => literalsOf(file).filter(literal => literal.startsWith("./")).map(literal => ({ file, target: posix.join(folder, literal) })));
  expect(siblings.length).toBeGreaterThan(0);
  for (const { file, target } of siblings) expect(importers.get(target)).toContain(file);
});

const parent = "tests/support/processes/sibling-parent-fixture.ts";
const child = "tests/support/processes/sibling-child-fixture.ts";
const urlParent = 'const entry = new URL("./sibling-child-fixture.ts", import.meta.url);';

it("links a fixture that starts a sibling fixture by URL to the parent fixture", () => {
  const importers = new Map<string, string[]>();
  addPathReferences(importers, new Map([[parent, parent], [child, child]]), () => pathReferenceLiterals(urlParent));
  expect(importers.get(child)).toContain(parent);
});

it.each([parent, "tests/support/helpers/launcher.ts"])("fails the planner with the path of an unresolvable URL fixture literal in %s", file => {
  const literals = pathReferenceLiterals('const entry = new URL("../processes/missing-child.mjs", import.meta.url);');
  expect(literals).toEqual(["../processes/missing-child.mjs"]);
  expect(() => addPathReferences(new Map(), new Map([[file, file]]), () => literals)).toThrow("../processes/missing-child.mjs");
});

it("ignores URL literals that are directories or not relative to import.meta.url", () => {
  expect(pathReferenceLiterals('new URL("../../..", import.meta.url); new URL("./a.mjs", base);')).toEqual([]);
});

it("links a helper that starts a src module by a .js URL to the .ts source and ignores an absent src target", () => {
  const helperFile = "tests/support/helpers/backend/lane.ts";
  const source = "src/backend/entry.ts";
  const importers = new Map<string, string[]>();
  addPathReferences(importers, new Map([[helperFile, helperFile], [source, source]]), () => ["../../../../src/backend/entry.js"]);
  expect(importers.get(source)).toContain(helperFile);
  expect(() => addPathReferences(new Map(), new Map([[helperFile, helperFile]]), () => ["../../../../src/backend/gone.js"])).not.toThrow();
});
