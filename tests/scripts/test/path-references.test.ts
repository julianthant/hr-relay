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
