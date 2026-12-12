import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { gitVisibleFiles } from "../support/helpers/guard-files.js";

const owners = new Map<string, string[]>([
  ["profile-clone", ["mkdtempSync", "copyDisposableProfile", "rebindControlWorkspace", "prepareBenchProfile",
    "withBenchProfileClone", "spawn", "workerBootstrapEnvironment", "rebaseCloneSettings"]],
  ["clone-browser", ["mkdtempSync", "workerBootstrapEnvironment", "workerBootstrapEnvironment", "fork", "benchServeEnvironment"]],
  ["clone-dashboard", ["startRebuildRuntime", "composeDashboardApplication"]],
  ["dashboard-checkpoint", ["mkdtempSync"]],
  ["dashboard-checkpoint-launch", ["mkdtempSync", "withBenchBrowser", "createServer"]],
  ["dashboard-checkpoint-pairs", ["workerBootstrapEnvironment", "mkdtempSync", "workerBootstrapEnvironment"]],
  ["dashboard-checkpoint-serve", ["workerBootstrapEnvironment", "serveCloneDashboard"]],
  ["dashboard-checkpoint-store", ["readCheckpointTargets", "withBenchProfileClone", "prepareBenchProfile", "readCheckpointTargets"]],
  ["footprint-bench", ["rebaseCloneSettings", "fork", "workerBootstrapEnvironment", "withBenchProfileClone", "admitCopy", "trial", "serveCloneDashboard"]],
  ["footprint-serve", ["serveCloneDashboard"]],
  ["idle-three-tab", ["createServer", "mkdtempSync", "withBenchProfileClone", "prepareBenchProfile", "withBenchBrowser",
    "serveCloneDashboard", "serveCloneDashboard"]],
  ["logs-window", ["withBenchProfileClone", "prepareBenchProfile", "withBenchBrowser"]],
  ["notification-scan", ["runReadBench"]],
  ["queue-day", ["createServer", "runReadBenchOnClone"]],
  ["read-lanes", ["rebaseCloneSettings", "fork", "workerBootstrapEnvironment", "admitG4Copy", "measureG4",
    "withBenchProfileClone", "startG4AdmissionBackend", "runReadBench", "workerBootstrapEnvironment"]],
  ["read-lanes-g4-backend", ["serveCloneDashboard"]],
  ["read-lanes-queue-admission", ["withCopy", "admit", "startBackend", "withCopy"]],
  ["read-lanes-queue-backend", ["fork", "workerBootstrapEnvironment"]],
  ["run-detail-lane", ["composeDashboardRuntime", "runReadBench"]],
  ["search-lane", ["startDashboardHttpServer", "runReadBenchOnClone"]],
  ["seeded-store", ["workerBootstrapEnvironment", "spawn", "mkdtempSync", "runReadBenchOnClone"]],
  ["settings-editor", ["runReadBenchOnClone"]],
]);

const guarded = new Set([...Array.from(owners.values()).flat(), "mkdtemp", "mkdtempDisposable", "mkdtempDisposableSync",
  "cp", "cpSync", "spawnSync", "execSync", "execFile", "startBackend"]);

function member(node: ts.Node): string {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return node.getText();
}

const profileWriters = new Set(["profile-clone", "dashboard-checkpoint", "footprint-bench", "idle-three-tab",
  "logs-window", "notification-scan", "queue-day", "read-lanes", "run-detail-lane", "search-lane", "settings-editor"]);

function environmentWrite(node: ts.Node, file: string): boolean {
  const access = node.parent;
  if (!ts.isElementAccessExpression(access)) return false;
  const owner = access.parent;
  return (profileWriters.has(file) && access.argumentExpression.getText() === "RUNTIME_PROFILE_ENV" && ts.isBinaryExpression(owner)
    && owner.left === access && owner.operatorToken.kind === ts.SyntaxKind.EqualsToken)
    || (file === "dashboard-checkpoint" && access.argumentExpression.getText() === "DISPOSABLE_PROFILE_WORKSPACE_ENV" && ts.isDeleteExpression(owner));
}

function field(node: ts.Node | undefined, key: string) {
  if (!node || !ts.isObjectLiteralExpression(node)) return undefined;
  const property = node.properties.find(value => ts.isPropertyAssignment(value) && value.name.getText() === key);
  return property && ts.isPropertyAssignment(property) ? property.initializer : undefined;
}

function isolatedChild(call: ts.CallExpression, file: string): boolean {
  const env = field(call.arguments[2], "env");
  if (file === "clone-browser") return env?.getText() === "benchServeEnvironment(workspace, seeded !== undefined)";
  if (file === "seeded-store") return env?.getText() === "seededStoreBuilderEnvironment()";
  return env !== undefined && ts.isObjectLiteralExpression(env) && env.properties.length === 3
    && env.properties[0]?.getText() === "...workerBootstrapEnvironment()"
    && field(env, "[RUNTIME_PROFILE_ENV]")?.getText() === "profile"
    && field(env, "[DISPOSABLE_PROFILE_WORKSPACE_ENV]")?.getText() === "workspace";
}

function inheritedEnvironment(node: ts.Node, file: string): boolean {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    return member(node) === "env" && !environmentWrite(node, file);
  }
  return (ts.isBindingElement(node) || ts.isImportSpecifier(node)) && (node.propertyName ?? node.name).getText() === "env";
}

function auditCall(call: ts.CallExpression, name: string, file: string): string[] {
  if ((name === "fork" || name === "spawn") && !isolatedChild(call, file)) return ["child environment must bind the private workspace"];
  if (name === "prepareBenchProfile" && !ts.isAwaitExpression(call.parent)) return ["must await settings preparation"];
  if (name === "execFileSync" && call.arguments[0]?.getText() !== '"git"'
    && !["clone-browser", "dashboard-checkpoint-pairs", "read-lanes", "seeded-store"].includes(file)) return ["unowned child"];
  return auditPort(call, name, file);
}

function auditPort(call: ts.CallExpression, name: string, file: string): string[] {
  const port = name === "startDashboardHttpServer" ? "port" : "backendPortOverride";
  if (["startDashboardHttpServer", "composeDashboardApplication", "composeDashboardRuntime"].includes(name)
    && field(call.arguments[0], port)?.getText() !== "0") return ["backend must request a fresh port"];
  if (name === "listen" && file === "queue-day" && ts.isPropertyAccessExpression(call.expression)
    && call.arguments[0]?.getText() !== "0") return ["backend must request a fresh port"];
  return [];
}

function audit(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file + ".ts", source, ts.ScriptTarget.Latest, true);
  const aliases = new Map<string, string>();
  const calls: string[] = [];
  const failures: string[] = [];
  function visit(node: ts.Node) {
    if ((ts.isImportSpecifier(node) || ts.isBindingElement(node)) && node.propertyName) {
      aliases.set(node.name.getText(), node.propertyName.getText());
    }
    if (ts.isCallExpression(node)) {
      const raw = member(node.expression);
      const name = aliases.get(raw) ?? raw;
      if (guarded.has(name)) calls.push(name);
      failures.push(...auditCall(node, name, file));
    }
    if (inheritedEnvironment(node, file)) failures.push("inherited environment");
    if (ts.isStringLiteralLike(node) && /https?:\/\/(?:localhost|127\.0\.0\.1):\d/u.test(node.text)) failures.push("shared backend URL");
    ts.forEachChild(node, visit);
  }
  visit(tree);
  const expected = owners.get(file) ?? [];
  if (calls.join() !== expected.join()) failures.push(`expected [${expected.join()}], found [${calls.join()}]`);
  return failures;
}

it("keeps clone preparation, isolated launches and fresh backends with their benchmark owners", () => {
  const files = gitVisibleFiles(["scripts/bench"]).filter(path => /\.[cm]?[jt]sx?$/u.test(path));
  expect(files.length).toBeGreaterThan(0);
  for (const owner of owners.keys()) expect(files).toContain(`scripts/bench/${owner}.ts`);
  for (const path of files) {
    const file = path.slice("scripts/bench/".length).replace(/\.ts$/u, "");
    expect(audit(file, readFileSync(path, "utf8")), path).toEqual([]);
  }
});

it.each([
  ['import { mkdtempSync as temp } from "node:fs"; temp(root)', "mkdtempSync"],
  ["execFileSync(process.execPath, args)", "unowned child"],
  ["fs.promises.mkdtemp(root)", "mkdtemp"],
  ["copyDisposableProfile(source, temp)", "copyDisposableProfile"],
  ["process.env[RUNTIME_PROFILE_ENV] = profile", "inherited environment"],
  ["const { env } = process", "inherited environment"],
  ["fork(entry, [], { env: { ...process.env } })", "child environment"],
  ["startDashboardHttpServer({ port: 3940 })", "fresh port"],
  ['fetch("http://localhost:3940")', "shared backend URL"],
  ["serveCloneDashboard(workspace)", "serveCloneDashboard"],
])("rejects direct benchmark access through %s", (source, reason) => {
  expect(audit("new-bench", source).join(" ")).toContain(reason);
});

it("requires settings preparation before opening the browser on a fresh clone", () => {
  const control = "withBenchProfileClone(profile, async workspace => { await prepareBenchProfile(workspace); await withBenchBrowser({ workspace }, use); })";
  expect(audit("logs-window", control)).toEqual([]);
  expect(audit("logs-window", control.replace("await prepare", "prepare"))).toEqual(["must await settings preparation"]);
  expect(audit("logs-window", control.replace("await prepareBenchProfile(workspace);", ""))).toHaveLength(1);
  expect(audit("logs-window", control.replace("await prepareBenchProfile(workspace); await withBenchBrowser({ workspace }, use);",
    "await withBenchBrowser({ workspace }, use); await prepareBenchProfile(workspace);"))).toHaveLength(1);
});

it("requires a private port even inside the dashboard owner", () => {
  const source = "startRebuildRuntime({ dashboard: () => composeDashboardApplication({ backendPortOverride: 0 }) })";
  expect(audit("clone-dashboard", source)).toEqual([]);
  expect(audit("clone-dashboard", source.replace("0", "3940"))).toEqual(["backend must request a fresh port"]);
});

it.each([
  ["logs-window", "await prepareBenchProfile(workspace)", "await prepareBenchProfile(otherWorkspace)"],
  ["logs-window", "await prepareBenchProfile(workspace)", "async () => await prepareBenchProfile(workspace)"],
  ["logs-window", "withBenchBrowser({ workspace,", "withBenchBrowser({ workspace: otherWorkspace,"],
  ["idle-three-tab", "await prepareBenchProfile(workspace)", "ready && await prepareBenchProfile(workspace)"],
  ["dashboard-checkpoint-store", "await prepareBenchProfile(workspace)", "await prepareBenchProfile(otherWorkspace)"],
  ["profile-clone", "await prepareBenchProfile(disposableProfileWorkspace)", "await prepareBenchProfile(otherWorkspace)"],
  ["seeded-store", "cwd: build.checkout, env: seededStoreBuilderEnvironment(),", "cwd: build.checkout,"],
  ["clone-browser", "env: workerBootstrapEnvironment()", "env: other, unused: workerBootstrapEnvironment()"],
  ["read-lanes", 'encoding: "utf8", env', 'encoding: "utf8", env: other'],
  ["dashboard-checkpoint-pairs", "cwd: path, env:", "cwd: path, unused:"],
  ["dashboard-checkpoint-pairs", '["ci"], options', '["ci"], {}'],
  ["dashboard-checkpoint-pairs", 'execFileSync("npm", ["ci"], options);', 'execFileSync("npm", ["ci"], options); execFileSync("npm", ["ci"], options);'],
  ["queue-day", "${String(port)}/api", "3940/api"],
  ["queue-day", "${String(port)}/events", "${String(sharedPort)}/events"],
  ["queue-day", "await listen(server)", "3940"],
] as const)("rejects a benchmark bypass in %s replacing %s with %s", (file, before, after) => {
  const source = readFileSync(`scripts/bench/${file}.ts`, "utf8");
  const changed = source.replace(before, after);
  expect(changed).not.toBe(source);
  expect(audit(file, source)).toEqual([]);
  expect(audit(file, changed).length).toBeGreaterThan(0);
});
