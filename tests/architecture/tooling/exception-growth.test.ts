import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { z } from "zod";
import inventory from "../../../docs/guard-inventory.json" with { type: "json" };
import { developmentRatchetBase, gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";
import { developmentRatchetTarget, git } from "./helpers/development-ratchet.js";
import { auditShapeChanges, catchError, catchTransfer, conditionDecisionErrors, fixedExceptionDelta, listDelta, sqlSource } from "./helpers/exception-delta-fixture.js";
import { exceptionDelta, survivingTargets } from "./helpers/exception-delta.js";
import { auditCatchGrowth, auditGrowth, auditInventory, auditListGrowth, auditModuleGrowth, auditShapeDelta } from "./helpers/exception-growth.js";
import { REVIEWED_CATCH_DEFAULTS } from "./helpers/reviewed-catch-defaults.js";
const helpers = "tests/architecture/tooling/helpers/";
const sql = "tests/architecture/storage/fixtures/table-sql-owner/exceptions.json";
const shape = helpers + "shape-baseline.json";
const ruling = "https://github.com/julianthant/hr-relay/issues/123#issuecomment-456";
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");
describe("exception growth", () => {
  it("rejects #2626 bd901cbe94 cross-owner run_references and accepts the restored pin", () => {
    const before = sqlSource({ commands: 1, run_search: 1 });
    const grown = sqlSource({ commands: 1, run_search: 1, run_references: 1 });
    assert.deepEqual(auditGrowth(sql, before, grown, []), [
      sql + ': ["src/backend/storage/sqlite/authority-inspection.ts","tables","run_references"] 0 -> 1 requires a ruling',
    ]);
    assert.deepEqual(auditGrowth(sql, before, sqlSource({ run_search: 1, commands: 1 }), []), []);
  });
  it("compares counts even when the total decreases", () => {
    assert.equal(auditGrowth(sql, sqlSource({ a: 3, b: 1 }), sqlSource({ b: 2 }), []).length, 1);
    assert.deepEqual(auditGrowth(sql, sqlSource({ a: 3, b: 1 }), sqlSource({ a: 2 }), []), []);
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
    const empty = file === "kept-comments.json" ? "[]" : "{}";
    assert.equal(auditGrowth(helpers + file, empty, before, []).length, 1);
    assert.equal(auditGrowth(helpers + file, before, after, []).length, 1);
    assert.deepEqual(auditGrowth(helpers + file, after, empty, []), []);
  });
  it("preserves ordered findings across a fixed merge-base delta", () => {
    assert.deepEqual(fixedExceptionDelta(), [
      "src/added.ts: joined statements third(); fourth();",
      "src/changed.ts: joined statements first(); second();",
      helpers + 'lazy-import-cycles.json: ["other","load.ts","new.ts"] 0 -> 1 requires a ruling',
      helpers + 'lazy-import-cycles.json: ["other","load.ts","doubled.ts"] 1 -> 2 exceeds an absolute ceiling',
      shape + ': ["rule","file"] 1 -> 2 exceeds an absolute ceiling',
    ]);
  });
  it("rejects new or increased cyclic imports even when the checked inventory changes too", () => {
    const file = helpers + "lazy-import-cycles.json";
    const pins = (count: number) => JSON.stringify({ storage: { a: { b: count } }, dashboard: {}, other: {} });
    assert.equal(auditGrowth(file, "", pins(1), []).length, 1);
    assert.equal(auditGrowth(file, pins(1), pins(2), []).length, 1);
    assert.match(auditGrowth(file, pins(1), pins(2), [{ path: file, key: ["storage", "a", "b"], count: 2, ruling }]).join(" "), /absolute ceiling/u);
    assert.deepEqual(auditGrowth(file, pins(1), "{}", []), []);
  });
  it("matches deleted shape findings once across the merge-base delta", () => {
    const before = "first(); second();\nconst sum = " + "other + ".repeat(30) + "last;";
    const path = "src/moved.ts";
    const moved = { path, before: "", after: before };
    const removed = { path: "src/original.ts", before, after: "" };
    assert.deepEqual(auditShapeDelta([moved, removed]), []);
    assert.deepEqual(auditShapeDelta([removed, { ...moved, after: before + "\nthird(); fourth();" }]), [
      path + ": joined statements third(); fourth();",
    ]);
    const copy = { ...moved, after: "first(); second();" };
    assert.deepEqual(auditShapeDelta([copy, { ...removed, after: before }]), [path + ": joined statements first(); second();"]);
    assert.deepEqual(auditShapeDelta([removed, moved, { ...copy, path: "src/copy.ts" }]), [
      "src/copy.ts: joined statements first(); second();",
    ]);
  });
  it("rejects long code even when a string appears on the same line", () => {
    const source = 'const value = "a" + ' + "other + ".repeat(30) + "last;";
    assert.equal(auditShapeChanges("src/example.ts", "", source).length, 1);
  });
  it("reads the migrated register with the same audit as the historical case", () => {
    const source = read(sql);
    const grown = source.replace("{", '{"added.ts":{"tables":{"extra":1}},');
    assert.deepEqual(auditGrowth(sql, source, grown, []), [
      sql + ': ["added.ts","tables","extra"] 0 -> 1 requires a ruling',
    ]);
  });
  it.each([
    ["untwinned-sources.json", '{"A":"covered"}', '{"A":"covered","B":"covered"}', '{"B":"covered"}'],
    ["dashboard-presentation-file-set.json", '["a"]', '["a","b"]', '["b"]'],
    ["shape-baseline.json", '{"a":1}', '{"a":1,"b":1}', '{"b":1}'],
    ["pending-wire-bindings.json", '{"bindings":[{"binding":"a","direction":"x"}]}',
      '{"bindings":[{"binding":"a","direction":"x"},{"binding":"a","direction":"y"}]}', '{"bindings":[{"binding":"a","direction":"y"}]}'],
  ])("checks additions, replacements and reductions in %s", (file, one, both, other) => {
    assert.equal(auditGrowth(helpers + file, one, both, []).length, 1);
    assert.equal(auditGrowth(helpers + file, one, other, []).length, 1);
    assert.deepEqual(auditGrowth(helpers + file, both, one, []), []);
  });
  it("tracks canonical selector bindings across additions, swaps and reductions", () => {
    const file = "tests/architecture/systems/fixtures/selector-evidence-bindings.json";
    const bindings = (...ids: string[]) => JSON.stringify({ entries: [{
      system: "crm", legacyKey: "key", disposition: "ported", semanticKind: "element",
      canonicalBindings: ids.map(canonicalId => ({ context: "example", canonicalId })),
    }] });
    assert.equal(auditGrowth(file, bindings("a"), bindings("a", "b"), []).length, 1);
    assert.equal(auditGrowth(file, bindings("a"), bindings("b"), []).length, 1);
    assert.deepEqual(auditGrowth(file, bindings("a", "b"), bindings("a"), []), []);
  });
  it("reads the checked-in catch register as structured data", () => {
    const file = helpers + "reviewed-catch-defaults.ts";
    const source = read(file);
    const data = "export const REVIEWED_CATCH_DEFAULTS = " + JSON.stringify(REVIEWED_CATCH_DEFAULTS) + " as const;";
    assert.ok(auditGrowth(file, "", source, []).length > 0);
    assert.deepEqual(auditGrowth(file, source, data, []), []);
    assert.deepEqual(auditGrowth(file, data, source, []), []);
  });
  it("compares statement calls by fingerprint and count without evaluating source", () => {
    const file = helpers + "reviewed-catch-defaults.ts";
    const source = (entry: string) =>
      `export const REVIEWED_CATCH_DEFAULTS = [{ path: "a", reason: "ok", statements: [${entry}] }] as const satisfies readonly ReviewedCatchDefault[];`;
    const one = source('statement("try", "a", 1)');
    const two = source('statement("try", "a", 2)');
    assert.equal(auditGrowth(file, one, two, []).length, 1);
    assert.equal(auditGrowth(file, one, source('statement("try", "b", 1)'), []).length, 1);
    assert.deepEqual(auditGrowth(file, two, one, []), []);
    assert.throws(() => auditGrowth(file, one, source("unknown()"), []));
  });
  it("checks reviewed catch fingerprints and counts independently", () => {
    const file = helpers + "reviewed-catch-defaults.ts";
    const source = (sha256: string, occurrences: number) => "export const REVIEWED_CATCH_DEFAULTS = " +
      JSON.stringify([{ path: "a", statements: [{ kind: "try", sha256, occurrences }] }]) + " as const;";
    assert.equal(auditGrowth(file, source("a", 1), source("b", 1), []).length, 1);
    assert.equal(auditGrowth(file, source("a", 1), source("a", 2), []).length, 1);
    assert.deepEqual(auditGrowth(file, source("a", 2), source("a", 1), []), []);
  });
  it("matches a reviewed catch repin to its source once at the same count", () => {
    const file = helpers + "reviewed-catch-defaults.ts";
    const original = "try { work(); } catch { return false; }";
    const changed = "try { work(); } catch {\n  return false;\n}";
    const row = (path: string, text: string, occurrences = 1) => ({
      path, statements: [{ kind: "try", sha256: createHash("sha256").update(text).digest("hex"), occurrences }],
    });
    const register = (...rows: ReturnType<typeof row>[]) => "export const REVIEWED_CATCH_DEFAULTS = " + JSON.stringify(rows);
    const delta = [{ path: "old.ts", before: original, after: "" }, { path: "new.ts", before: "", after: changed }];
    const before = register(row("old.ts", original));
    const audit = (after: string) => auditCatchGrowth(file, { before, after, delta }, []);
    const moved = row("new.ts", changed);
    assert.deepEqual(audit(register(moved)), []);
    assert.equal(audit(register(moved, row("extra.ts", original))).length, 1);
    assert.equal(audit(register(row("new.ts", changed, 2))).length, 1);
    assert.equal(audit(register(row("new.ts", "unrelated"))).length, 1);
    delta[1].after = "try { different(); } catch { return false; }";
    assert.equal(audit(register(row("new.ts", delta[1].after))).length, 1);
  });
  it.each([
    ["try", "try { read(); } catch { failClosed(); return true; }"],
    ["promise", "read().catch(() => { failClosed(); return true; })"],
  ])("requires a ruling when a %s handler drops or replaces its leading call", (kind, original) => {
    const audit = catchTransfer(kind, original);
    for (const text of [original.replace("failClosed(); ", ""), original.replace("failClosed", "recover")]) {
      assert.deepEqual(audit([{ path: "extra.ts", text }]), [catchError(kind, text)]);
    }
    assert.deepEqual(audit([{ path: "extra.ts", text: original.replace("failClosed();", "failClosed( );") }]), []);
  });
  it.each([
    ["try", "try { readA(); } catch { log(); return false; }", "try { readB(); } catch { log(); return true; }"],
    ["promise", "readA().catch(() => { log(); return false; })", "readB().catch(() => { log(); return true; })"],
  ])("reserves exact %s moves before comparing other owners", (kind, original, unrelated) => {
    const audit = catchTransfer(kind, original);
    const changedDefault = original.replace("false", "true");
    assert.deepEqual(audit([{ path: "extra.ts", text: changedDefault }]), [catchError(kind, changedDefault)]);
    const reformatted = original.replace("log();", " log();");
    for (const text of [unrelated, reformatted]) {
      const extra = { path: "extra.ts", text };
      const exact = { path: "exact.ts", text: original };
      const expected = [catchError(kind, text)];
      if (text === unrelated) assert.deepEqual(audit([extra]), expected);
      assert.deepEqual(audit([extra, exact]), expected);
      assert.deepEqual(audit([exact, extra]), expected);
    }
  });
  it.each([
    ["promise", "refresh().catch(() => undefined)", "refresh().catch( () => undefined )", "undefined"],
    ["try", "try { return read(); } catch { return false; }", "try { return read(); } catch { /* moved */ return false; }", "false"],
  ])("matches the complete %s owner without trivia and preserves its default", (kind, original, formatted, value) => {
    const audit = catchTransfer(kind, original);
    assert.deepEqual(audit([{ path: "extra.ts", text: formatted }]), []);
    const text = formatted.replace(value, "true");
    assert.deepEqual(audit([{ path: "extra.ts", text }]), [catchError(kind, text)]);
  });
  it("requires a fresh link when an assertion ruling changes identity", () => {
    const file = helpers + "loosened-assertion-rulings.json";
    const row = (line: string, link = ruling) => JSON.stringify([{ path: "a", title: "t", line, ruling: link }]);
    assert.deepEqual(auditGrowth(file, "[]", row("a"), []), []);
    assert.equal(auditGrowth(file, row("a"), row("b"), []).length, 1);
    assert.deepEqual(auditGrowth(file, row("a"), row("b", ruling + "7"), []), []);
    assert.deepEqual(auditGrowth(file, row("a"), "[]", []), []);
    assert.throws(() => auditGrowth(file, "[]", row("a", "invalid"), []));
  });
  it("transfers private access only with the removed import of that target", () => {
    const target = "src/private.ts";
    const manifest = (...privateImporters: string[]) => JSON.stringify({ frozenReexportFiles: [],
      modules: [{ folder: "src", interfaces: [], private: [target], privateImporters, frozenImports: [] }] });
    const before = manifest("src/old.ts");
    const statement = 'import { work } from "./private.js";';
    const delta = [
      { path: "src/old.ts", before: statement, after: "" },
      { path: "src/new.ts", before: "", after: statement },
    ];
    const audit = (...callers: string[]) => auditModuleGrowth(before, manifest(...callers), { targets: [target], delta }, []);
    assert.deepEqual(audit("src/new.ts"), []);
    assert.equal(audit("src/new.ts", "src/extra.ts").length, 1);
    assert.equal(audit("src/old.ts", "src/new.ts").length, 1);
    delta[0].after = statement;
    assert.equal(audit("src/new.ts").length, 1);
  });
  it("tracks caller transfers between private targets and folder-wide access", () => {
    const targets = ["src/installation/a.ts", "src/flat-worker-custody.ts"];
    const row = (target: string, privateImporters?: string[]) => ({
      folder: "src", interfaces: [], private: [target], privateImporters, frozenImports: [],
    });
    const manifest = (first?: string[], second = ["b.ts"]) => JSON.stringify({
      frozenReexportFiles: [],
      modules: [row("src/installation/**", first), row("src/flat-worker-custody.ts", second)],
    });
    const before = manifest(["a.ts", "caller.ts"]);
    assert.deepEqual(auditModuleGrowth(manifest(), manifest(["src/kit.ts"]), targets, []), []);
    assert.equal(auditModuleGrowth(manifest(), manifest(["external.ts"]), targets, []).length, 1);
    assert.equal(auditModuleGrowth(before, manifest(["a.ts", "other.ts"]), targets, []).length, 1);
    assert.equal(auditModuleGrowth(before, manifest(["a.ts", "caller.ts", "other.ts"]), targets, []).length, 1);
    assert.equal(auditModuleGrowth(before, manifest(["a.ts"], ["b.ts", "caller.ts"]), targets, []).length, 1);
    assert.equal(auditModuleGrowth(before, manifest(), targets, []).length, 1);
    assert.deepEqual(auditModuleGrowth(before, manifest(["a.ts"]), targets, []), []);
  });
  it("requires a ruling when a surviving file loses its last private owner", () => {
    const target = "src/rules/onboarding/hire-result.ts";
    const owner = { folder: "src", private: [target], interfaces: [], privateImporters: ["src/step.ts"], frozenImports: [] };
    const restricted = JSON.stringify({ modules: [owner], frozenReexportFiles: [] });
    const open = JSON.stringify({ modules: [], frozenReexportFiles: [] });
    const path = helpers + "module-interfaces.json";
    const key = ["privateImporters", target, "**"];
    assert.deepEqual(auditModuleGrowth(restricted, open, [target], []), [
      path + ": " + JSON.stringify(key) + " 0 -> 1 requires a ruling",
    ]);
    assert.deepEqual(auditModuleGrowth(restricted, open, [target], [{ path, key, count: 1, ruling }]), []);
    assert.deepEqual(auditModuleGrowth(open, restricted, [target], []), []);
    const deleted = survivingTargets("base", args => Buffer.from(args.includes("base") ? target + "\0" : "src/step.ts\0"));
    assert.deepEqual(auditModuleGrowth(restricted, open, deleted, []), []);
    const kept = survivingTargets("base", () => Buffer.from(target + "\0"));
    assert.equal(auditModuleGrowth(restricted, open, kept, []).length, 1);
  });
  it("compares concrete files across private pattern changes and overlapping owners", () => {
    const targets = ["src/kit/one.ts", "src/kit/two.ts"];
    const owner = (pattern: string, ...callers: string[]) => ({
      folder: "src", private: [pattern], interfaces: [], privateImporters: callers, frozenImports: [],
    });
    const manifest = (...modules: ReturnType<typeof owner>[]) => JSON.stringify({ modules, frozenReexportFiles: [] });
    const wide = owner("src/kit/**", "a.ts", "b.ts");
    const narrow = owner(targets[0], "a.ts");
    const original = manifest(wide, narrow);
    assert.equal(auditModuleGrowth(original, manifest(wide), targets, []).length, 1);
    assert.deepEqual(auditModuleGrowth(manifest(wide), original, targets, []), []);
    assert.equal(auditModuleGrowth(original, manifest(narrow), targets, []).length, 1);
    assert.deepEqual(auditModuleGrowth(original, manifest(narrow), [targets[0]], []), []);
    assert.deepEqual(auditModuleGrowth(original, manifest(narrow, owner(targets[1], "a.ts", "b.ts")), targets, []), []);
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
  it("uses inventory entries and package executables without counting script arguments", () => {
    const files = ["scripts/ci/check.ts", "scripts/ci/helper.ts", "scripts/ci/full-run.ts"];
    const command = "npx tsx scripts/ci/check.ts scripts/ci/helper.ts";
    assert.deepEqual(auditInventory(files, [files[2]], command), [files[0]]);
    assert.deepEqual(auditInventory(files, [files[2], files[0]], command), []);
    assert.deepEqual(auditInventory(files, ["scripts/ci/missing.ts"], ""), ["scripts/ci/missing.ts"]);
  });
  it.each([false, true])("requires exact list decisions without PR text (landing %s)", landing => {
    const path = helpers + "sample.ts";
    const missing = path + ": " + JSON.stringify(["list", "list", '"new"']) + " 0 -> 1 requires a ruling";
    const unused = (link: string) => path + ": unused ruling " + link;
    const addedKey = JSON.stringify(["list", "<binding defaults>", "exemptions", "<default>", '"fresh"']);
    assert.deepEqual(listDelta(landing, ruling), {
      conditionMissing: conditionDecisionErrors(),
      accepted: [], addedMissing: [helpers + "added.ts: " + addedKey + " 0 -> 1 requires a ruling"],
      missing: [missing], wrong: [missing, unused(ruling)], reused: ["Changed ruling " + ruling + "1", missing],
      duplicate: [unused(ruling)], removal: [], unused: [unused(ruling + "2")],
    });
  });
  it.each([
    ['export const list = ["new"] as const;', "list"],
    ['const list = new Set(["new"]);', "list"],
    ['export default Object.freeze(["new"]);', "default"],
    ['const map = { file: ["new"] };', "map/file"],
    ['export const { exemptions = ["keep", "new"] } = options;', "<binding defaults>/exemptions/<default>", 'export const { exemptions = ["keep"] } = options;'],
    ['const list = new Set(Object.freeze((flag ? ["new"] : ["keep"]) as string[]));', "list/<when flag>", 'const list = new Set(flag ? [] : ["keep"]);'],
    ['const list = new Set(flag ? ["keep"] : (["new"] satisfies string[])!);', "list/<unless flag>", 'const list = new Set(flag ? ["keep"] : []);'],
    ['const list = [\n  "new",\n];', "list"],
    ['const list = [...["keep", "new"]];', "list", 'const list = [...["keep"]];'],
    ['const list = [...["keep", "new"].map(x => x)];', "list/<map>/x => x", 'const list = [...["keep"].map(x => x)];'],
    ['const list = new Set([...(flag ? ["keep", "new"] : [])]);', "list/<when flag>", 'const list = new Set([...(flag ? ["keep"] : [])]);'],
  ])("checks list additions in %s even when a PR declaration is supplied", (source, owner, before = "") => {
    const path = helpers + "sample.tsx";
    const change = { path, before, after: source };
    const permit = { path, key: ["list", ...owner.split("/"), '"new"'], count: 1, ruling };
    const missing = [path + ": " + JSON.stringify(permit.key) + " 0 -> 1 requires a ruling"];
    const declaration = path + " Ruling: " + ruling;
    assert.deepEqual(auditListGrowth(change, []), missing);
    assert.deepEqual(auditListGrowth(change, [], declaration), missing);
    for (const body of ["", path + ".other Ruling: " + ruling, path + " Ruling: invalid", declaration + "9"]) {
      assert.deepEqual(auditListGrowth(change, [permit], body), [path + " requires a Ruling: link in the PR body"]);
    }
    assert.deepEqual(auditListGrowth(change, [permit], declaration), []);
    assert.deepEqual(auditListGrowth({ ...change, before: source }, []), []);
  });
  it("matches the list owner, entry and multiplicity", () => {
    const path = helpers + "sample.ts";
    const change = { path, before: 'const a = ["x"];', after: 'const a = ["x", "x"];' };
    const permit = { path, key: ["list", "a", '"x"'], count: 2, ruling };
    assert.deepEqual(auditListGrowth(change, [permit]), []);
    for (const key of [["list", "b", '"x"'], ["list", "a", '"y"']]) assert.equal(auditListGrowth(change, [{ ...permit, key }]).length, 2);
    assert.equal(auditListGrowth(change, [{ ...permit, path: path + "x" }]).length, 1);
    assert.equal(auditListGrowth({ path, before: 'const a = f(["x"], []);', after: 'const a = f([], ["x"]);' }, []).length, 1);
    assert.equal(auditListGrowth({ path, before: 'const a = [...other];', after: 'const a = [other];' }, []).length, 1);
    const before = 'const a = ["one", "two"].map(field => field);';
    assert.equal(auditListGrowth({ path, before, after: before.replace("=> field", '=> "other." + field') }, []).length, 2);
  });
  it.each([
    ['const a = new Set(["a", "b"] as const);', 'const a = new Set(Object.freeze(["b"]));', helpers + "sample.ts"],
    ['const a = new Set(flag ? ["a", "b"] : ["x", "y"]);', 'const a = new Set(Object.freeze((flag ? ["b"] : ["x"]) as string[]));', helpers + "sample.ts"],
    ['const { a = ["a", "b"] } = options;', 'const { a = ["b"] } = options;', helpers + "sample.ts"],
    ['const a = [...(flag ? ["a", "b"] : [])];', 'const a = [...Object.freeze(flag ? ["b"] : [])];', helpers + "sample.ts"],
    ['const a = [...["a", "b"].map(x => x)];', 'const a = [...["b"].map(x => x)];', helpers + "sample.ts"],
    ['const a = [...["a", "b"].map((x, i) => x + i)];', 'const a = [...["a"].map((x, i) => x + i)];', helpers + "sample.ts"],
    ["", "function f() { return [1]; }", helpers + "sample.ts"],
    ["", "class C { values = [1]; }", helpers + "sample.ts"],
    ["const a = [];", "const a = [];\nconst b = 1;", helpers + "sample.ts"],
    ["", "const a = [1];", "src/a.ts"],
  ])("ignores out-of-scope changes and removals from %s to %s in %s", (before, after, path) => {
    assert.deepEqual(auditListGrowth({ path, before, after }, []), []);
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
    assert.deepEqual(auditInventory(files, [...inventory.guards.map(row => row.file), ...registered], commands), []);
  });
  it.skipIf(developmentRatchetTarget() !== "development")("checks the merge-base delta including its own files", () => {
    const base = developmentRatchetBase(git);
    const violations = exceptionDelta(base, read);
    assert.deepEqual(violations, []);
  });
});
