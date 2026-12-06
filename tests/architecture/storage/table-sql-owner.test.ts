import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { RETIRED_ASSISTANT_GRANT_TABLE } from "../../../src/backend/storage/sqlite/assistant-grant-retirement.js";
import { CHANGE_LOG_TABLE, RUN_REFERENCES_TABLE } from "../../../src/models/config/authority.js";
import { EXTRA_SQL } from "./fixtures/table-sql-owner/exceptions.js";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

const SQLITE = "src/backend/storage/sqlite/";
const TRANSACTION_OWNER = `${SQLITE}authority-database.ts`;
const MIGRATIONS = `${SQLITE}migrations.ts`;
const CHANGE_LOG = `${SQLITE}authority-change-log.ts`;
const SCHEMA_FAMILY = new Set([MIGRATIONS, CHANGE_LOG]);
const SYSTEM_TABLES = new Set([
  "sqlite_master", "sqlite_schema", "sqlite_temp_master", "sqlite_temp_schema", "sqlite_sequence", "sqlite_stat1",
]);
const TABLE_FUNCTIONS = new Set(["json_each", "json_tree", "pragma_table_info", "pragma_table_xinfo"]);
const TABLE_PRAGMAS = new Set(["table_info", "table_xinfo", "foreign_key_list", "foreign_key_check", "index_list"]);
const SHADOW_TABLES = new Map([["run_search_fts_config", "run_search_fts"]]);
const TABLE_CONSTANTS = new Map([
  ["CHANGE_LOG_TABLE", CHANGE_LOG_TABLE],
  ["RUN_REFERENCES_TABLE", RUN_REFERENCES_TABLE],
  ["RETIRED_ASSISTANT_GRANT_TABLE", RETIRED_ASSISTANT_GRANT_TABLE],
]);

type Source = Readonly<{ path: string; text: string }>;
type Owners = Readonly<Record<string, readonly string[]>>;
type ExtraSql = Readonly<Record<string, {
  reason: string;
  tables?: Readonly<Record<string, number>>;
  dynamic?: string;
}>>;
type TransactionExceptions = Readonly<Record<string, Readonly<Record<string, string>>>>;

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

const TRANSACTION_EXCEPTIONS: TransactionExceptions = {
  [`${SQLITE}authority-database/evidence-schema-conversion.ts`]: { "commitEvidenceSchemaConversion: BEGIN EXCLUSIVE": "Appends the sealed conversion after rechecking the stopped source." },
  [`${SQLITE}authority-database/flat-queued-run-cancellation.ts`]: { "cancelInTransaction: BEGIN IMMEDIATE": "Cancels the captured queued runs and writes their terminal evidence atomically under stopped custody." },
  [`${SQLITE}authority-database/registered-person-startup.ts`]: { "repairMissingRunSearchProjection: BEGIN IMMEDIATE": "Repairs only the missing search projection under stopped custody." },
  [`${SQLITE}authority-dashboard-snapshot.ts`]: { "ownSnapshot: BEGIN": "Pins the dashboard fallback read to one authority version." },
  [`${SQLITE}authority-stopped-reads.ts`]: {
    "inspectExistingDatabaseReadOnly: BEGIN": "Attests the isolated stopped database in one read snapshot.",
    "inspectAuthorityReadIdentityReadOnly: BEGIN": "Reads the stopped authority identity and metadata consistently.",
    "inspectSpanRunAuthorityReadOnly: BEGIN": "Authenticates span roots against one stopped authority snapshot.",
  },
  [`${SQLITE}authority-upgrades.ts`]: { "migrateStoppedAuthority: BEGIN EXCLUSIVE": "Applies stopped schema changes under exclusive custody." },
  [`${SQLITE}backup-inspection.ts`]: {
    "withUpgradedBackupCopy: BEGIN EXCLUSIVE": "Upgrades an isolated scratch backup for compatibility inspection.",
  },
  [`${SQLITE}isolated-history-store.ts`]: {
    "materializeHistoryArchive: BEGIN": "Publishes historical rows and archive metadata together.",
    "writeCopyHistorySeed: BEGIN IMMEDIATE": "Replaces the copy seed and its indexed membership atomically.",
    "upgradeHistoryArchive: BEGIN IMMEDIATE": "Upgrades retained rows and the archive schema together.",
  },
  [`${SQLITE}log-database-maintenance.ts`]: {
    "adoptPredecessorLogs: BEGIN IMMEDIATE": "Proves and copies predecessor log rows into each sidecar atomically.",
  },
  [`${SQLITE}log-database-reconcile.ts`]: {
    "replayRunEvidence: BEGIN": "Pins retained state evidence during replay.",
    "replayRunEvidence: BEGIN IMMEDIATE": "Commits the replayed run evidence together.",
    "reconcileHistory: BEGIN": "Pins the admitted history archive while rebuilding the timeline.",
    "reconcileHistory: BEGIN IMMEDIATE": "Places native rows and the archive cursor in one log commit.",
    "purgeDeletedRuns: BEGIN": "Pins the authority tombstones before each sidecar purge.",
    "purgeDeletedRuns: BEGIN IMMEDIATE": "Purges a group of deleted runs from one sidecar atomically.",
  },
  [`${SQLITE}profile-local-databases.ts`]: {
    "liveBindingScript/readBinding: BEGIN": "Pins profile identity reads in the detached read-only observer.",
    "withReadSnapshot: BEGIN": "Pins a sidecar reader's cursor and log rows to one snapshot.",
    "openSidecar: BEGIN IMMEDIATE": "Creates the log schema and owner record together.",
    "apply: BEGIN": "Reads the committed state batch from one authority version.",
    "writeBatch: BEGIN IMMEDIATE": "Applies a log mutation batch and advances its cursor atomically.",
  },
  [`${SQLITE}readonly-authority-snapshot.ts`]: {
    "withReadonlyAuthoritySnapshot: BEGIN": "Pins the isolated copy's rows and metadata while the reader runs.",
    "createRestoreFenceIndex: BEGIN": "Builds the private restore evidence index in one transaction.",
  },
};
type Use = Readonly<{
  type: "create" | "reference" | "dynamic" | "transaction";
  name: string;
  line: number;
  site: string;
}>;

const SQL_TOKEN = /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|~\d+~|[\p{L}_][\p{L}\p{N}_$]*|[^\s]/gu;
const SQL_WORD = /^[\p{L}_][\p{L}\p{N}_$]*$/u;
const HOLE = /^~(\d+)~$/u;
const SQL_START = /^(?:attach|begin|create|delete|drop|alter|insert|replace|pragma|savepoint|update|with|select|from|join|where|exists|not|union)$/u;
const FROM_END = new Set(["where", "group", "having", "window", "order", "limit", "union", "intersect", "except", "returning", "on", "using"]);

function identifier(token: string): string | undefined {
  if (SQL_WORD.test(token) || HOLE.test(token)) return token;
  if (token.startsWith("[")) return token.slice(1, -1);
  if (token.startsWith('"') || token.startsWith("'") || token.startsWith("`")) {
    return token.slice(1, -1).replaceAll(token[0] + token[0], token[0]);
  }
  return undefined;
}

function relationAt(tokens: readonly string[], start: number): { name?: string; next: number; qualified: boolean } {
  let index = start;
  if (tokens[index]?.toLowerCase() === "if") index += tokens[index + 1]?.toLowerCase() === "not" ? 3 : 2;
  const qualified = tokens[index + 1] === ".";
  if (qualified) index += 2;
  return { name: identifier(tokens[index] ?? ""), next: index + 1, qualified };
}

function sqlLike(tokens: readonly string[], sqlArgument: boolean): boolean {
  if (sqlArgument) return true;
  const first = tokens[0] ?? "";
  const keyword = first.toLowerCase();
  const next = tokens[1]?.toLowerCase();
  if (HOLE.test(first)) return /^(?:SELECT|FROM|JOIN|UNION)$/u.test(tokens[1] ?? "");
  if (!SQL_START.test(keyword)) return false;
  if (["create", "drop", "alter"].includes(keyword)) {
    return /^(?:table|view|trigger|index|temp|temporary|unique|virtual)$/u.test(next);
  }
  if (keyword === "not") return next === "exists" && tokens[2] === "(";
  if (keyword === "where" && !tokens.includes("SELECT")) return false;
  if (keyword === "begin") return first === "BEGIN" || /^(?:;|deferred|immediate|exclusive|transaction)$/iu.test(tokens[1] ?? "");
  if (keyword === "from" || keyword === "join" || keyword === "where") {
    return first === first.toUpperCase() && tokens.length > 1;
  }
  if (keyword === "select" && first !== "SELECT") {
    const from = tokens.findIndex(token => token.toLowerCase() === "from");
    return from === 2 || from === 3 && (next === "distinct" || next === "all") ||
      from > 2 && tokens.slice(1, from).some(token => /^[*?,.(]$/u.test(token) || token.toLowerCase() === "as");
  }
  return true;
}

function cteNames(tokens: readonly string[], keywords: readonly string[]): Set<string> {
  const names = new Set<string>();
  let index = keywords[0] === "with" ? keywords[1] === "recursive" ? 2 : 1 : tokens.length;
  while (index < tokens.length) {
    const name = identifier(tokens[index++]);
    if (tokens[index] === "(") {
      while (index < tokens.length && tokens[index++] !== ")") continue;
    }
    if (name === undefined || keywords[index++] !== "as") break;
    if (keywords[index] === "not") index++;
    if (keywords[index] === "materialized") index++;
    if (tokens[index++] !== "(") break;
    names.add(name.toLowerCase());
    let depth = 1;
    while (index < tokens.length && depth > 0) {
      if (tokens[index] === "(") depth++;
      if (tokens[index++] === ")") depth--;
    }
    if (tokens[index++] !== ",") break;
  }
  return names;
}

function scanSql(sql: string, expressions: readonly string[], line: number, site: string, sqlArgument: boolean): Use[] {
  const tokens = (sql.match(SQL_TOKEN) ?? []).filter(token => !token.startsWith("--") && !token.startsWith("/*"));
  if (!sqlLike(tokens, sqlArgument)) return [];
  const keywords = tokens.map(token => token.toLowerCase());
  const uses: Use[] = [];
  const from = new Set<number>();
  let statement = 0;
  let depth = 0;
  let trigger: "header" | "body" | undefined;
  let ctes = cteNames(tokens, keywords);

  function relation(index: number, type: "create" | "reference", select = false): number {
    const { name, next, qualified } = relationAt(tokens, index);
    if (name === undefined) return index - 1;
    const hole = HOLE.exec(name);
    const expression = hole === null ? "" : expressions[Number(hole[1])] ?? "";
    const known = TABLE_CONSTANTS.get(expression) ??
      (/^["'][\p{L}_][\p{L}\p{N}_$]*["']$/u.test(expression) ? expression.slice(1, -1) : undefined);
    const table = (known ?? name).toLowerCase();
    if (hole !== null && known === undefined) {
      uses.push({ type: "dynamic", name: expression, line, site: `${site} | ${tokens.join(" ")} | ${JSON.stringify(expressions)} | ${index}` });
    } else if (!SYSTEM_TABLES.has(table)
      && !(select && ((!qualified && ctes.has(table)) || (tokens[next] === "(" && TABLE_FUNCTIONS.has(table))))) {
      uses.push({ type, name: table, line, site });
    }
    return next - 1;
  }

  for (let i = 0; i < tokens.length; i++) {
    const word = keywords[i];
    const next = keywords[i + 1];
    if (word === "(") depth++;
    if (word === ")") from.delete(depth--);
    if (word === ";" && depth === 0) {
      statement = i + 1;
      from.clear();
      ctes = cteNames(tokens.slice(statement), keywords.slice(statement));
    }
    if (i === statement && word === "with") continue;
    if (i === statement && word === "end" && trigger === "body") trigger = undefined;
    if (word === "begin" && trigger === "header") {
      trigger = "body";
    } else if (i === statement && trigger === undefined && (word === "begin" || word === "savepoint") &&
      (word === "savepoint" ? identifier(tokens[i + 1] ?? "") !== undefined
        : next === undefined || /^(?:;|deferred|immediate|exclusive|transaction|~\d+~)$/u.test(next))) {
      const command = word === "begin" && /^(?:deferred|immediate|exclusive)$/u.test(next)
        ? `${word} ${next}` : word;
      uses.push({ type: "transaction", name: word.toUpperCase(), line, site: `${site}: ${command.toUpperCase()}` });
    }

    if (word === "create" || word === "drop" || word === "alter") {
      const kind = /^(?:temp|temporary|virtual|unique)$/u.test(next) ? i + 2 : i + 1;
      if (["table", "view"].includes(keywords[kind])) {
        i = relation(kind + 1, word === "create" ? "create" : "reference");
      } else if (word === "create" && ["index", "trigger"].includes(keywords[kind])) {
        const on = keywords.indexOf("on", relationAt(tokens, kind + 1).next);
        if (on >= 0) i = relation(on + 1, "reference");
        if (keywords[kind] === "trigger") trigger = "header";
      }
    } else if (word === "rename" && next === "to" && keywords[statement] === "alter") {
      i = relation(i + 2, "create");
    } else if (word === "into" || word === "references") {
      i = relation(i + 1, "reference");
    } else if (word === "from" || word === "join" || (word === "," && from.has(depth))) {
      if (word === "from" || word === "join") from.add(depth);
      i = relation(i + 1, "reference", true);
    } else if (word === "update" && next !== "set") {
      const start = next === "or" ? i + 3 : i + 1;
      const after = relationAt(tokens, start).next;
      if (keywords[after] === "set" || keywords[after] === "as") i = relation(start, "reference");
    } else if (FROM_END.has(word)) {
      from.delete(depth);
    } else if (word === "pragma") {
      const pragma = relationAt(tokens, i + 1);
      if (pragma.name !== undefined && TABLE_PRAGMAS.has(pragma.name.toLowerCase()) && tokens[pragma.next] === "(") {
        i = relation(pragma.next + 1, "reference");
      }
    }
  }
  return uses;
}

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
      uses.push(...scanSql(expanded.text, expanded.expressions.map(expression => expression.getText(file)), line,
        scopePrefix + sourceScope(node), sqlArgument(node)));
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
  for (const { path, text } of sources) {
    const reviewed = Object.hasOwn(extras, path) ? extras[path] : undefined;
    const tables = new Map<string, number>();
    const transactions = new Set<string>();
    const reviewedTransactions = transactionExceptions[path] ?? {};
    const dynamic: Use[] = [];
    for (const use of sourceUses({ path, text })) {
      const at = `${path}:${use.line}`;
      if (use.type === "transaction") {
        if (path === TRANSACTION_OWNER) continue;
        if (transactions.has(use.site) || !Object.hasOwn(reviewedTransactions, use.site)) {
          errors.push(`${at}: ${use.name} must start in ${TRANSACTION_OWNER}`);
        }
        transactions.add(use.site);
      } else if (use.type === "dynamic") {
        dynamic.push(use);
      } else {
        const ownerName = use.type === "reference" ? SHADOW_TABLES.get(use.name) ?? use.name : use.name;
        const family = Object.hasOwn(owners, ownerName) ? owners[ownerName] : undefined;
        if (use.type === "create") {
          if (family === undefined) {
            errors.push(`${at}: ${use.name} has no SQLite table owner`);
            continue;
          }
          definitions.add(key(path, use.name));
          if (!family.includes(path)) errors.push(`${at}: ${use.name} is defined outside its SQLite owner family`);
        } else if (family === undefined || (!family.includes(path) && !SCHEMA_FAMILY.has(path))) {
          const count = (tables.get(use.name) ?? 0) + 1;
          tables.set(use.name, count);
          if (count > (reviewed?.tables?.[use.name] ?? 0)) {
            errors.push(family === undefined ? `${at}: ${use.name} has no SQLite table owner`
              : `${at}: ${use.name} belongs to ${family.join(", ")}`);
          }
        }
      }
    }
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
