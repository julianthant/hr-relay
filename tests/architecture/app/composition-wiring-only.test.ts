import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { auditCountAllowlist, gitVisibleFiles, REPO_ROOT, type CountAllowlist } from "../support/helpers/guard-files.js";

const COMPOSITION_ROOT = "src/backend/app/composition";
const SQL_TEXT = /\b(?:SELECT\b[\s\S]*\bFROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|CREATE\s+(?:TABLE|INDEX)|DROP\s+TABLE|ALTER\s+TABLE|PRAGMA)\b/u;
const STATEMENT_CALLS = new Set(["prepare", "exec"]);

const SQL_ALLOWLIST: CountAllowlist = {
  "src/backend/app/composition/profile-credential-inventory.ts": {
    count: 2,
    reason: "Credential inventory scans every migration table of a profile store; moves to a storage repository.",
  },
};

const TRANSACTION_ALLOWLIST: CountAllowlist = {
  "src/backend/app/composition/dashboard/dashboard-wiring.ts": {
    count: 3,
    reason: "Authority and bulk-command ports wrap the given work in the runtime-generation check before and after.",
  },
  "src/backend/app/composition/dashboard/notification-health.ts": {
    count: 1,
    reason: "Notification health writes every sampled concern record in one transaction.",
  },
  "src/backend/app/composition/dashboard/profile-settings-processes.ts": {
    count: 1,
    reason: "Profile settings port wraps the given work in the selected-profile currency check.",
  },
  "src/backend/app/composition/dashboard/runtime-resources.ts": {
    count: 1,
    reason: "Boot writes the first runtime config snapshot inside one transaction.",
  },
  "src/backend/app/composition/storage-compose.ts": {
    count: 4,
    reason: "Shutdown and logout hold admission, boot seeds the runtime config, and Duo re-enrol checks the switch is idle.",
  },
  "src/backend/app/composition/worker-compose.ts": {
    count: 2,
    reason: "Worker slot lookup and the claim port check runtime currency and stop state around repository reads.",
  },
};

export interface CompositionSites {
  readonly sql: number;
  readonly transactions: number;
}

const isStringLike = (node: ts.Node): node is ts.StringLiteralLike | ts.TemplateExpression =>
  ts.isStringLiteralLike(node) || ts.isTemplateExpression(node);

const stringText = (node: ts.StringLiteralLike | ts.TemplateExpression): string =>
  ts.isTemplateExpression(node)
    ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ")
    : node.text;

const calleeName = (call: ts.CallExpression): string | undefined =>
  ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text
    : ts.isIdentifier(call.expression) ? call.expression.text : undefined;

// A forwarding callback has exactly one statement: a call (returned or not).
function forwardsOnly(callback: ts.ArrowFunction | ts.FunctionExpression): boolean {
  const body = callback.body;
  if (!ts.isBlock(body)) return ts.isCallExpression(body);
  if (body.statements.length !== 1) return false;
  const only = body.statements[0]!;
  const expression = ts.isReturnStatement(only) ? only.expression : ts.isExpressionStatement(only) ? only.expression : undefined;
  return expression !== undefined && ts.isCallExpression(expression);
}

/** SQL strings, literal statement calls and non-forwarding authority transaction bodies in one composition file. */
export function compositionSites(fileName: string, text: string): CompositionSites {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let sql = 0;
  let transactions = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      const first = node.arguments[0];
      if (name !== undefined && STATEMENT_CALLS.has(name) && first !== undefined && isStringLike(first)) {
        sql += 1;
        node.arguments.slice(1).forEach(visit);
        visit(node.expression);
        return;
      }
      if (name === "withAuthorityTransaction" && first !== undefined
        && (ts.isArrowFunction(first) || ts.isFunctionExpression(first)) && !forwardsOnly(first)) {
        transactions += 1;
      }
    }
    if (isStringLike(node) && SQL_TEXT.test(stringText(node))) {
      sql += 1;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { sql, transactions };
}

function compositionFiles(): string[] {
  return gitVisibleFiles([COMPOSITION_ROOT]).filter((path) => path.endsWith(".ts"));
}

function auditComposition(files: readonly string[]): string[] {
  const sql = new Map<string, number>();
  const transactions = new Map<string, number>();
  for (const file of files) {
    const sites = compositionSites(file, readFileSync(join(REPO_ROOT, file), "utf8"));
    if (sites.sql > 0) sql.set(file, sites.sql);
    if (sites.transactions > 0) transactions.set(file, sites.transactions);
  }
  return [
    ...auditCountAllowlist(sql, SQL_ALLOWLIST, {
      unallowlisted: (file, count) => `${file}: ${String(count)} SQL site(s) in a composition file; move them into a repository.`,
      changed: (file, expected, actual) => `${file}: allowlisted ${String(expected)} SQL site(s) but found ${String(actual)}.`,
      stale: (file, expected) => `${file}: allowlist claims ${String(expected)} SQL site(s) but none remain; drop the entry.`,
    }),
    ...auditCountAllowlist(transactions, TRANSACTION_ALLOWLIST, {
      unallowlisted: (file, count) => `${file}: ${String(count)} transaction body(ies) in a composition file; forward the port and move the work into a service.`,
      changed: (file, expected, actual) => `${file}: allowlisted ${String(expected)} transaction body(ies) but found ${String(actual)}.`,
      stale: (file, expected) => `${file}: allowlist claims ${String(expected)} transaction body(ies) but none remain; drop the entry.`,
    }),
  ];
}

describe("composition-wiring-only", () => {
  it("scans a non-vacuous composition tree", () => {
    const files = compositionFiles();
    assert.ok(files.length > 20, "composition root resolved too few files");
    assert.ok(files.includes("src/backend/app/composition/dashboard/dashboard-wiring.ts"));
    assert.ok(compositionSites("probe.ts", readFileSync(join(REPO_ROOT, "src/backend/app/composition/profile-credential-inventory.ts"), "utf8")).sql > 0);
  });

  it("keeps composition SQL and transaction bodies to the frozen, non-stale sites", () => {
    assert.deepEqual(auditComposition(compositionFiles()), []);
  });

  it("rejects SQL strings, literal statement calls and branching transaction bodies", () => {
    const violation = [
      "const rows = db.prepare(`SELECT * FROM ${table}`).all();",
      "db.exec('VACUUM');",
      "const text = 'DELETE FROM runs WHERE id = ?';",
      "database.withAuthorityTransaction(repositories => { if (ready) return work(repositories); return undefined; });",
      "database.withAuthorityTransaction(function (repositories) { const a = 1; return work(repositories, a); });",
    ].join("\n");
    assert.deepEqual(compositionSites("violation.ts", violation), { sql: 3, transactions: 2 });
  });

  it("admits forwarding port binds, prose and non-literal prepare calls", () => {
    const control = [
      "const port = { withAuthorityTransaction: work => database.withAuthorityTransaction(work) };",
      "database.withAuthorityTransaction(repositories => readBootSettings(repositories));",
      "database.withAuthorityTransaction(() => { return work(); });",
      "await admission.prepare(scope, signal);",
      "const match = /x/u.exec(message);",
      "const note = 'Select a profile from the list';",
    ].join("\n");
    assert.deepEqual(compositionSites("control.ts", control), { sql: 0, transactions: 0 });
  });

  it("fails a new site and a stale entry", () => {
    const found = new Map([["src/backend/app/composition/new.ts", 1]]);
    const messages = { unallowlisted: () => "new", changed: () => "changed", stale: () => "stale" };
    assert.deepEqual(auditCountAllowlist(found, { "src/backend/app/composition/gone.ts": { count: 1, reason: "r" } }, messages), ["new", "stale"]);
  });
});
