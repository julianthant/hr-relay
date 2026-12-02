import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { it } from "vitest";
import packageJson from "../../../package.json" with { type: "json" };
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

const CONFIG = "playwright.smoke.config.ts";
const SMOKE_DIR = "tests/smoke";
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf8");

function configProperties(node: ts.Expression | undefined): Map<string, ts.Expression> {
  assert.ok(node && ts.isObjectLiteralExpression(node), "expected a literal Playwright config object");
  const properties = new Map<string, ts.Expression>();
  for (const property of node.properties) {
    assert.ok(
      ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)),
      "expected a named Playwright config property",
    );
    properties.set(property.name.text, property.initializer);
  }
  return properties;
}

function assertSmokeDirectory(directory: ts.Expression | undefined): void {
  assert.ok(
    directory && ts.isStringLiteral(directory) && resolve(REPO_ROOT, directory.text) === resolve(REPO_ROOT, SMOKE_DIR),
    `testDir must point to ${SMOKE_DIR}`,
  );
}

function assertSmokeConfig(content: string): void {
  const source = ts.createSourceFile(CONFIG, content, ts.ScriptTarget.Latest);
  const exported = source.statements.find(ts.isExportAssignment)?.expression;
  assert.ok(exported && ts.isCallExpression(exported) && ts.isIdentifier(exported.expression)
    && exported.expression.text === "defineConfig", "expected a default defineConfig call");
  assert.equal(exported.arguments.length, 1, "expected one Playwright config object");
  const config = configProperties(exported.arguments[0]);
  assertSmokeDirectory(config.get("testDir"));

  const projects = config.get("projects");
  assert.ok(projects && ts.isArrayLiteralExpression(projects), "expected a literal projects array");
  const names = projects.elements.map(project => {
    const properties = configProperties(project);
    if (properties.has("testDir")) assertSmokeDirectory(properties.get("testDir"));
    const name = properties.get("name");
    assert.ok(name && ts.isStringLiteral(name), "expected a literal project name");
    return name.text;
  });
  assert.deepEqual(names.sort(), ["gallery", "smoke"], "only gallery and smoke projects belong here");
}

function assertSeededSource(path: string, content: string): void {
  assert.doesNotMatch(content, /\b(?:3938|3941)\b/u, `${path} references a live dashboard port`);
  // Seeded UI clicks and startScriptedRun are covered through fixtures. Direct starts must use those fixtures.
  assert.doesNotMatch(
    content,
    /\/api\/v1\/start-plans\b|\b(?:createRunLaunchService|submitStartPlan|startWorkflow)\s*\(|\btype["']?\s*:\s*["']start-run["']|\bdryRun["']?\s*:\s*false\b/u,
    `${path} references a direct workflow start`,
  );
}

function assertSmokeScript(command: unknown): void {
  assert.equal(command, `playwright test --config ${CONFIG}`, "test:smoke must use the seeded Playwright config");
}

it("keeps Playwright smoke on the seeded suite", () => {
  const config = read(CONFIG);
  assertSmokeConfig(config);
  assertSeededSource(CONFIG, config);
  assertSmokeScript(packageJson.scripts["test:smoke"]);
  const files = gitVisibleFiles([SMOKE_DIR]);
  assert.ok(files.length > 0, "expected smoke and gallery sources");
  for (const path of files) assertSeededSource(path, read(path));
});

it("rejects temporary edits that send seeded smoke outside its suite", () => {
  const config = read(CONFIG);
  assert.throws(() => assertSmokeConfig(config.replace('name: "smoke"', 'name: "live"')), /only gallery and smoke/u);
  assert.throws(() => assertSmokeConfig(config.replace("projects: [", 'projects: [{ name: "live" },')), /only gallery and smoke/u);
  assert.throws(() => assertSmokeConfig(config.replace('testDir: "tests/smoke"', 'testDir: "tests/live"')), /testDir must point/u);
  assert.throws(() => assertSmokeConfig(config.replace('name: "smoke"', 'name: "smoke", testDir: "tests/live"')), /testDir must point/u);
  const path = "tests/smoke/dashboard-workflow-trace.smoke.ts";
  const source = read(path);
  for (const port of [3938, 3941]) {
    assert.throws(() => assertSeededSource(path, `${source}\nawait page.goto("http://127.0.0.1:${port}");`), /live dashboard port/u);
  }
  for (const start of [
    'await request.post("/api/v1/start-plans", { data: input });',
    'await request.post("/api/v1/commands", { data: { type: "start-run" } });',
    "const launch = createRunLaunchService(client, actorId);",
    "await client.submitStartPlan(input);",
    "await startWorkflow(input);",
    "const input = { dryRun: false };",
  ]) {
    assert.throws(() => assertSeededSource(path, `${source}\n${start}`), /direct workflow start/u);
  }
  assert.throws(() => assertSmokeScript("playwright test --config playwright.live.config.ts"), /seeded Playwright config/u);
});
