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

/** Process and thread starts whose arguments name a module without the entry resolver, and literal tsx loaders. */
export function entryViolations(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const at = (node: ts.Node) => `${path}:${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)}`;
  const unresolved = (node: ts.Node, start: ts.Node): void => {
    if (ts.isCallExpression(node) && calleeName(node.expression) === "backendEntry") return;
    if (ts.isStringLiteralLike(node) && /\.[cm]?ts$/u.test(node.text)) found.push(`${at(start)} starts a .ts entry`);
    if (ts.isMetaProperty(node) || ts.isStringLiteralLike(node) && node.text === "tsx") found.push(`${at(start)} starts a module without backendEntry`);
    ts.forEachChild(node, child => { unresolved(child, start); });
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && STARTERS.has(calleeName(node.expression) ?? "")) {
      for (const argument of node.arguments ?? []) unresolved(argument, node);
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
  ].join("\n")), [
    "x.ts:1 starts a module without backendEntry", "x.ts:1 starts a .ts entry", "x.ts:1 names tsx",
    "x.ts:2 starts a module without backendEntry", "x.ts:3 starts a module without backendEntry",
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
});
