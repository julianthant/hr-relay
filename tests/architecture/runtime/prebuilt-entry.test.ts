import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { it } from "vitest";
import { z } from "zod";
import { REPO_ROOT, repoRelative, walkFiles } from "../support/helpers/guard-files.js";

const PRODUCTION_ROOTS = ["src/backend", "src/workflow-kit", "src/workflows", "src/models", "src/rules", "scripts/dev", "scripts/release", "electron"];
// The resolver names tsx for source runs only; the build id digests it as the source run's loader.
const TSX_OWNERS = new Set(["src/backend/app/host/backend-entry.ts", "src/backend/runtime/build-id.ts"]);
const RELAY_START = "scripts/dev/relay-start.ts";
const STARTERS = new Set(["spawn", "spawnSync", "fork", "execFile", "execFileSync", "Worker"]);

function calleeName(node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return undefined;
}

/** Process and thread starts whose arguments, followed through local bindings and starter aliases, name a module without the entry resolver; and literal tsx loaders. */
export function entryViolations(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const starters = new Set(STARTERS);
  const bindings = new Map<string, ts.Expression[]>();
  const bind = (name: string, value: ts.Expression) => { bindings.set(name, [...bindings.get(name) ?? [], value]); };
  const collect = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && STARTERS.has((node.propertyName ?? node.name).text)) starters.add(node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) bind(node.name.text, node.initializer);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) bind(node.left.text, node.right);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const at = (node: ts.Node) => `${path}:${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)}`;
  // Each start follows a binding once, so shared names cannot multiply the walk.
  const unresolved = (node: ts.Node, start: ts.Node, followed: Set<string>): void => {
    if (ts.isCallExpression(node) && calleeName(node.expression) === "backendEntry") return;
    // relay-start.ts imports only Node builtins, so plain Node runs it by type stripping.
    if (ts.isStringLiteralLike(node) && /\.[cm]?ts$/u.test(node.text) && !/(?:^|\/)relay-start\.ts$/u.test(node.text)) found.push(`${at(start)} starts a .ts entry`);
    if (ts.isMetaProperty(node) || ts.isStringLiteralLike(node) && node.text === "tsx") found.push(`${at(start)} starts a module without backendEntry`);
    if (ts.isIdentifier(node) && !followed.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
      followed.add(node.text);
      for (const value of bindings.get(node.text) ?? []) unresolved(value, start, followed);
    }
    ts.forEachChild(node, child => { unresolved(child, start, followed); });
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && starters.has(calleeName(node.expression) ?? "")) {
      // The options object holds cwd and env, not the entry; a tsx loader there is still caught as a name.
      for (const argument of node.arguments ?? []) if (!ts.isObjectLiteralExpression(argument)) unresolved(argument, node, new Set());
    }
    if (ts.isStringLiteralLike(node) && (node.text === "tsx" || /^tsx\s/u.test(node.text)) && !TSX_OWNERS.has(path)) found.push(`${at(node)} names tsx`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

it("detects tsx and unresolved entries in a process or thread start", () => {
  assert.deepEqual(entryViolations("x.ts", [
    'spawn(process.execPath, ["--import", "tsx", "scripts/dev/relay.ts"]);',
    'new Worker(new URL("./thread.js", import.meta.url));',
    "fork(fileURLToPath(import.meta.url));",
    'new Worker(backendEntry(new URL("./thread.js", import.meta.url)), { execArgv: workerExecArgv() });',
    'const entry = join(root, "scripts", "dev", "relay-backend.ts");',
    "fork(entry);",
    'import { spawn as spawnChildProcess } from "node:child_process";',
    'spawnChildProcess(process.execPath, [fileURLToPath(new URL("./child.js", import.meta.url))]);',
    "const resolved = fileURLToPath(backendEntry(import.meta.url));",
    "spawnChildProcess(process.execPath, [resolved], { cwd: fileURLToPath(new URL(\"..\", import.meta.url)) });",
  ].join("\n")), [
    "x.ts:1 starts a module without backendEntry", "x.ts:1 starts a .ts entry", "x.ts:1 names tsx",
    "x.ts:2 starts a module without backendEntry", "x.ts:3 starts a module without backendEntry",
    "x.ts:6 starts a .ts entry", "x.ts:8 starts a module without backendEntry",
  ]);
});

// The release smoke re-runs itself under tsx once per deploy, in the checkout it verifies; it is not a dashboard process.
const RELEASE_SMOKE = "scripts/release/production-smoke.ts";

function releaseSmokeProbeLines(text: string): string[] {
  return text.split("\n").flatMap((line, index) =>
    /^\s*execFile\(join\(checkout, "node_modules", "\.bin", "tsx"\), \[join\(checkout, "scripts", "release", "production-smoke\.ts"\), origin\],$/u.test(line)
      ? [`${RELEASE_SMOKE}:${String(index + 1)}`] : []);
}

it("starts every production process and thread from the resolver, never through tsx or a .ts entry", () => {
  const probes = releaseSmokeProbeLines(readFileSync(join(REPO_ROOT, RELEASE_SMOKE), "utf8"));
  assert.equal(probes.length, 1, "the release smoke starts only its own checkout probe");
  const violations = [...PRODUCTION_ROOTS.flatMap(root => walkFiles(join(REPO_ROOT, root))), join(REPO_ROOT, "src/cli.ts")]
    .filter(file => repoRelative(file) !== RELAY_START)
    .flatMap(file => entryViolations(repoRelative(file), readFileSync(file, "utf8")))
    .filter(found => !probes.includes(found.replace(/ (?:starts|names).*$/u, "")));
  assert.deepEqual(violations, []);
});

it("lets relay-start.ts start only its short-lived tsx build, and keeps the launcher free of the build", () => {
  const text = readFileSync(join(REPO_ROOT, RELAY_START), "utf8");
  const builds = text.split("\n").flatMap((line, index) => /\bfork\(join\(ROOT, "scripts", "build", "backend\.ts"\), \["bound"\], \{.*execArgv: \["--import", "tsx"\]/u.test(line) ? [`${RELAY_START}:${String(index + 1)}`] : []);
  assert.equal(builds.length, 1);
  assert.deepEqual([...new Set(entryViolations(RELAY_START, text).map(found => found.replace(/ (?:starts|names).*$/u, "")))], builds);
  assert.doesNotMatch(text, /^import .* from "(?!node:)/mu, "plain Node runs it: Node builtins only");
  assert.doesNotMatch(readFileSync(join(REPO_ROOT, "scripts/dev/relay.ts"), "utf8"), /build\/backend/u, "the launcher never builds");
});

it("runs the production entries from the built bundle", () => {
  const { scripts } = z.object({ scripts: z.record(z.string(), z.string()) }).parse(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")));
  assert.equal(scripts["dashboard:prod"], "node scripts/dev/relay-start.ts serve", "dashboard:prod runs plain Node, which holds the profile bind and builds only in a short-lived child");
  assert.deepEqual(Object.entries(scripts).filter(([name, command]) => /^(pre|post)/u.test(name) && /npm run (?:build|build:backend|web:build)(?![\w:-])/u.test(command)), [], "no hook builds a bundle");
  const launcher = readFileSync(join(REPO_ROOT, "relay.cmd"), "utf8");
  const lines = launcher.split(/\r?\n/u);
  const start = lines.findIndex(line => line === '"%RELAY_NODE%" "%~dp0scripts\\dev\\relay-start.ts" %*');
  assert.doesNotMatch(launcher.replace(/^rem .*$/gmu, ""), /tsx|dist\\backend/u, "every start goes to relay-start.ts under plain Node, which takes the profile bind before any build");
  assert.doesNotMatch(launcher, /relay\.lock/u, "the profile bind is the only start ownership");
  const validated = lines.findIndex(line => line === ":valid");
  assert.equal(lines.some(line => /^if \/i/u.test(line)), false, "commands match case-sensitively, as relay.js does");
  assert.ok(validated !== -1 && validated < start, "arguments are validated before the start");
});
