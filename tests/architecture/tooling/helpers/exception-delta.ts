import { git, trackedTypeScriptSourcesAt } from "./development-ratchet.js";
import { rulings } from "./exception-entries.js";
import { auditCatchGrowth, auditGrowth, auditListGrowth, auditModuleGrowth, auditShapeDelta } from "./exception-growth.js";
import { cycleInventory, measuredLazyCycles } from "./ratchet-imports.js";
import { changedTypeScriptFiles } from "./touched-file-comments.js";

export function survivingTargets(base: string, readGit = git) {
  const files = (revision: string) => readGit(["ls-tree", "-rz", "--name-only", revision, "--", "src", "scripts", "tests"])
    .toString().split("\0").filter(path => /\.tsx?$/u.test(path));
  const previous = new Set(files(base));
  return files("HEAD").filter(path => previous.has(path));
}

function prefetchChangedBlobs(base: string, readGit: typeof git) {
  const sources = ["src", "scripts", "tests", "electron"].flatMap(root => [root + "/*.ts", root + "/*.tsx"]);
  readGit(["diff", "--numstat", "--no-renames", "--diff-filter=MDT", base, "HEAD", "--", ...sources, "tests/architecture/*.json"]);
}

function previousInventory(path: string, base: string, readGit: typeof git) {
  const exists = readGit(["ls-tree", "--name-only", base, "--", path]).length > 0;
  const previous = exists ? readGit(["show", base + ":" + path]).toString() : "";
  if (path !== "tests/architecture/tooling/helpers/lazy-import-cycles.json") return previous;
  const pins = exists ? cycleInventory.parse(JSON.parse(previous)) : measuredLazyCycles(trackedTypeScriptSourcesAt(base, ["src"], readGit));
  const fields = readGit(["diff", "--relative=src", "--find-renames", "--diff-filter=R", "--name-status", "-z", base, "HEAD", "--", "src/"])
    .toString().split("\0");
  const moves = new Map<string, string>();
  for (let i = 0; i < fields.length - 1; i += 3) {
    moves.set(fields[i + 1], fields[i + 2]);
  }
  if (!moves.size) return JSON.stringify(pins);
  for (const sources of Object.values(pins)) {
    for (const [source, targets] of Object.entries(sources)) {
      delete sources[source];
      sources[moves.get(source) ?? source] = Object.fromEntries(
        Object.entries(targets).map(([target, count]) => [moves.get(target) ?? target, count]),
      );
    }
  }
  return JSON.stringify(pins);
}

type LedgerInput = { ledger: string; base: string; read: (path: string) => string; before: (path: string) => string };

function freshRulings({ ledger, base, read, before }: LedgerInput, readGit: typeof git, violations: string[]) {
  const prior = readGit(["ls-tree", "--name-only", base, "--", ledger]).length ? rulings.parse(JSON.parse(before(ledger))) : [];
  const spent = new Set(prior.map(row => row.ruling));
  return rulings.parse(JSON.parse(read(ledger))).filter(row => {
    if (!spent.has(row.ruling)) return true;
    const index = prior.findIndex(old => JSON.stringify(old) === JSON.stringify(row));
    if (index >= 0) prior.splice(index, 1);
    else if (row.key[0] === "list" && /^tests\/architecture\/.+\.tsx?$/u.test(row.path)) violations.push("Changed ruling " + row.ruling);
    return false;
  });
}

export function exceptionDelta(base: string, read: (path: string) => string, readGit = git,
  { body }: { body: string | undefined } = { body: process.env.PR_BODY }) {
  const helpers = "tests/architecture/tooling/helpers/";
  prefetchChangedBlobs(base, readGit);
  const changes = changedTypeScriptFiles(readGit, base);
  const violations: string[] = [];
  const audited = new Set<string>();
  const before = (path: string) => readGit(["show", `${base}:${path}`]).toString();
  const deleted = readGit(["diff", "--no-renames", "--name-only", "-z", "--diff-filter=D", base, "HEAD",
    "--", "src/", "scripts/", "tests/", "electron/"]).toString().split("\0").filter(path => /\.tsx?$/u.test(path));
  const delta = deleted.map(path => ({ path, before: before(path), after: "" }));
  const ledger = helpers + "exception-rulings.json";
  const permits = freshRulings({ ledger, base, read, before }, readGit, violations);
  for (const { path, status } of changes) {
    const old = status === "A" ? "" : before(path);
    const source = read(path);
    delta.push({ path, before: old, after: source });
  }
  violations.push(...auditShapeDelta(delta));
  for (const change of delta) {
    if (!change.path.startsWith("tests/architecture/") || !change.after) continue;
    audited.add(change.path);
    const errors = change.path.endsWith("/reviewed-catch-defaults.ts")
      ? auditCatchGrowth(change.path, { ...change, delta }, permits, body)
      : auditListGrowth(change, permits, body);
    violations.push(...errors);
  }
  const json = readGit(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=AM", base, "HEAD", "--", "tests/architecture"])
    .toString().split("\0").filter(path => path.endsWith(".json") && path !== ledger);
  for (const path of json) {
    audited.add(path);
    const old = previousInventory(path, base, readGit);
    const errors = path === helpers + "module-interfaces.json"
      ? auditModuleGrowth(old, read(path), { targets: survivingTargets(base, readGit), delta }, permits)
      : auditGrowth(path, old, read(path), permits);
    violations.push(...errors);
  }
  for (const row of permits) {
    if (!audited.has(row.path) || !row.path.startsWith("tests/architecture/")) violations.push("Unused ruling " + row.ruling);
  }
  return violations;
}
