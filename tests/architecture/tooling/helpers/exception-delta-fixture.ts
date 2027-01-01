import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { developmentRatchetBase } from "../../support/helpers/guard-files.js";
import type { git } from "./development-ratchet.js";
import { exceptionDelta } from "./exception-delta.js";
import { auditCatchGrowth, auditShapeDelta } from "./exception-growth.js";

type Fixture = {
  write: (path: string, text: string) => void;
  commit: () => void;
  readGit: typeof git;
  read: (path: string) => string;
};

const helpers = "tests/architecture/tooling/helpers/";
function identity() {
  return ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false"];
}

function withRepository<Result>(run: (fixture: Fixture) => Result) {
  const cwd = mkdtempSync(join(tmpdir(), "relay-exception-delta-"));
  const readGit: typeof git = (args, input) => execFileSync("git", args, { cwd, input });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  const commit = () => {
    readGit(["add", "-A"]);
    readGit([...identity(), "commit", "-qm", "Record delta"]);
  };
  try {
    readGit(["init", "-q", "-b", "development"]);
    return run({ write, commit, readGit, read: path => readFileSync(join(cwd, path), "utf8") });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export function fixedExceptionDelta() {
  return withRepository(({ write, commit, readGit, read }) => {
    const moved = "first(); second();";
    write(helpers + "exception-rulings.json", "[]");
    write(helpers + "shape-baseline.json", '{"rule":{"file":1}}');
    write("src/load.ts", 'export const load = () => [import("./old.js"), import("./first.js"), import("./second.js")];');
    write("src/first.ts", 'export { load as first } from "./load.js";');
    write("src/second.ts", 'export { load as second } from "./load.js";');
    write("src/old.tsx", 'export { load } from "./load.js";');
    write("src/removed.ts", moved);
    write("src/changed.ts", "keep(); existing();");
    commit();
    readGit(["rm", "-q", "src/removed.ts"]);
    readGit(["mv", "src/first.ts", "src/moved.ts"]);
    readGit(["mv", "src/second.ts", "src/doubled.ts"]);
    write("src/load.ts", 'export const load = () => [import("./old.js"), import("./new.js"), import("./moved.js"), import("./doubled.js"), import("./doubled.js")];');
    write("src/new.ts", 'export { load } from "./load.js";');
    write(helpers + "lazy-import-cycles.json", JSON.stringify({
      storage: {}, dashboard: {}, other: { "load.ts": { "old.tsx": 1, "new.ts": 1, "moved.ts": 1, "doubled.ts": 2 } },
    }));
    write("src/added.ts", moved + "\nthird(); fourth();");
    write("src/changed.ts", "keep(); existing();\n" + moved);
    write(helpers + "shape-baseline.json", '{"rule":{"file":2}}');
    commit();
    return exceptionDelta("HEAD^", read, readGit, { body: undefined });
  });
}

function mergeTopic(readGit: typeof git, topic: string) {
  readGit(["checkout", "-q", "development"]);
  readGit([...identity(), "merge", "-q", "--no-ff", "--no-edit", topic]);
}

export function nonGrowingListChanges() {
  return [
    ['const a = new Set(["a", "b"] as const);', 'const a = new Set(Object.freeze(["b"]));', helpers + "sample.ts"],
    ['const a = new Set(flag ? ["a", "b"] : ["x", "y"]);', 'const a = new Set(Object.freeze((flag ? ["b"] : ["x"]) as string[]));', helpers + "sample.ts"],
    ['const { a = ["a", "b"] } = options;', 'const { a = ["b"] } = options;', helpers + "sample.ts"],
    ['const a = [...(flag ? ["a", "b"] : [])];', 'const a = [...Object.freeze(flag ? ["b"] : [])];', helpers + "sample.ts"],
    ['const a = [...["a", "b"].map(x => x)];', 'const a = [...["b"].map(x => x)];', helpers + "sample.ts"],
    ['const a = [...["a", "b"].map((x, i) => x + i)];', 'const a = [...["a"].map((x, i) => x + i)];', helpers + "sample.ts"],
    ['const a = (flag ? ["keep", "drop"] : []).map((x, i) => x + i);', 'const a = (flag ? ["keep"] : []).map((x, i) => x + i);', helpers + "sample.ts"],
    ['const a = ["keep"].flatMap(function (x) { return [x, "drop"]; });', 'const a = ["keep"].flatMap(function (x) { return [x]; });', helpers + "sample.ts"],
    ["", "function f() { return [1]; }", helpers + "sample.ts"],
    ["", "class C { values = [1]; }", helpers + "sample.ts"],
    ["const a = [];", "const a = [];\nconst b = 1;", helpers + "sample.ts"],
    ["", "const a = [1];", "src/a.ts"],
    ['const a = ["drop", "keep"].map((value, _index) => value);', 'const a = ["keep"].map((value, _index) => value);', helpers + "sample.ts"],
    ['const a = [...["drop", "keep"].map((value, index) => value.index)];', 'const a = [...["keep"].map((value, index) => value.index)];', helpers + "sample.ts"],
    ['const a = new Set(["drop", "keep"].flatMap((value, _index) => [value]));', 'const a = new Set(["keep"].flatMap((value, _index) => [value]));', helpers + "sample.ts"],
  ] as const;
}

export function conditionDecisionErrors() {
  const conditional = helpers + "conditional.ts";
  const keys = ["array", "set", "spreadOwner"].map(owner => ["list", owner, "<when external>", '"member"']);
  keys.push(["list", "mapped", "<map>", "field => field", '"optionalFields[]"']);
  return keys.map(key => conditional + ": " + JSON.stringify(key) + " 0 -> 1 requires a ruling");
}

function conditionalDecisions(permit: { path: string; key: string[]; count: number; ruling: string }, path: string) {
  const next = { ...permit, path, ruling: permit.ruling + "4" };
  return [
    ...["array", "set", "spreadOwner"].map(owner => ({ ...next, key: ["list", owner, "<when external>", '"member"'] })),
    { ...next, key: ["list", "mapped", "<map>", "field => field", '"optionalFields[]"'] },
  ];
}

function conditionalLists(condition: string, spreadMembers: string) {
  const workbookFields = condition === "internal" ? '["keyFieldId", "oldField[]"]' : '["keyFieldId", "optionalFields[]"]';
  return [
    "const array = " + condition + ' ? ["member"] : [];',
    "const set = " + condition + ' ? new Set(["member"]) : new Set();',
    "const spreadOwner = [...(" + condition + ' ? ["member"] : [])];',
    "const spread = [...(flag ? " + spreadMembers + " : [])];",
    "const setSpread = new Set([...(flag ? " + spreadMembers + " : [])]);",
    "const mapped = [..." + workbookFields + ".map(field => field)];",
    'const expanded = ["start", "compatibility"].flatMap(surface => {',
    '  const prefix = surface + ".";',
    '  return ' + spreadMembers + '.map(field => prefix + field);',
    '});',
  ].join("\n");
}

export function listDelta(landing: boolean, ruling: string) {
  return withRepository(({ write, commit, readGit, read }) => {
    const path = helpers + "sample.ts";
    const ledger = helpers + "exception-rulings.json", conditional = helpers + "conditional.ts";
    const permit = { path, key: ["list", "list", '"new"'], count: 1, ruling };
    const earlier = { ...permit, key: ["list", "list", '"old"'], ruling: ruling + "1" };
    const added = { ...permit, path: helpers + "added.ts", ruling: ruling + "3",
      key: ["list", "<binding defaults>", "exemptions", "<default>", '"fresh"'] };
    const conditions = conditionalDecisions(permit, conditional);
    write(ledger, JSON.stringify([earlier]));
    write(path, 'const list = new Set(["old", "keep"]);');
    write(conditional, conditionalLists("internal", '["drop", "keep"]'));
    commit();
    readGit(["update-ref", "refs/remotes/origin/development", "HEAD"]);
    readGit(["checkout", "-qb", "topic-add"]);
    write(path, 'const list = new Set(["keep", "new"]);');
    write(added.path, 'export const { exemptions = ["fresh"] } = options;');
    write(conditional, conditionalLists("external", '["keep"]'));
    const priorDecisions = [earlier, ...conditions];
    write(ledger, JSON.stringify([...priorDecisions, permit, added]));
    commit();
    if (landing) {
      readGit(["checkout", "-q", "development"]);
      write(helpers + "landed.ts", 'const earlier = ["already landed"];');
      commit();
      mergeTopic(readGit, "topic-add");
    }
    const audit = (rows?: typeof permit[], body?: string) => exceptionDelta(developmentRatchetBase(readGit),
      file => rows !== undefined && file === ledger ? JSON.stringify(rows) : read(file), readGit, { body });
    const accepted = audit();
    const declarations = [permit, added, ...conditions].map(row => row.path + " Ruling: " + row.ruling).join("\n");
    const bodyAccepted = audit(undefined, declarations);
    const bodyMissing = audit(undefined, "Unrelated PR text");
    const conditionMissing = audit([earlier, permit, added]);
    const addedMissing = audit([...priorDecisions, permit]);
    const missing = audit([...priorDecisions, added]);
    const wrong = audit([...priorDecisions, added, { ...permit, count: 2 }]);
    const reused = audit([...priorDecisions, added, { ...permit, ruling: earlier.ruling }]);
    const duplicate = audit([...priorDecisions, added, permit, permit]);
    if (landing) readGit(["checkout", "-qb", "topic-remove"]);
    readGit(["rm", "-q", added.path, conditional]);
    write(path, 'const list = new Set(["keep"]);');
    write(ledger, JSON.stringify([]));
    commit();
    if (landing) mergeTopic(readGit, "topic-remove");
    return { accepted, conditionMissing, addedMissing, missing, wrong, reused, duplicate, bodyAccepted, bodyMissing, removal: audit(),
      unused: audit([{ ...permit, ruling: ruling + "2" }]) };
  });
}

export function catchError(kind: string, text: string) {
  const key = JSON.stringify(["extra.ts", kind, createHash("sha256").update(text).digest("hex")]);
  return helpers + "reviewed-catch-defaults.ts: " + key + " 0 -> 1 requires a ruling";
}

export function catchTransfer(kind: string, original: string) {
  type Owner = { path: string; text: string };
  const register = (owners: Owner[]) => "export const REVIEWED_CATCH_DEFAULTS = " + JSON.stringify(owners.map(({ path, text }) => ({
    path, statements: [{ kind, sha256: createHash("sha256").update(text).digest("hex"), occurrences: 1 }],
  })));
  const before = register([{ path: "old.ts", text: original }]);
  return (owners: Owner[]) => {
    const delta = owners.map(({ path, text }) => ({ path, before: "", after: text }));
    delta.push({ path: "old.ts", before: original, after: "" });
    return auditCatchGrowth(helpers + "reviewed-catch-defaults.ts", { before, after: register(owners), delta }, []);
  };
}

export function sqlSource(tables: Record<string, number>) {
  return JSON.stringify({ "src/backend/storage/sqlite/authority-inspection.ts": { reason: "Inspection", tables } });
}

export function auditShapeChanges(path: string, before: string, after: string) {
  return auditShapeDelta([{ path, before, after }]);
}
