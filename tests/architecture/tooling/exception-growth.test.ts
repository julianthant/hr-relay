import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { z } from "zod";
import inventory from "../../../docs/guard-inventory.json" with { type: "json" };
import { developmentRatchetBase, gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";
import { developmentRatchetTarget, git } from "./helpers/development-ratchet.js";
import { rulings } from "./helpers/exception-entries.js";
import { auditGrowth, auditInventory, auditShapeChanges } from "./helpers/exception-growth.js";
import { changedTypeScriptFiles } from "./helpers/touched-file-comments.js";

const helpers = "tests/architecture/tooling/helpers/";
const sql = "tests/architecture/storage/fixtures/table-sql-owner/exceptions.ts";
const shape = helpers + "shape-baseline.json";
const ruling = "https://github.com/julianthant/hr-relay/issues/123#issuecomment-456";
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");

function sqlSource(tables: string) {
  return [
    'const SQLITE = "src/backend/storage/sqlite/";',
    "export const EXTRA_SQL = {",
    '  [`${SQLITE}authority-inspection.ts`]: { reason: "Inspection", tables: {',
    tables,
    "  } },",
    "};",
  ].join("\n");
}

describe("exception growth", () => {
  it("rejects #2626 bd901cbe94 cross-owner run_references and accepts the restored pin", () => {
    const before = sqlSource("commands: 1, run_search: 1");
    const grown = sqlSource("commands: 1, run_search: 1, run_references: 1");
    assert.deepEqual(auditGrowth(sql, before, grown, []), [
      sql + ': ["EXTRA_SQL","src/backend/storage/sqlite/authority-inspection.ts","tables","run_references"] 0 -> 1 requires a ruling',
    ]);
    assert.deepEqual(auditGrowth(sql, before, sqlSource("run_search: 1, commands: 1"), []), []);
  });

  it("compares counts even when the total decreases", () => {
    assert.equal(auditGrowth(sql, sqlSource("a: 3, b: 1"), sqlSource("b: 2"), []).length, 1);
    assert.deepEqual(auditGrowth(sql, sqlSource("a: 3, b: 1"), sqlSource("a: 2"), []), []);
  });

  it("requires an exact new entry ruling and never permits raising a baseline", () => {
    const before = '{"rule":{"old":3}}';
    const after = '{"rule":{"new":1}}';
    const permit = { path: shape, key: ["rule", "new"], count: 1, ruling };
    assert.equal(auditGrowth(shape, before, after, []).length, 1);
    assert.deepEqual(auditGrowth(shape, before, after, [permit]), []);
    assert.ok(auditGrowth(shape, before, after, [{ ...permit, count: 2 }]).length);
    assert.ok(auditGrowth(shape, after, '{"rule":{"new":2}}', [{ ...permit, count: 2 }]).length);
    assert.throws(() => auditGrowth(shape, before, after, [{ ...permit, ruling: ruling + "/fake" }]));
  });

  it.each([
    ["kept-comments.json", '[{"path":"a.ts","text":"old"}]', '[{"path":"a.ts","text":"new"}]'],
    ["source-size-ceilings.json", '{"files":{"a":401}}', '{"files":{"b":401}}'],
    ["duplication-baseline.json", '{"lines":{"a":2}}', '{"lines":{"b":1}}'],
    ["dead-code-baseline.json", '{"exports":{"a":2}}', '{"types":{"a":1}}'],
  ])("prevents substitutions in %s", (file, before, after) => {
    assert.equal(auditGrowth(helpers + file, before, after, []).length, 1);
  });

  it("rejects long code even when a string appears on the same line", () => {
    const source = 'const value = "a" + ' + "other + ".repeat(30) + "last;";
    assert.equal(auditShapeChanges("src/example.ts", "", source).length, 1);
  });

  it("reads the current split SQL pins without executing fixture code", () => {
    const source = read(sql);
    const grown = source.replace("export const EXTRA_SQL = {", 'export const EXTRA_SQL = { "added.ts": { tables: { extra: 1 } },');
    assert.deepEqual(auditGrowth(sql, source, grown, []), [
      sql + ': ["EXTRA_SQL","added.ts","tables","extra"] 0 -> 1 requires a ruling',
    ]);
  });

  it.each([
    ["workflow-kit/no-workflow-id-branches.test.ts", 'const ALLOWED_SITES = [{ path: "a", workflowIds: ITEMS, reason: "ok" }];'],
    ["rules/separations-exports.test.ts", 'const FROZEN_UNUSED_EXPORTS = { "a": ITEMS } as const;'],
    ["tooling/helpers/module-interfaces.json", '{"frozenReexportFiles":[],"modules":[{"folder":"a","private":["a/item.ts"],"privateImporters":ITEMS,"frozenImports":[]}]}'],
  ])("tracks each owner and member in %s", (file, template) => {
    const path = "tests/architecture/" + file;
    const one = template.replace("ITEMS", '["first"]');
    const both = template.replace("ITEMS", '["first","second"]');
    assert.equal(auditGrowth(path, one, both, []).length, 1);
    assert.equal(auditGrowth(path, one, one.replace("first", "second"), []).length, 1);
    assert.equal(auditGrowth(path, one, one.replace('"a"', '"b"'), []).length, 1);
    assert.deepEqual(auditGrowth(path, both, one, []), []);
  });

  it("tracks caller transfers between private targets and folder-wide access", () => {
    const path = helpers + "module-interfaces.json";
    const row = (target: string, privateImporters?: string[]) => ({
      folder: "src", private: [target], privateImporters, frozenImports: [],
    });
    const manifest = (first?: string[], second = ["b.ts"]) => JSON.stringify({
      frozenReexportFiles: [],
      modules: [row("src/installation/**", first), row("src/flat-worker-custody.ts", second)],
    });
    const before = manifest(["a.ts", "caller.ts"]);
    assert.equal(auditGrowth(path, before, manifest(["a.ts"], ["b.ts", "caller.ts"]), []).length, 1);
    assert.equal(auditGrowth(path, before, manifest(), []).length, 1);
    assert.deepEqual(auditGrowth(path, before, manifest(["a.ts"]), []), []);
  });

  it.each([
    ["opening", "other + ".repeat(30) + "`start\nend`"],
    ["closing", "`start\nend`" + " + other".repeat(30)],
  ])("counts code on the %s line of a multiline template", (_, expression) => {
    assert.equal(auditShapeChanges("src/example.ts", "", "const value = " + expression).length, 1);
  });

  it("exempts long literal content on both template boundaries", () => {
    const text = "x".repeat(250);
    assert.deepEqual(auditShapeChanges("src/example.ts", "", "const value = `" + text + "\n" + text + "`;"), []);
  });

  it("registers itself and executable CI guards but excludes ordinary helpers", () => {
    const sources = new Map([
      ["tests/architecture/tooling/exception-growth.test.ts", ""],
      ["scripts/ci/check.ts", "if (!valid) throw new Error();"],
      ["scripts/ci/freeze.ts", "export const table = {};\nObject.freeze(table);"],
      ["scripts/ci/validate.ts", "export const size = 1;\nif (size < 1) throw new Error();"],
      ["scripts/ci/helper.ts", "export function read() { return true; }"],
    ]);
    const files = [...sources.keys()];
    const guards = files.slice(0, 2);
    const command = "node scripts/ci/check.ts";
    assert.deepEqual(auditInventory(files, guards, command), []);
    assert.deepEqual(auditInventory(files, [], command).sort(), guards.sort());
    assert.deepEqual(auditInventory(files, guards, command + "\nnode scripts/ci/helper.ts"), ["scripts/ci/helper.ts"]);
  });

  it("resolves workflow entry points without registering comments, filters or command arguments", () => {
    const workflow = [
      "on: { push: { paths: [scripts/ci/filter.ts] } }",
      "# node scripts/ci/comment.ts",
      "jobs:",
      "  audit:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - working-directory: scripts/ci",
      "        run: node check.ts",
      "      - run: echo scripts/ci/helper.ts",
      "      - uses: actions/github-script@v9",
      "        with:",
      "          script: |",
      '            await import(`${process.env.GITHUB_WORKSPACE}/scripts/ci/full-run.ts`);',
    ].join("\n");
    const guards = ["scripts/ci/check.ts", "scripts/ci/full-run.ts"];
    const files = [...guards, "scripts/ci/filter.ts", "scripts/ci/comment.ts", "scripts/ci/helper.ts"];
    assert.deepEqual(auditInventory(files, [], "", [workflow]), guards);
    assert.deepEqual(auditInventory(files, guards, "", [workflow]), []);
  });

  it.each([
    "const a = 1; const b = 2;",
    "function f() { first(); second(); }",
    'export * from "./fixture.js";',
    'export type { A } from "./fixture.js";',
    'import { a as b } from "./fixture.js";\nexport { b as c };',
  ])("rejects a new fixture workaround %s", source => {
    assert.ok(auditShapeChanges("tests/support/fixtures/demo.ts", "", source).length);
  });

  it("permits local exports, long literals, and unchanged existing debt", () => {
    const file = "tests/support/fixtures/demo.ts";
    const source = 'export * from "./fixture.js";';
    assert.deepEqual(auditShapeChanges(file, source, source), []);
    assert.deepEqual(auditShapeChanges(file, "", `const value = "${"x; ".repeat(150)}";\nexport { value };`), []);
  });

  it("reconciles architecture and CI entry points with the guard inventory", () => {
    const files = gitVisibleFiles(["tests/architecture", "scripts/ci"]);
    const entries = [...inventory.guards, ...inventory.repositoryChecks];
    const registered = entries.flatMap(entry => "ciFile" in entry && entry.ciFile ? [entry.ciFile] : []);
    const manifest = z.object({ scripts: z.record(z.string(), z.string()) });
    const { scripts } = manifest.parse(JSON.parse(read("package.json")));
    const commands = Object.values(scripts).join("\n");
    const workflows = gitVisibleFiles([".github/workflows"]).map(read);
    assert.deepEqual(auditInventory(files, [...inventory.guards.map(row => row.file), ...registered], commands, workflows), []);
  });

  it.skipIf(developmentRatchetTarget() !== "development")("checks the merge-base delta including its own files", () => {
    const base = developmentRatchetBase(git);
    const changes = changedTypeScriptFiles(git, base);
    const violations: string[] = [];
    const before = (path: string) => git(["show", `${base}:${path}`]).toString();
    const ledger = helpers + "exception-rulings.json";
    const prior = git(["ls-tree", "--name-only", base, "--", ledger]).length ? rulings.parse(JSON.parse(before(ledger))) : [];
    const permits = rulings.parse(JSON.parse(read(ledger))).filter(row => !prior.some(old => old.ruling === row.ruling));
    for (const { path, status } of changes) {
      const old = status === "A" ? "" : before(path);
      const source = read(path);
      violations.push(...auditShapeChanges(path, old, source));
      if (path.startsWith("tests/architecture/")) violations.push(...auditGrowth(path, old, source, permits));
    }
    const json = git(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=AM", base, "HEAD", "--", "tests/architecture"])
      .toString().split("\0").filter(path => path.endsWith(".json") && path !== ledger);
    for (const path of json) {
      const old = git(["ls-tree", "--name-only", base, "--", path]).length ? before(path) : "";
      violations.push(...auditGrowth(path, old, read(path), permits));
    }
    const audited = new Set([...changes.map(change => change.path), ...json]);
    for (const row of permits) {
      if (!audited.has(row.path) || !row.path.startsWith("tests/architecture/")) violations.push("Unused ruling " + row.ruling);
    }
    assert.deepEqual(violations, []);
  });
});
