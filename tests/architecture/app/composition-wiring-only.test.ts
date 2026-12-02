import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

const COMPOSITION_ROOT = "src/backend/app/composition";
const SQL_TEXT = /\b(?:select\s+(?:\*|\d|distinct\b|count\s*\()|select\b[\s\S]*?\bfrom\s+[\w"`[$]|insert\s+(?:or\s+\w+\s+)?into\b|update\s+[\w"`[]+\s+set\b|delete\s+from\b|create\s+(?:temp\s+|unique\s+)?(?:table|index|view|trigger)\b|drop\s+(?:table|index|view|trigger)\b|alter\s+table\b|pragma\s+\w|vacuum\b)/iu;
const STATEMENT_CALLS = new Set(["prepare", "exec"]);

type SiteKind = "sql" | "transaction";

// Each frozen site is `<file>#<enclosing declarations> <kind>`, with ` #<n>` from the second site in the same scope.
const ALLOWLIST: Readonly<Record<string, string>> = {
  "src/backend/app/composition/dashboard/dashboard-wiring.ts#composeDashboardRuntimeStartup.nativeKernel.authority.withAuthorityTransaction transaction":
    "Kernel authority port checks the runtime generation before and after the given work.",
  "src/backend/app/composition/dashboard/dashboard-wiring.ts#composeDashboardRuntimeStartup.nativeStartPlans.authority.withAuthorityTransaction transaction":
    "Start-plan authority port checks the runtime generation before and after the given work.",
  "src/backend/app/composition/dashboard/dashboard-wiring.ts#composeDashboardRuntimeStartup.app.bulkCommandAcceptances.withTransaction transaction":
    "Bulk-command port adapts the command repository and checks the runtime generation around the given work.",
  "src/backend/app/composition/dashboard/notification-health.ts#createNotificationHealthObserver.advanced transaction":
    "Notification health writes every sampled concern record in one transaction.",
  "src/backend/app/composition/dashboard/profile-settings-processes.ts#serve.result.authority.withAuthorityTransaction transaction":
    "Profile settings port checks the selected profile is current around the given work.",
  "src/backend/app/composition/dashboard/runtime-resources.ts#prepareDashboardRuntime transaction":
    "Boot writes the first runtime config snapshot inside one transaction.",
  "src/backend/app/composition/profile-credential-inventory.ts#scanRows sql":
    "Credential inventory scans every migration table of a profile store; moves to a storage repository.",
  "src/backend/app/composition/profile-credential-inventory.ts#composeStoppedControlCredentialInventory.assess.observe sql":
    "Stopped-control inventory scans every migration table of a source store; moves to a storage repository.",
  "src/backend/app/composition/storage-compose.ts#composeProfileActivity.requestShutdown transaction":
    "Shutdown holds run admission and settles active runs in one transaction.",
  "src/backend/app/composition/storage-compose.ts#composeSelectedProfileStorage transaction":
    "Selected-profile boot seeds the runtime config snapshot when none exists.",
  "src/backend/app/composition/storage-compose.ts#composeProfileRuntime.session.idleFence.withIdleProfile transaction":
    "Duo re-enrolment checks the profile switch is idle inside the same transaction.",
  "src/backend/app/composition/storage-compose.ts#composeProfileRuntime.drainForLogout.completion transaction":
    "Logout holds run admission against the current runtime generation.",
  "src/backend/app/composition/worker-compose.ts#composeOwnedWorkerRuntime.bound.workerId transaction":
    "Worker slot lookup checks runtime currency and the slot's pool before binding.",
  "src/backend/app/composition/worker-compose.ts#composeOwnedWorkerRuntime transaction":
    "Worker boot requires the active runtime config under the current settings revision.",
  "src/backend/app/composition/worker-compose.ts#composeOwnedWorkerRuntime.claimNext.claim transaction":
    "Claim port checks runtime currency and stop state before claiming the next item.",
};

export interface CompositionSite {
  readonly kind: SiteKind;
  readonly scope: string;
}

const isStringLike = (node: ts.Node): node is ts.StringLiteralLike | ts.TemplateExpression =>
  ts.isStringLiteralLike(node) || ts.isTemplateExpression(node);

const stringText = (node: ts.StringLiteralLike | ts.TemplateExpression): string =>
  ts.isTemplateExpression(node)
    ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ")
    : node.text;

const unwrap = (node: ts.Expression): ts.Expression => {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)
    || ts.isSatisfiesExpression(current)) current = current.expression;
  return current;
};

const calleeName = (call: ts.CallExpression): string | undefined =>
  ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text
    : ts.isIdentifier(call.expression) ? call.expression.text : undefined;

// A plain reference: `work`, `this.work`, `repositories.runs.get`.
function isPlainReference(node: ts.Expression): boolean {
  const target = unwrap(node);
  if (ts.isIdentifier(target) || target.kind === ts.SyntaxKind.ThisKeyword) return true;
  return ts.isPropertyAccessExpression(target) && isPlainReference(target.expression);
}

// SQLite statement calls take one statement argument; a regex `exec` or a multi-argument `prepare` is not one.
function isStatementCall(call: ts.CallExpression): boolean {
  const name = calleeName(call);
  if (name === undefined || !STATEMENT_CALLS.has(name) || call.arguments.length !== 1) return false;
  return !ts.isPropertyAccessExpression(call.expression) || !ts.isRegularExpressionLiteral(unwrap(call.expression.expression));
}

// Forwarding means one call to a plain reference with plain references as arguments, returned or not.
function forwardsOnly(callback: ts.ArrowFunction | ts.FunctionExpression): boolean {
  let expression: ts.Expression | undefined;
  if (ts.isBlock(callback.body)) {
    if (callback.body.statements.length !== 1) return false;
    const only = callback.body.statements[0];
    expression = (ts.isReturnStatement(only) || ts.isExpressionStatement(only)) ? only.expression : undefined;
  } else {
    expression = callback.body;
  }
  if (expression === undefined) return false;
  const call = unwrap(expression);
  return ts.isCallExpression(call) && isPlainReference(call.expression) && call.arguments.every(isPlainReference);
}

function declarationName(node: ts.Node): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isFunctionExpression(node)) && node.name) return node.name.text;
  if ((ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)
    || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node))
    && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) return node.name.text;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) return node.name.text;
  return undefined;
}

function scopeOf(node: ts.Node): string {
  const names: string[] = [];
  for (let current = node.parent; !ts.isSourceFile(current); current = current.parent) {
    const name = declarationName(current);
    if (name !== undefined) names.unshift(name);
  }
  return names.length === 0 ? "<module>" : names.join(".");
}

/** SQL strings, SQLite statement calls and non-forwarding authority transaction bodies in one composition file, in source order. */
export function compositionSites(fileName: string, text: string): CompositionSite[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const sites: CompositionSite[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      if (isStatementCall(node)) {
        sites.push({ kind: "sql", scope: scopeOf(node) });
        visit(node.expression);
        return;
      }
      const first = node.arguments[0];
      const callback = first === undefined ? undefined : unwrap(first);
      if (calleeName(node) === "withAuthorityTransaction" && callback !== undefined
        && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && !forwardsOnly(callback)) {
        sites.push({ kind: "transaction", scope: scopeOf(node) });
      }
    }
    if (isStringLike(node) && SQL_TEXT.test(stringText(node))) {
      sites.push({ kind: "sql", scope: scopeOf(node) });
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return sites;
}

/** Stable identities for a file's sites: a new site in another scope never takes an old site's place. */
export function siteIds(file: string, sites: readonly CompositionSite[]): string[] {
  const seen = new Map<string, number>();
  return sites.map(({ kind, scope }) => {
    const base = `${file}#${scope} ${kind}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} #${String(n)}`;
  });
}

/** Fail-both-ways audit: an unlisted site, a stale entry or an empty reason fails. */
export function auditSiteAllowlist(found: readonly string[], allowlist: Readonly<Record<string, string>>): string[] {
  const present = new Set(found);
  return [
    ...found.filter((id) => !(id in allowlist)).map((id) => `${id}: not allowed in a composition file; move SQL into a repository and transaction work into a service.`),
    ...Object.keys(allowlist).filter((id) => !present.has(id)).map((id) => `${id}: allowlisted but no longer present; drop the entry.`),
    ...Object.entries(allowlist).filter(([, reason]) => !reason.trim()).map(([id]) => `${id}: allowlist reason must be non-empty.`),
  ];
}

function compositionFiles(): string[] {
  return gitVisibleFiles([COMPOSITION_ROOT]).filter((path) => path.endsWith(".ts"));
}

const VIOLATION = [
  'import { statement } from "./statements.js";',
  "export function wire(db, database, work, ready, fallback) {",
  "  const rows = db.prepare(`SELECT * FROM ${table}`).all();",
  "  db.exec(statement);",
  "  const sql = \"select 1\";",
  "  const text = 'delete from runs where id = ?';",
  "  database.withAuthorityTransaction(repositories => { if (ready) return work(repositories); return undefined; });",
  "  database.withAuthorityTransaction(function (repositories) { const a = 1; return work(repositories, a); });",
  "  database.withAuthorityTransaction(repos => work(ready ? repos : fallback));",
  "  database.withAuthorityTransaction(() => work().then(fallback));",
  "}",
].join("\n");

const CONTROL = [
  "export function wire(database, admission, scope, signal, inventory, message, work) {",
  "  const port = { withAuthorityTransaction: work => database.withAuthorityTransaction(work) };",
  "  database.withAuthorityTransaction(repositories => readBootSettings(repositories));",
  "  database.withAuthorityTransaction(() => { return work(); });",
  "  database.withAuthorityTransaction(repositories => this.store.save(repositories));",
  "  admission.prepare(scope, signal);",
  "  inventory.prepare();",
  "  const match = /x/u.exec(message);",
  "  const note = 'Selected profile is updated; deleted rows stay in history.';",
  "}",
].join("\n");

describe("composition-wiring-only", () => {
  it("scans a non-vacuous composition tree", () => {
    const files = compositionFiles();
    assert.ok(files.length > 20, "composition root resolved too few files");
    assert.ok(files.includes("src/backend/app/composition/dashboard/dashboard-wiring.ts"));
  });

  it("keeps composition SQL and transaction bodies to the frozen, non-stale sites", () => {
    const found = compositionFiles().flatMap((file) => siteIds(file, compositionSites(file, readFileSync(join(REPO_ROOT, file), "utf8"))));
    assert.deepEqual(auditSiteAllowlist(found, ALLOWLIST), []);
  });

  it("rejects SQL strings, statement calls with any argument and non-forwarding transaction bodies", () => {
    assert.deepEqual(siteIds("violation.ts", compositionSites("violation.ts", VIOLATION)), [
      "violation.ts#wire.rows sql",
      "violation.ts#wire sql",
      "violation.ts#wire.sql sql",
      "violation.ts#wire.text sql",
      "violation.ts#wire transaction",
      "violation.ts#wire transaction #2",
      "violation.ts#wire transaction #3",
      "violation.ts#wire transaction #4",
    ]);
  });

  it("admits forwarding port binds, prose and non-statement prepare and exec calls", () => {
    assert.deepEqual(compositionSites("control.ts", CONTROL), []);
  });

  it("fails a new site in place of a frozen one, a stale entry and an empty reason", () => {
    const frozen = { "a.ts#wire transaction": "reason", "a.ts#gone sql": "reason", "a.ts#blank sql": " " };
    assert.deepEqual(auditSiteAllowlist(["a.ts#wire transaction", "a.ts#other transaction", "a.ts#blank sql"], frozen), [
      "a.ts#other transaction: not allowed in a composition file; move SQL into a repository and transaction work into a service.",
      "a.ts#gone sql: allowlisted but no longer present; drop the entry.",
      "a.ts#blank sql: allowlist reason must be non-empty.",
    ]);
  });
});
