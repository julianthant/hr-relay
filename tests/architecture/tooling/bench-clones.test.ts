import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { runtimeProfiles } from "../../../src/models/config/define-runtime-isolation.js";
import { gitVisibleFiles } from "../support/helpers/guard-files.js";

const lifecycle = "scripts/bench/profile-clone.ts";
const launcher = "scripts/bench/profile-launch.ts";
const installedPorts = new Set<number>(Object.values(runtimeProfiles).flatMap(
  profile => [profile.backendPort, profile.frontendPort, profile.lockPort, profile.launcherLockPort],
));
const restricted = new Set([
  "listen", "createSocket", "startDashboardHttpServer", "composeDashboardApplication", "composeDashboardRuntime",
  "copyDisposableProfile", "rebindControlWorkspace", "rebaseCloneSettings", "mkdtemp", "mkdtempSync",
  "mkdtempDisposable", "mkdtempDisposableSync", "cpSync",
]);

const storeOperation = /^(?:acquireEntrypointAdmission|openReadOnlyDatabase|openLogDatabases|openReadLane|openPreviewReadLane|openObserved|openDatabase|openStore)$/u;

function storeAccess(node: ts.Node): boolean {
  if (!ts.isIdentifier(node) && !ts.isStringLiteralLike(node)) return false;
  if (storeOperation.test(node.text)) return true;
  if (node.text === "open") {
    const member = node.parent;
    return ((ts.isPropertyAccessExpression(member) && member.name === node) || (ts.isElementAccessExpression(member) && member.argumentExpression === node))
      && (ts.isCallExpression(member.parent) || ts.isVariableDeclaration(member.parent) || member.expression.getText() === "AuthorityDatabase");
  }
  if (node.text !== "DatabaseSync") return false;
  if (ts.isImportSpecifier(node.parent)) return node.parent.propertyName !== undefined;
  if (ts.isTypeReferenceNode(node.parent)) return false;
  return !(ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === "prototype");
}

const localAddress = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+/iu;

function fixedPort(node: ts.Node): boolean {
  if (ts.isTemplateExpression(node)) return localAddress.test(node.head.text);
  if (ts.isStringLiteralLike(node) && localAddress.test(node.text)) return true;
  if (!ts.isNumericLiteral(node) && !ts.isStringLiteralLike(node)) return false;
  if (!/^\d+$/u.test(node.text) || Number(node.text) === 0) return false;
  if (installedPorts.has(Number(node.text))) return true;
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isParameter(parent)) {
    return /port(?:override)?$/iu.test(parent.name.getText().replaceAll(/['"]/gu, ""));
  }
  return ts.isBinaryExpression(parent) && parent.right === node && /port$/iu.test(parent.left.getText());
}

function audit(path: string, source: string): string[] {
  const ownsStore = path === lifecycle || path === "scripts/bench/bench-store.ts" || path === "scripts/bench/bench-sqlite.ts";
  const failures = new Set<string>();
  const visit = (node: ts.Node) => {
    if (path !== launcher && ts.isStringLiteralLike(node) && /^(?:node:)?child_process$/u.test(node.text)) failures.add("child_process");
    if (!ownsStore && storeAccess(node)) failures.add("store open");
    if (path !== lifecycle && path !== launcher && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && restricted.has(node.text)) failures.add(node.text);
    if (fixedPort(node)) failures.add("fixed local port");
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true));
  return [...failures];
}

it("keeps clone preparation, isolated launches and fresh backends with their benchmark owners", () => {
  const files = gitVisibleFiles(["scripts/bench"]).filter(path => /\.[cm]?[jt]sx?$/u.test(path));
  expect(files).toContain(lifecycle);
  expect(files).toContain(launcher);
  expect(files.length).toBeGreaterThan(2);
  for (const path of files) expect(audit(path, readFileSync(path, "utf8")), path).toEqual([]);
});

it.each([
  'import { spawn } from "node:child_process"',
  'import { fork as run } from "child_process"',
  'import * as child from "node:child_process"',
  'import child from "node:child_process"',
  'import type { ChildProcess } from "node:child_process"',
  'import { execFile } from "node:child_process"; import { promisify } from "node:util"; const run = promisify(execFile)',
  'export { exec as run } from "node:child_process"',
  'export * from "child_process"',
  'const child = await import("node:child_process")',
  'const child = require("child_process")',
  'import child = require("node:child_process")',
])("rejects direct benchmark access through %s", source => {
  expect(audit("scripts/bench/nested/profile-launch.ts", source)).toEqual(["child_process"]);
});

it.each([
  ["probe", "withBenchClone(profile, read)", 'import { DatabaseSync as Store } from "node:sqlite"; new Store(path)'],
  ["probe", "withBenchClone(profile, read)", "new DatabaseSync(path)"],
  ["probe", "withBenchClone(profile, read)", "new sqlite.DatabaseSync(path)"],
  ["probe", "withBenchClone(profile, read)", 'db["open"](path)'],
  ["probe", "withBenchClone(profile, read)", "AuthorityDatabase.open(admission, options)"],
  ["probe", "withBenchClone(profile, read)", "openReadOnlyDatabase(path, 250)"],
  ["probe", "withBenchClone(profile, read)", 'import { openReadOnlyDatabase as open } from "./storage.js"'],
  ["probe", "withBenchClone(profile, read)", "acquireEntrypointAdmission(workspace, mode, lock)"],
  ["probe", "withBenchClone(profile, read)", "openLogDatabases(path, root)"],
  ["probe", "withBenchClone(profile, read)", "openReadLane(lane, 5000)"],
  ["probe", "document.querySelector(open.click)", "db.open(path)"],
  ["probe", "history.pushState(state, string, open.url)", "const read = db.open"],
])("enforces clone-scoped store access in %s for %s versus %s", (file, valid, invalid) => {
  const path = `scripts/bench/${file}.ts`;
  expect(audit(path, valid)).toEqual([]);
  expect(audit(path, invalid)).toEqual(["store open"]);
});

it.each([
  ["queue-day", "listenBench(server)", "server.listen(0)"],
  ["queue-day", "resolve(address.port)", "resolve(3940)"],
  ["clone-dashboard", "port = application.port", "port = 3940"],
  ["probe", "const port = server.port", "const port = 48123"],
  ["probe", "const origin = session.origin", 'const origin = "http://localhost:48123"'],
  ["probe", "const origin = session.origin", 'const url = `http://127.0.0.1:48123/${path}`'],
  ["probe", "benchDirectory(kind)", "const temp = mkdtempSync; temp(prefix)"],
  ["probe", "listenBench(server)", 'server["listen"](0)'],
  ["probe", "benchDirectory(kind)", 'import { mkdtempSync as temp } from "node:fs"'],
])("rejects a benchmark bypass in %s replacing %s with %s", (file, valid, invalid) => {
  const path = `scripts/bench/${file}.ts`;
  expect(audit(path, valid)).toEqual([]);
  expect(audit(path, invalid)).not.toEqual([]);
});

it("requires a private port even inside the dashboard owner", () => {
  expect(audit("scripts/bench/clone-dashboard.ts", "start({ backendPortOverride: 48123 })")).toEqual(["fixed local port"]);
});

it("requires settings preparation before opening the browser on a fresh clone", () => {
  const path = "scripts/bench/browser.ts";
  expect(audit(path, "withBenchProfileClone(profile, openBrowser)")).toEqual([]);
  expect(audit(path, "copyDisposableProfile(source, workspace); openBrowser(workspace)")).toEqual(["copyDisposableProfile"]);
});
