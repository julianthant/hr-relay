import { git, trackedTypeScriptSourcesAt } from "./development-ratchet.js";
import { rulings } from "./exception-entries.js";
import { auditCatchGrowth, auditGrowth, auditModuleGrowth, auditShapeDelta, listRulingFiles } from "./exception-growth.js";
import { measuredLazyCycles } from "./ratchet-imports.js";
import { changedTypeScriptFiles } from "./touched-file-comments.js";

function addedLines(base: string, path: string, readGit: typeof git) {
  const diff = readGit(["diff", "--no-renames", "-U0", base, "HEAD", "--", path]).toString();
  return [...diff.matchAll(/^@@ -[0-9,]+ \+(\d+)(?:,(\d+))? @@/gmu)].flatMap(match =>
    Array.from({ length: Number(match[2] ?? 1) }, (_, offset) => Number(match[1]) + offset));
}

export function survivingTargets(base: string, readGit = git) {
  const files = (revision: string) => readGit(["ls-tree", "-rz", "--name-only", revision, "--", "src", "scripts", "tests"])
    .toString().split("\0").filter(path => /\.tsx?$/u.test(path));
  const previous = new Set(files(base));
  return files("HEAD").filter(path => previous.has(path));
}

function listViolations(lists: Parameters<typeof listRulingFiles>[0]) {
  const body = process.env.PR_BODY;
  const messages = listRulingFiles(lists, body).map(path => path + " requires a Ruling: link in the PR body");
  if (body !== undefined) return messages;
  for (const message of messages) process.stdout.write(message + "\n");
  return [];
}

function prefetchChangedBlobs(base: string, readGit: typeof git) {
  const sources = ["src", "scripts", "tests", "electron"].flatMap(root => [root + "/*.ts", root + "/*.tsx"]);
  readGit(["diff", "--numstat", "--no-renames", "--diff-filter=MDT", base, "HEAD", "--", ...sources, "tests/architecture/*.json"]);
}

function previousInventory(path: string, base: string, readGit: typeof git) {
  if (readGit(["ls-tree", "--name-only", base, "--", path]).length) return readGit(["show", base + ":" + path]).toString();
  if (path !== "tests/architecture/tooling/helpers/lazy-import-cycles.json") return "";
  return JSON.stringify(measuredLazyCycles(trackedTypeScriptSourcesAt(base, ["src"], readGit)));
}

export function exceptionDelta(base: string, read: (path: string) => string, readGit = git) {
  const helpers = "tests/architecture/tooling/helpers/";
  prefetchChangedBlobs(base, readGit);
  const changes = changedTypeScriptFiles(readGit, base);
  const violations: string[] = [];
  const lists: { path: string; source: string; added: number[] }[] = [];
  const before = (path: string) => readGit(["show", `${base}:${path}`]).toString();
  const deleted = readGit(["diff", "--no-renames", "--name-only", "-z", "--diff-filter=D", base, "HEAD",
    "--", "src/", "scripts/", "tests/", "electron/"]).toString().split("\0").filter(path => /\.tsx?$/u.test(path));
  const delta = deleted.map(path => ({ path, before: before(path), after: "" }));
  const ledger = helpers + "exception-rulings.json";
  const prior = readGit(["ls-tree", "--name-only", base, "--", ledger]).length ? rulings.parse(JSON.parse(before(ledger))) : [];
  const permits = rulings.parse(JSON.parse(read(ledger))).filter(row => !prior.some(old => old.ruling === row.ruling));
  for (const { path, status } of changes) {
    const old = status === "A" ? "" : before(path);
    const source = read(path);
    delta.push({ path, before: old, after: source });
    if (!path.startsWith("tests/architecture/")) continue;
    lists.push({ path, source, added: addedLines(base, path, readGit) });
  }
  for (const change of delta.filter(item => item.after && item.path.startsWith("tests/architecture/") && item.path.endsWith("/reviewed-catch-defaults.ts"))) {
    violations.push(...auditCatchGrowth(change.path, { ...change, delta }, permits));
  }
  violations.push(...auditShapeDelta(delta), ...listViolations(lists));
  const json = readGit(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=AM", base, "HEAD", "--", "tests/architecture"])
    .toString().split("\0").filter(path => path.endsWith(".json") && path !== ledger);
  for (const path of json) {
    const old = previousInventory(path, base, readGit);
    const errors = path === helpers + "module-interfaces.json"
      ? auditModuleGrowth(old, read(path), { targets: survivingTargets(base, readGit), delta }, permits)
      : auditGrowth(path, old, read(path), permits);
    violations.push(...errors);
  }
  const audited = new Set([...json, ...changes.map(change => change.path).filter(path => path.endsWith("/reviewed-catch-defaults.ts"))]);
  for (const row of permits) {
    if (!audited.has(row.path) || !row.path.startsWith("tests/architecture/")) violations.push("Unused ruling " + row.ruling);
  }
  return violations;
}
