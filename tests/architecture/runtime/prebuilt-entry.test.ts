import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { it } from "vitest";
import { z } from "zod";
import { REPO_ROOT, repoRelative, walkFiles } from "../support/helpers/guard-files.js";

const PRODUCTION_ROOTS = ["src/backend", "src/workflow-kit", "src/workflows", "src/models", "src/rules", "scripts/dev", "scripts/release"];
// The resolver names tsx for source runs only; the build id digests it as the source run's loader.
const TSX_OWNERS = new Set(["src/backend/app/host/backend-entry.ts", "src/backend/runtime/build-id.ts"]);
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
    if (ts.isStringLiteralLike(node) && /\.[cm]?ts$/u.test(node.text)) found.push(`${at(start)} starts a .ts entry`);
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

it("starts every production process and thread from the resolver, never through tsx or a .ts entry", () => {
  const violations = PRODUCTION_ROOTS.flatMap(root => walkFiles(join(REPO_ROOT, root)))
    .flatMap(file => entryViolations(repoRelative(file), readFileSync(file, "utf8")));
  assert.deepEqual(violations, []);
});

it("runs the production entries from the built bundle", () => {
  const { scripts } = z.object({ scripts: z.record(z.string(), z.string()) }).parse(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")));
  assert.equal(scripts["dashboard:prod"], "node dist/backend/secure-env-bootstrap.js cli dashboard --prod");
  const launcher = readFileSync(join(REPO_ROOT, "relay.cmd"), "utf8");
  assert.match(launcher, /"%RELAY_NODE%" "%~dp0dist\\backend\\relay\.js" %\*/u);
  assert.doesNotMatch(launcher.replace(/^.*scripts\\build\\backend\.ts.*$/mu, ""), /tsx/u);
  const lines = launcher.split(/\r?\n/u);
  const stop = lines.findIndex(line => line === "if [%1]==[stop] goto launch");
  const build = lines.findIndex(line => line.includes("scripts\\build\\backend.ts"));
  assert.ok(stop !== -1 && stop < build, "stop reaches the launcher before any rebuild");
  const reopen = lines.findIndex(line => line === '"%RELAY_NODE%" "%~dp0dist\\backend\\relay.js" reopen %*');
  assert.ok(reopen !== -1 && reopen < build, "a live launcher reopens before any rebuild");
  const owned = lines.findIndex(line => line === '(call :owned %*) 9>>"%~dp0relay.lock"');
  const ownedSection = lines.indexOf(":owned");
  const ownedReopen = lines.indexOf('"%RELAY_NODE%" "%~dp0dist\\backend\\relay.js" reopen %*', ownedSection);
  assert.ok(owned !== -1 && owned < ownedSection && ownedSection < ownedReopen && ownedReopen < build && build < lines.indexOf(":launch"),
    "probe, build and launch run only while relay.cmd holds relay.lock");
  const validated = lines.findIndex(line => line === ":valid");
  assert.equal(lines.some(line => /^if \/i/u.test(line)), false, "commands match case-sensitively, as relay.js does");
  assert.ok(validated !== -1 && validated < stop && validated < lines.findIndex(line => line.includes("dist\\backend\\relay.js\" goto build")), "arguments are validated before any branch");
});
