import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { scanSql, type Use } from "./table-sql-scan.js";
import { EXTRA_SQL } from "./fixtures/table-sql-owner/exceptions.js";
import { TRANSACTION_EXCEPTIONS, type TransactionExceptions } from "./table-sql-owner-transactions.js";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

const SQLITE = "src/backend/storage/sqlite/";
const TRANSACTION_OWNER = `${SQLITE}authority-database.ts`;
const MIGRATIONS = `${SQLITE}migrations.ts`;
const CHANGE_LOG = `${SQLITE}authority-change-log.ts`;
const SCHEMA_FAMILY = new Set([MIGRATIONS, CHANGE_LOG]);
const SHADOW_TABLES = new Map([["run_search_fts_config", "run_search_fts"]]);

type Source = Readonly<{ path: string; text: string }>;
type Owners = Readonly<Record<string, readonly string[]>>;
type ExtraSql = Readonly<Record<string, {
  reason: string;
  tables?: Readonly<Record<string, number>>;
  dynamic?: string;
}>>;

const TABLE_OWNERS: Owners = {
  activity_timing_revision: [`${SQLITE}profile-local-databases.ts`],
  artifacts: [MIGRATIONS],
  assistant_actions: [MIGRATIONS],
  assistant_applied_edits: [`${SQLITE}assistant-applied-edits.ts`],
  assistant_attachments: [`${SQLITE}assistant-attachments.ts`],
  assistant_attachments_previous: [`${SQLITE}assistant-attachments.ts`],
  assistant_chain_steps: [`${SQLITE}assistant-chains.ts`],
  assistant_chains: [`${SQLITE}assistant-chains.ts`],
  assistant_chats: [MIGRATIONS],
  assistant_conversations: [`${SQLITE}assistant-history.ts`],
  assistant_grants: [MIGRATIONS],
  assistant_messages: [`${SQLITE}assistant-history.ts`],
  assistant_model_preference: [MIGRATIONS],
  assistant_proposal_rows: [`${SQLITE}assistant-proposals.ts`],
  assistant_proposal_rows_prior: [`${SQLITE}assistant-proposals.ts`],
  assistant_proposals: [`${SQLITE}assistant-proposals.ts`],
  assistant_run_watches: [`${SQLITE}assistant-run-watches.ts`],
  assistant_session_claims: [`${SQLITE}assistant-proposals.ts`],
  auth_leases: [MIGRATIONS],
  authority_changes: [CHANGE_LOG],
  browser_sessions: [MIGRATIONS],
  canonical_run_page: [`${SQLITE}authority-repositories/run-queries.ts`],
  canonical_run_page_state: [`${SQLITE}authority-repositories/run-queries.ts`],
  claim_route_ancestors: [`${SQLITE}authority-repositories/run-claims.ts`],
  claim_route_state: [`${SQLITE}authority-repositories/run-claims.ts`],
  claim_routes: [`${SQLITE}authority-repositories/run-claims.ts`],
  command_audits: [MIGRATIONS],
  commands: [MIGRATIONS],
  commands_capture: [MIGRATIONS],
  copy_seed_batches: [`${SQLITE}isolated-history-store.ts`],
  copy_seed_members: [`${SQLITE}isolated-history-store.ts`],
  copy_seed_sessions: [`${SQLITE}isolated-history-store.ts`],
  database_states: [MIGRATIONS],
  database_states_bound: [MIGRATIONS],
  database_upgrades: [MIGRATIONS],
  debug_event_bytes: [`${SQLITE}profile-local-databases.ts`],
  debug_events: [`${SQLITE}profile-local-databases.ts`, `${SQLITE}timeline-repository.ts`],
  delegation_dependencies: [MIGRATIONS],
  deleted_runs: [MIGRATIONS],
  diagnostic_files: [MIGRATIONS],
  diagnostic_snapshots: [MIGRATIONS],
  dryrun_results: [MIGRATIONS],
  evidence: [`${SQLITE}readonly-authority-snapshot.ts`],
  exclusive_session_leases: [`${SQLITE}exclusive-session-leases.ts`],
  expired_run_evidence: [`${SQLITE}profile-local-databases.ts`],
  explorer_overrides: [MIGRATIONS],
  gate_results: [MIGRATIONS],
  history_command_order: [`${SQLITE}isolated-history-store.ts`],
  history_header: [`${SQLITE}isolated-history-store.ts`],
  live_runs: [`${SQLITE}log-database-reconcile.ts`],
  log_owner: [`${SQLITE}profile-local-databases.ts`],
  log_position: [`${SQLITE}profile-local-databases.ts`],
  notification_states: [MIGRATIONS],
  notifications: [MIGRATIONS],
  ocr_approved_snapshots: [`${SQLITE}ocr-review.ts`],
  ocr_review_revisions: [`${SQLITE}ocr-review.ts`],
  ocr_source_uploads: [`${SQLITE}ocr-review.ts`],
  previous_run_receipts: [MIGRATIONS],
  previous_run_results: [MIGRATIONS],
  run_batches: [MIGRATIONS],
  run_checkpoints: [MIGRATIONS],
  run_delegations: [MIGRATIONS],
  run_evidence: [MIGRATIONS],
  run_failures: [MIGRATIONS],
  run_receipts: [MIGRATIONS],
  run_references: [CHANGE_LOG],
  run_requests: [MIGRATIONS],
  run_results: [MIGRATIONS],
  run_search: [MIGRATIONS],
  run_search_fts: [`${SQLITE}run-search-fts.ts`],
  run_state_facts: [MIGRATIONS],
  runs: [MIGRATIONS],
  search_actor_dirty: [`${SQLITE}run-search-index.ts`],
  search_declarations: [`${SQLITE}run-search-index.ts`],
  search_dirty: [`${SQLITE}run-search-index.ts`],
  search_ocr_dirty: [`${SQLITE}run-search-index.ts`],
  settings: [MIGRATIONS],
  settings_snapshots: [MIGRATIONS],
  timeline_events: [MIGRATIONS, `${SQLITE}profile-local-databases.ts`],
  timeline_notes_fts: [`${SQLITE}profile-local-databases.ts`],
  workbook_payload_capture: [`${SQLITE}workbook-migrations.ts`],
  workbook_version_capture: [`${SQLITE}workbook-migrations.ts`],
  workbook_creations: [`${SQLITE}workbook-migrations.ts`],
  workbook_library: [`${SQLITE}workbook-migrations.ts`],
  workbook_library_actions: [`${SQLITE}workbook-migrations.ts`],
  workbook_library_history: [`${SQLITE}workbook-migrations.ts`],
  workbook_library_snapshots: [`${SQLITE}workbook-migrations.ts`],
  workbook_library_state: [`${SQLITE}workbook-migrations.ts`],
  workbook_operations: [`${SQLITE}workbook-migrations.ts`],
  workbook_payloads: [`${SQLITE}workbook-migrations.ts`],
  workbook_pin_tags_upgrade_guard: [`${SQLITE}workbook-migrations.ts`],
  workbook_reference_upgrade_guard: [MIGRATIONS],
  workbook_run_versions: [`${SQLITE}workbook-migrations.ts`],
  workbook_types: [`${SQLITE}workbook-migrations.ts`],
  workbook_versions: [`${SQLITE}workbook-migrations.ts`],
  worker_controls: [MIGRATIONS],
  worker_leases: [MIGRATIONS],
  worker_pause_capture: [MIGRATIONS],
  worker_pools: [MIGRATIONS],
  worker_pools_unbounded: [MIGRATIONS],
  worker_slot_capture: [MIGRATIONS],
  worker_slots: [MIGRATIONS],
  workflow_workbook_selection_upgrade_guard: [MIGRATIONS],
  workflow_workbook_selections: [MIGRATIONS],
  write_attempts: [MIGRATIONS],
  write_intents: [MIGRATIONS],
};

function sqlArgument(node: ts.Node): boolean {
  for (let ancestor = node.parent; ancestor !== undefined; ancestor = ancestor.parent) {
    if (ts.isCallExpression(ancestor)) {
      return ts.isPropertyAccessExpression(ancestor.expression) &&
        ["prepare", "exec"].includes(ancestor.expression.name.text);
    }
    if (ts.isStatement(ancestor)) break;
  }
  return false;
}

function sourceScope(node: ts.Node): string {
  for (let ancestor = node.parent; ancestor !== undefined; ancestor = ancestor.parent) {
    if ((ts.isFunctionDeclaration(ancestor) || ts.isMethodDeclaration(ancestor) || ts.isPropertyAssignment(ancestor)
      || ts.isVariableDeclaration(ancestor)) && ancestor.name !== undefined) {
      if (ts.isVariableDeclaration(ancestor) && !ts.isArrowFunction(ancestor.initializer ?? ancestor) &&
        !ts.isFunctionExpression(ancestor.initializer ?? ancestor)) continue;
      return ancestor.name.getText();
    }
  }
  return "<module>";
}

type SqlText = Readonly<{ text: string; expressions: readonly ts.Expression[] }>;

function sqlText(node: ts.Node): SqlText | undefined {
  if (ts.isStringLiteralLike(node)) return { text: node.text, expressions: [] };
  if (ts.isTemplateExpression(node)) return {
    text: node.head.text + node.templateSpans.map((span, index) => `~${index}~${span.literal.text}`).join(""),
    expressions: node.templateSpans.map(span => span.expression),
  };
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.PlusToken) return undefined;
  const left = sqlText(node.left);
  const right = sqlText(node.right);
  if (left === undefined || right === undefined) return undefined;
  return {
    text: left.text + right.text.replace(/~(\d+)~/gu, (_, index: string) => `~${left.expressions.length + Number(index)}~`),
    expressions: [...left.expressions, ...right.expressions],
  };
}

function expandCtePrefix(node: ts.Node, sql: SqlText): SqlText {
  const prefix = sql.expressions[0];
  if (!sql.text.startsWith("~0~,") || prefix === undefined || !ts.isIdentifier(prefix)) return sql;
  for (let ancestor = node.parent; ancestor !== undefined; ancestor = ancestor.parent) {
    if (!ts.isBlock(ancestor) && !ts.isSourceFile(ancestor)) continue;
    for (const statement of ancestor.statements) {
      if (statement.pos >= node.pos) break;
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
      const declaration = statement.declarationList.declarations.find(candidate =>
        ts.isIdentifier(candidate.name) && candidate.name.text === prefix.text);
      if (declaration?.initializer === undefined) continue;
      const value = sqlText(declaration.initializer);
      if (value === undefined || !/^\s*with\s/iu.test(value.text)) return sql;
      return {
        text: value.text + sql.text.slice(3).replace(/~(\d+)~/gu, (_, index: string) => `~${value.expressions.length - 1 + Number(index)}~`),
        expressions: [...value.expressions, ...sql.expressions.slice(1)],
      };
    }
  }
  return sql;
}

function sourceUses({ path, text }: Source, lineOffset = 0, scopePrefix = ""): Use[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const uses: Use[] = [];
  function visit(node: ts.Node): void {
    const sql = sqlText(node);
    if (sql !== undefined && !ts.isLiteralTypeNode(node.parent)) {
      const line = lineOffset + file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
      if (/(?:require\(\s*|from\s+)["']node:sqlite["']/u.test(sql.text)) {
        const scope = ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(file) : sourceScope(node);
        const script = sql.text.replace(/~(\d+)~/gu, "__interpolated_$1");
        uses.push(...sourceUses({ path, text: script }, line - 1, `${scopePrefix}${scope}/`));
        sql.expressions.forEach(visit);
        return;
      }
      const expanded = expandCtePrefix(node, sql);
      uses.push(...scanSql(expanded.text, {
        expressions: expanded.expressions.map(expression => expression.getText(file)), line, site: scopePrefix + sourceScope(node),
      }, sqlArgument(node)));
      sql.expressions.forEach(visit);
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return uses;
}

function auditSqlOwnership(
  sources: readonly Source[], owners: Owners, extras: ExtraSql = {}, transactionExceptions: TransactionExceptions = {},
): string[] {
  const errors: string[] = [];
  const definitions = new Set<string>();
  const key = (path: string, table: string) => `${path}: ${table}`;
  function auditSource({ path, text }: Source): void {
    const reviewed = Object.hasOwn(extras, path) ? extras[path] : undefined;
    const tables = new Map<string, number>();
    const transactions = new Set<string>();
    const reviewedTransactions = transactionExceptions[path] ?? {};
    const dynamic: Use[] = [];
    function checkTable(use: Use, at: string): void {
      const ownerName = use.type === "reference" ? SHADOW_TABLES.get(use.name) ?? use.name : use.name;
      const family = Object.hasOwn(owners, ownerName) ? owners[ownerName] : undefined;
      if (use.type === "create") {
        if (family === undefined) {
          errors.push(`${at}: ${use.name} has no SQLite table owner`);
          return;
        }
        definitions.add(key(path, use.name));
        if (!family.includes(path)) errors.push(`${at}: ${use.name} is defined outside its SQLite owner family`);
      } else if (family === undefined || (!family.includes(path) && !SCHEMA_FAMILY.has(path))) {
        checkReference(use, at, family);
      }
    }
    function checkReference(use: Use, at: string, family: readonly string[] | undefined): void {
      const count = (tables.get(use.name) ?? 0) + 1;
      tables.set(use.name, count);
      if (count > (reviewed?.tables?.[use.name] ?? 0)) {
        errors.push(family === undefined ? `${at}: ${use.name} has no SQLite table owner`
          : `${at}: ${use.name} belongs to ${family.join(", ")}`);
      }
    }
    function checkUse(use: Use): void {
      const at = `${path}:${use.line}`;
      if (use.type === "transaction") {
        if (path === TRANSACTION_OWNER) return;
        if (transactions.has(use.site) || !Object.hasOwn(reviewedTransactions, use.site)) {
          errors.push(`${at}: ${use.name} must start in ${TRANSACTION_OWNER}`);
        }
        transactions.add(use.site);
      } else if (use.type === "dynamic") {
        dynamic.push(use);
      } else {
        checkTable(use, at);
      }
    }
    function checkExceptions(): void {
      const fingerprint = dynamic.length === 0 ? undefined
        : createHash("sha256").update(JSON.stringify(dynamic.map(use => use.site).sort())).digest("hex");
      if (fingerprint !== reviewed?.dynamic) {
        if (dynamic.length === 0) errors.push(`${path}: stale dynamic table exception`);
        else errors.push(`${path}: dynamic table fingerprint is ${fingerprint}`);
        for (const use of dynamic) errors.push(`${path}:${use.line}: unreviewed dynamic table identifier ${use.name}`);
      }
      for (const [name, count] of Object.entries(reviewed?.tables ?? {})) {
        if ((tables.get(name) ?? 0) < count) errors.push(`${path}: stale SQLite table exception for ${name}`);
      }
      for (const [name, reason] of Object.entries(reviewedTransactions)) {
        if (!transactions.has(name) || !reason.trim()) errors.push(`${path}: stale or unexplained transaction exception for ${name}`);
      }
    }
    sourceUses({ path, text }).forEach(checkUse);
    checkExceptions();
  }
  sources.forEach(auditSource);
  const paths = new Set(sources.map(source => source.path));
  for (const [path, entry] of Object.entries(extras)) {
    if (!paths.has(path) || !entry.reason.trim() || !(entry.tables || entry.dynamic)) {
      errors.push(`${path}: stale or unexplained SQLite exception`);
    }
  }
  for (const path of Object.keys(transactionExceptions)) {
    if (!paths.has(path)) errors.push(`${path}: stale transaction exceptions`);
  }
  for (const [name, family] of Object.entries(owners)) {
    if (family.length === 0) errors.push(`${name}: SQLite table owner family is empty`);
    for (const path of family) if (!definitions.has(key(path, name))) errors.push(`${path}: stale SQLite table owner for ${name}`);
  }
  return errors;
}

const FIXTURES = "tests/architecture/storage/fixtures/table-sql-owner";
const fixtureOwners = {
  fixture_rows: ["src/owner.ts"],
  fixture_indexed_rows: ["src/owner.ts"],
};

describe("table-sql-owner", () => {
  const control = { path: "src/owner.ts", text: readFileSync(resolve(REPO_ROOT, FIXTURES, "control.txt"), "utf8") };
  const violation = { path: "src/outsider.ts", text: readFileSync(resolve(REPO_ROOT, FIXTURES, "violation.txt"), "utf8") };

  it("rejects non-owner SQL, unowned tables, and raw transaction starts", () => {
    const errors = auditSqlOwnership([control, violation], fixtureOwners);
    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining("src/outsider.ts:1: fixture_rows belongs to src/owner.ts"),
      expect.stringContaining("src/outsider.ts:2: unowned_rows has no SQLite table owner"),
      expect.stringContaining("src/outsider.ts:3: unowned_replacement has no SQLite table owner"),
      expect.stringContaining("src/outsider.ts:4: BEGIN must start in"),
      expect.stringContaining("src/outsider.ts:5: SAVEPOINT must start in"),
      expect.stringContaining("src/outsider.ts:6: unreviewed dynamic table identifier"),
      expect.stringContaining("src/outsider.ts:7: fixture_rows belongs to src/owner.ts"),
      expect.stringContaining("src/outsider.ts:8: fixture_rows belongs to src/owner.ts"),
      expect.stringContaining("src/outsider.ts:9: fixture_rows belongs to src/owner.ts"),
      expect.stringContaining("src/outsider.ts:10: another_unowned_table has no SQLite table owner"),
      expect.stringContaining("src/outsider.ts:11: BEGIN must start in"),
    ]));
  });

  it("allows owner SQL, CTEs, trigger bodies and calls to the transaction owner", () => {
    expect(auditSqlOwnership([control], fixtureOwners)).toEqual([]);
  });

  it("reports owner entries without a definition in the named file", () => {
    expect(auditSqlOwnership([control], {
      ...fixtureOwners,
      fixture_rows: ["src/owner.ts", "src/retired-owner.ts"],
    })).toContain("src/retired-owner.ts: stale SQLite table owner for fixture_rows");
  });

  it("rejects duplicate and stale exceptions in an otherwise reviewed file", () => {
    const path = "src/reviewed.ts";
    const text = `function read(db) {
      db.exec("BEGIN");
      db.exec("BEGIN");
      db.prepare("SELECT * FROM fixture_rows");
      db.prepare("SELECT * FROM fixture_rows");
    }`;
    const extra = { [path]: { reason: "Read a frozen snapshot.", tables: { fixture_rows: 1, fixture_indexed_rows: 1 } } };
    const transactions = { [path]: { "read: BEGIN": "Freeze a read snapshot.", "old: BEGIN": "Old snapshot." } };
    expect(auditSqlOwnership([control, { path, text }], fixtureOwners, extra, transactions)).toEqual([
      `${path}:3: BEGIN must start in ${TRANSACTION_OWNER}`,
      `${path}:5: fixture_rows belongs to src/owner.ts`,
      `${path}: stale SQLite table exception for fixture_indexed_rows`,
      `${path}: stale or unexplained transaction exception for old: BEGIN`,
    ]);
  });

  it("checks the ownership of SQL throughout src", () => {
    const sources = gitVisibleFiles(["src"]).filter(path => /\.[cm]?[jt]sx?$/u.test(path))
      .map(path => ({ path, text: readFileSync(resolve(REPO_ROOT, path), "utf8") }));
    const errors = auditSqlOwnership(sources, TABLE_OWNERS, EXTRA_SQL, TRANSACTION_EXCEPTIONS);
    expect(errors, errors.map(error => `Error: ${error}`).join("\n")).toEqual([]);
  });
});
