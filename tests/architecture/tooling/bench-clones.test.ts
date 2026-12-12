import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { gitVisibleFiles } from "../support/helpers/guard-files.js";

const owners = new Map<string, string[]>([
  ["profile-clone", ["mkdtempSync", "copyDisposableProfile", "rebindControlWorkspace", "prepareBenchProfile",
    "withBenchProfileClone", "spawn", "workerBootstrapEnvironment", "rebaseCloneSettings"]],
  ["clone-browser", ["mkdtempSync", "execFileSync", "workerBootstrapEnvironment", "workerBootstrapEnvironment", "fork", "benchServeEnvironment"]],
  ["clone-dashboard", ["startRebuildRuntime", "composeDashboardApplication"]],
  ["dashboard-checkpoint", ["mkdtempSync"]],
  ["dashboard-checkpoint-launch", ["mkdtempSync", "withBenchBrowser", "createServer"]],
  ["dashboard-checkpoint-pairs", ["execFileSync", "workerBootstrapEnvironment", "mkdtempSync", "workerBootstrapEnvironment", "execFileSync", "execFileSync"]],
  ["dashboard-checkpoint-serve", ["workerBootstrapEnvironment", "serveCloneDashboard"]],
  ["dashboard-checkpoint-store", ["readCheckpointTargets", "withBenchProfileClone", "prepareBenchProfile", "readCheckpointTargets"]],
  ["footprint-bench", ["rebaseCloneSettings", "fork", "workerBootstrapEnvironment", "withBenchProfileClone", "admitCopy", "trial", "serveCloneDashboard"]],
  ["footprint-serve", ["serveCloneDashboard"]],
  ["idle-three-tab", ["createServer", "mkdtempSync", "withBenchProfileClone", "prepareBenchProfile", "withBenchBrowser",
    "serveCloneDashboard", "serveCloneDashboard"]],
  ["logs-window", ["withBenchProfileClone", "prepareBenchProfile", "withBenchBrowser"]],
  ["notification-scan", ["runReadBench"]],
  ["queue-day", ["createServer", "getDay", "streamSnapshot", "runReadBenchOnClone"]],
  ["read-lanes", ["rebaseCloneSettings", "fork", "workerBootstrapEnvironment", "admitG4Copy", "measureG4",
    "withBenchProfileClone", "startG4AdmissionBackend", "runReadBench", "workerBootstrapEnvironment", "execFileSync"]],
  ["read-lanes-g4-backend", ["serveCloneDashboard"]],
  ["read-lanes-queue-admission", ["withCopy", "admit", "startBackend", "withCopy"]],
  ["read-lanes-queue-backend", ["fork", "workerBootstrapEnvironment"]],
  ["run-detail-lane", ["composeDashboardRuntime", "runReadBench"]],
  ["search-lane", ["startDashboardHttpServer", "runReadBenchOnClone"]],
  ["seeded-store", ["workerBootstrapEnvironment", "spawn", "mkdtempSync", "execFileSync", "runReadBenchOnClone"]],
  ["settings-editor", ["runReadBenchOnClone"]],
]);

const guarded = new Set([...Array.from(owners.values()).flat(), "mkdtemp", "mkdtempDisposable", "mkdtempDisposableSync",
  "cp", "cpSync", "spawnSync", "execSync", "execFile", "startBackend"]);

function member(node: ts.Node): string {
  if (ts.isStringLiteral(node)) return node.text;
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
  return node.properties.find((value): value is ts.PropertyAssignment => ts.isPropertyAssignment(value) && value.name.getText() === key)?.initializer;
}

const backendArgs = new Map([
  ["footprint-bench", 'built ? [workspace] : ["--serve", workspace]'],
  ["read-lanes", '[profile, "--g4-backend", shape, "--cloned-workspace", workspace, ...input.workerArgs]'],
  ["read-lanes-queue-backend", '[profile, "--g4-backend", "A", "--cloned-workspace", workspace]'],
  ["clone-browser", '["--serve-clone", workspace, ...(probeSocket === undefined ? [] : [probeSocket])]'],
]);

function isolatedChild(call: ts.CallExpression, file: string): boolean {
  const env = objectValue(call.arguments[2], "env");
  const expected = backendArgs.get(file);
  if (expected && call.arguments[1]?.getText() !== expected) return false;
  if (file === "clone-browser") return env?.getText() === "benchServeEnvironment(workspace, seeded !== undefined)";
  if (file === "seeded-store") return env?.getText() === "seededStoreBuilderEnvironment()";
  return env?.getText() === "{ ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: profile, [DISPOSABLE_PROFILE_WORKSPACE_ENV]: workspace }";
}

function unguardedChildImport(node: ts.Node): boolean {
  if (!ts.isStringLiteral(node) || !["child_process", "node:child_process"].includes(node.text)) return false;
  const parent = node.parent;
  if (ts.isImportDeclaration(parent)) {
    const bindings = parent.importClause?.namedBindings;
    return !!parent.importClause?.name || !bindings || !ts.isNamedImports(bindings)
      || bindings.elements.some(item => (item.propertyName ?? item.name).text === "exec");
  }
  if (!ts.isCallExpression(parent) || !["import", "require"].includes(parent.expression.getText())) return false;
  const declaration = ts.isAwaitExpression(parent.parent) ? parent.parent.parent : parent.parent;
  return !ts.isVariableDeclaration(declaration) || declaration.name.getText() !== "{ spawn }";
}

function inheritedEnvironment(node: ts.Node, file: string): boolean {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    return member(node) === "env" && !environmentWrite(node, file);
  }
  return (ts.isBindingElement(node) || ts.isImportSpecifier(node)) && (node.propertyName ?? node.name).getText() === "env";
}

function directAwait(statement: ts.Statement | undefined) {
  if (!statement) return undefined;
  const expression = ts.isVariableStatement(statement) ? statement.declarationList.declarations[0]?.initializer
    : ts.isExpressionStatement(statement) || ts.isReturnStatement(statement) ? statement.expression : undefined;
  return expression && ts.isAwaitExpression(expression) && ts.isCallExpression(expression.expression) ? expression.expression : undefined;
}

function objectValue(object: ts.Node | undefined, key: string) {
  if (!object || !ts.isObjectLiteralExpression(object)) return undefined;
  if (object.properties.some(p => ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name)))) return undefined;
  const matches = object.properties.filter(p => p.name && member(p.name) === key);
  const value = matches[0];
  if (matches.length !== 1 || !value) return undefined;
  if (ts.isShorthandPropertyAssignment(value)) return value.name;
  return ts.isPropertyAssignment(value) ? value.initializer : undefined;
}

function preparedCallback(call: ts.CallExpression, file: string): boolean {
  const callback = call.arguments[1];
  if (!callback || !ts.isArrowFunction(callback) || !ts.isBlock(callback.body)) return false;
  const workspace = callback.parameters[0]?.name;
  if (!workspace || !ts.isIdentifier(workspace)) return false;
  const statements = callback.body.statements;
  const prepare = directAwait(statements[0]);
  if (prepare?.expression.getText() !== "prepareBenchProfile" || prepare.arguments[0]?.getText() !== workspace.text) return false;
  const target = file === "dashboard-checkpoint-store" ? "use" : "withBenchBrowser";
  const open = directAwait(statements.at(-1));
  return open?.expression.getText() === target && objectValue(open.arguments[0], "workspace")?.getText() === workspace.text;
}

function preparedRead(call: ts.CallExpression): boolean {
  const block = ts.findAncestor(call, ts.isBlock);
  if (!block || call.arguments[0]?.getText() !== "disposableProfileWorkspace") return false;
  const index = block.statements.findIndex(statement => directAwait(statement) === call);
  const run = directAwait(block.statements[index + 1]);
  return index >= 0 && run?.expression.getText() === "run" && run.arguments[0]?.getText() === "disposableProfileWorkspace";
}

function localConstant(node: ts.Node, name: string) {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope)) continue;
    for (const statement of scope.statements) {
      if (statement.pos >= node.pos || !ts.isVariableStatement(statement)) continue;
      const list = statement.declarationList;
      const declaration = list.declarations.find(item => item.name.getText() === name);
      if (declaration) return list.flags & ts.NodeFlags.Const ? declaration.initializer : undefined;
    }
  }
}

function checkpointOptions(call: ts.CallExpression, options: ts.Expression): boolean {
  const value = localConstant(call, "options");
  return options.getText() === "options" && value !== undefined && ts.isAsExpression(value)
    && objectValue(value.expression, "env")?.getText() === "workerBootstrapEnvironment()";
}

function syncEnvironment(call: ts.CallExpression, file: string): boolean {
  const command = call.arguments[0]?.getText();
  const options = call.arguments[2];
  if (!options) return false;
  if (file === "dashboard-checkpoint-pairs" && command === '"npm"') return checkpointOptions(call, options);
  const env = objectValue(options, "env")?.getText();
  if (file === "clone-browser") return command === '"npm"' && env === "workerBootstrapEnvironment()";
  if (command !== "process.execPath") return false;
  if (file === "dashboard-checkpoint-pairs") return env === "workerBootstrapEnvironment()";
  if (file === "seeded-store") return env === "seededStoreBuilderEnvironment()";
  return file === "read-lanes" && env === "env"
    && localConstant(call, "env")?.getText() === "{ ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: profile }";
}

function ownedUrl(node: ts.TemplateExpression, file: string): boolean {
  const port = node.templateSpans[0]?.expression.getText();
  if (node.head.text !== "http://127.0.0.1:") return false;
  if (file === "run-detail-lane") return port === "runtime.port";
  if (file === "search-lane") return port === "String(server.port)";
  if (port !== "String(port)") return false;
  if (file === "queue-day") {
    const server = localConstant(node, "server");
    return server !== undefined && ts.isCallExpression(server) && server.expression.getText() === "createServer"
      && localConstant(node, "port")?.getText() === "await listen(server)";
  }
  return readyPort(node, file);
}

function childReady(node: ts.Node): boolean {
  const child = localConstant(node, "child");
  if (!child || !ts.isCallExpression(child) || child.expression.getText() !== "fork") return false;
  if (localConstant(node, "ready")?.getText() !== "Promise.withResolvers<number>()") return false;
  return ts.findAncestor(child, ts.isBlock)?.statements.some(statement => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
    const call = statement.expression, listener = call.arguments[1];
    if (call.expression.getText() !== "child.on" || call.arguments[0]?.getText() !== '"message"') return false;
    return listener && ts.isArrowFunction(listener) && ts.isBlock(listener.body)
      && listener.body.statements[0]?.getText() === "const parsed = CloneDashboardReadySchema.safeParse(message);"
      && listener.body.statements[1]?.getText() === "if (parsed.success) ready.resolve(parsed.data.port);";
  }) === true;
}
function readyPort(node: ts.TemplateExpression, file: string): boolean {
  const block = ts.findAncestor(node, ts.isBlock);
  if (!block) return false;
  if (file === "read-lanes") return block.statements[0]?.getText() === 'const { port } = CloneDashboardReadySchema.parse(await receive("hrauto-dashboard-ready", undefined, SHUTDOWN_BACKUP_WAIT_MS + G4_TIMEOUT_MS));';
  if (!childReady(node)) return false;
  if (file === "read-lanes-queue-backend") {
    const callback = block.parent;
    return ts.isArrowFunction(callback) && callback.parameters[0]?.name.getText() === "port"
      && ts.isCallExpression(callback.parent) && callback.parent.expression.getText() === "ready.promise.then"
      && !localConstant(node, "port");
  }
  const value = localConstant(node, "port")?.getText();
  if (file === "clone-browser") return value === "await ready.promise";
  return file === "footprint-bench" && value === 'await Promise.race([ready.promise, closed.then(() => { throw new Error("footprint-backend-closed-before-ready"); })])';
}

function sharedUrl(node: ts.Node, file: string): boolean {
  const loopback = /https?:\/\/(?:localhost|127\.0\.0\.1):/u;
  if (ts.isTemplateExpression(node)) return loopback.test(node.head.text) && !ownedUrl(node, file);
  return ts.isStringLiteralLike(node) && loopback.test(node.text);
}

function directRebase(call: ts.CallExpression, file: string): boolean {
  const footprint = file === "footprint-bench";
  const owner = ts.findAncestor(call, ts.isFunctionDeclaration), block = ts.findAncestor(call, ts.isBlock);
  if (!block || !owner || owner.name?.text !== (footprint ? "admitCopy" : "admitG4Copy")) return false;
  if (objectValue(call.arguments[0], "workspace")?.getText() !== "workspace") return false;
  const statement = block.statements.at(footprint ? -3 : -2);
  if (!statement || !unconditionalReturn(block, owner)) return false;
  return footprint ? ts.isVariableStatement(statement) && statement.declarationList.declarations[0]?.initializer === call
    : ts.isExpressionStatement(statement) && statement.expression === call;
}
function unconditionalReturn(block: ts.Block, owner: ts.FunctionDeclaration): boolean {
  const last = block.statements.at(-1);
  if (!last || !ts.isReturnStatement(last) || owner.parameters[0]?.name.getText() !== "workspace") return false;
  for (let scope = block; scope !== owner.body;) {
    const parent = scope.parent;
    if (!ts.isTryStatement(parent) || parent.tryBlock !== scope || !ts.isBlock(parent.parent)) return false;
    scope = parent.parent;
  }
  return true;
}

function admittedWorkspace(call: ts.CallExpression, file: string, name: string): boolean {
  if (name === "rebaseCloneSettings" && ["read-lanes", "footprint-bench"].includes(file)) return directRebase(call, file);
  if (name === "withBenchProfileClone" && file === "footprint-bench") {
    const callback = call.arguments[1];
    if (!callback || !ts.isArrowFunction(callback) || !ts.isBlock(callback.body)) return false;
    return callback.parameters[0]?.name.getText() === "workspace"
      && callback.body.statements[0]?.getText() === "const admitted = await admitCopy(workspace, retainClone);"
      && directAwait(callback.body.statements[1])?.getText() === "trial(workspace, admitted, built, stop.signal, retainClone)";
  }
  return admittedBackend(call, file, name);
}

function admittedMeasurement(call: ts.CallExpression): boolean {
  const method = ts.findAncestor(call, ts.isMethodDeclaration);
  return method?.name.getText() === "measure" && method.parameters[1]?.name.getText() === "clone"
    && method.body?.statements[1]?.getText() === "const profileId = await admitG4Copy(clone);"
    && method.body.statements[2]?.getText() === `results[shape].push(await ${call.getText()});`
    && call.getText().startsWith("measureG4(shape, profile, clone, { days, workflow, query, profileId, workerArgs, retainClone,");
}

function admittedBackend(call: ts.CallExpression, file: string, name: string): boolean {
  if (name === "measureG4") return admittedMeasurement(call);
  if (file === "read-lanes" && name === "withBenchProfileClone") return call.parent.getText() === "use => withBenchProfileClone(profile, use)"
    && objectValue(call.parent.parent.parent, "admit")?.getText() === "admitG4Copy";
  if (name === "startG4AdmissionBackend") return call.parent.getText() === "(workspace, profileId) => startG4AdmissionBackend({ profile, workspace, profileId, entry: fileURLToPath(import.meta.url) })";
  return file !== "read-lanes-queue-admission" || name !== "withCopy" || admittedQueueCopy(call.arguments[0]);
}

function admittedQueueCopy(callback: ts.Expression | undefined): boolean {
  if (!callback || !ts.isArrowFunction(callback) || callback.parameters[0]?.name.getText() !== "workspace") return false;
  if (!ts.isBlock(callback.body)) return callback.body.getText() === "measure(run, workspace, retainClone)";
  return callback.body.statements[0]?.getText() === "const profileId = await deps.admit(workspace);"
    && directAwait(callback.body.statements[1])?.getText().startsWith("deps.startBackend(workspace, profileId).catch(") === true;
}

function auditCall(call: ts.CallExpression, name: string, file: string): string[] {
  if ((name === "fork" || name === "spawn") && !isolatedChild(call, file)) return ["child environment must bind the private workspace"];
  if (name === "execFileSync" && !syncEnvironment(call, file)) return ["unowned child or missing isolated environment"];
  if (name === "prepareBenchProfile" && file === "profile-clone" && !preparedRead(call)) return ["prepare the read clone before use"];
  if (name === "withBenchProfileClone" && ["logs-window", "idle-three-tab", "dashboard-checkpoint-store"].includes(file)
    && !preparedCallback(call, file)) return ["must await settings preparation"];
  return auditPort(call, name, file);
}

function auditPort(call: ts.CallExpression, name: string, file: string): string[] {
  if (file === "queue-day" && ["getDay", "streamSnapshot"].includes(name)) {
    const url = call.arguments[0];
    if (!url || !ts.isTemplateExpression(url) || !ownedUrl(url, file)) return ["request must use the queue server port"];
  }
  const port = name === "startDashboardHttpServer" ? "port" : "backendPortOverride";
  if (["startDashboardHttpServer", "composeDashboardApplication", "composeDashboardRuntime"].includes(name)
    && field(call.arguments[0], port)?.getText() !== "0") return ["backend must request a fresh port"];
  if (name === "listen" && file === "queue-day" && ts.isPropertyAccessExpression(call.expression)
    && call.arguments[0]?.getText() !== "0") return ["backend must request a fresh port"];
  return [];
}

function audit(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file + ".ts", source, ts.ScriptTarget.Latest, true);
  const aliases = new Map<string, string>(), calls: string[] = [], failures: string[] = [];
  function visit(node: ts.Node): void {
    if ((ts.isImportSpecifier(node) || ts.isBindingElement(node)) && node.propertyName) aliases.set(node.name.getText(), node.propertyName.getText());
    if (ts.isCallExpression(node)) {
      const raw = member(node.expression), name = aliases.get(raw) ?? raw;
      if (name === "execFileSync" && node.arguments[0]?.getText() === '"git"') return ts.forEachChild(node, visit);
      if (guarded.has(name)) calls.push(name);
      if (!admittedWorkspace(node, file, name)) failures.push("workspace must be admitted before use");
      failures.push(...auditCall(node, name, file));
    }
    if (unguardedChildImport(node)) failures.push("unapproved child_process import");
    if (inheritedEnvironment(node, file)) failures.push("inherited environment");
    if (sharedUrl(node, file)) failures.push("shared backend URL");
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
  ['import { exec } from "node:child_process"; exec("node bench.js")', "child_process"],
  ['import { exec as run } from "child_process"; run("node bench.js")', "child_process"],
  ['import * as child from "node:child_process"; child.exec("node bench.js")', "child_process"],
  ['const { exec } = await import("node:child_process"); exec("node bench.js")', "child_process"],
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
  expect(audit("logs-window", control.replace("await prepareBenchProfile(workspace);", ""))).toHaveLength(2);
  expect(audit("logs-window", control.replace("await prepareBenchProfile(workspace); await withBenchBrowser({ workspace }, use);",
    "await withBenchBrowser({ workspace }, use); await prepareBenchProfile(workspace);"))).toHaveLength(2);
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
  ["clone-browser", "const port = await ready.promise", "const port = 3940"],
  ["footprint-bench", "const port = await Promise.race", "const port = 3940; await Promise.race"],
  ["read-lanes", "const { port } = CloneDashboardReadySchema", "const port = 3940; CloneDashboardReadySchema"],
  ["read-lanes-queue-backend", "async port => {", "async () => { const port = 3940;"],
  ["clone-browser", "ready.resolve(parsed.data.port)", "ready.resolve(3940)"],
  ["read-lanes", "rebaseCloneSettings({ person", "if (false) rebaseCloneSettings({ person"],
  ["footprint-bench", "const outside = rebaseCloneSettings", "const outside = false && rebaseCloneSettings"],
  ["footprint-bench", "await trial(workspace,", "await trial(otherWorkspace,"],
  ["read-lanes", "admit: admitG4Copy", "admit: other"],
  ["read-lanes", "measureG4(shape, profile, clone,", "measureG4(shape, profile, other,"],
  ["read-lanes", "startG4AdmissionBackend({ profile, workspace,", "startG4AdmissionBackend({ profile, workspace: other,"],
  ["read-lanes-queue-admission", "deps.startBackend(workspace,", "deps.startBackend(other,"],
  ["read-lanes-queue-admission", "measure(run, workspace,", "measure(run, other,"],
  ["read-lanes-queue-backend", '"--cloned-workspace", workspace', '"--cloned-workspace", other'],
  ["footprint-bench", 'built ? [workspace]', 'built ? [other]'],
  ["clone-browser", "env: benchServeEnvironment(workspace, seeded !== undefined),", "env: benchServeEnvironment(workspace, seeded !== undefined), ...options,"],
  ["seeded-store", 'env: seededStoreBuilderEnvironment(), stdio: "inherit"', 'env: seededStoreBuilderEnvironment(), ...options, stdio: "inherit"'],
] as const)("rejects a benchmark bypass in %s replacing %s with %s", (file, before, after) => {
  const source = readFileSync(`scripts/bench/${file}.ts`, "utf8");
  const changed = source.replace(before, after);
  expect(changed).not.toBe(source);
  expect(audit(file, source)).toEqual([]);
  expect(audit(file, changed).length).toBeGreaterThan(0);
});
