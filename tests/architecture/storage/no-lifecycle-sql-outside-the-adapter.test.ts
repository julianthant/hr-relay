import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT, repoRelative } from "../support/helpers/guard-files.js";
import { scaledMs } from "../../support/time-scale.js";
import { sha256Hex } from "../../../src/rules/validation/sha256.js";

const AUTHORITY_DATABASE = "src/backend/storage/sqlite/authority-database.ts";
const AUTHORITY_REPOSITORIES = "src/backend/storage/sqlite/authority-repositories.ts";
const EXECUTION_BINDING = "src/backend/storage/sqlite/authority-database/execution-binding.ts";
const ALLOWLIST = [AUTHORITY_DATABASE, "src/backend/runs/lifecycle/run-record-service.ts"];
const RUN_MUTATORS = new Set(["enqueue", "claimNext", "claimEligible", "renewClaim", "transition", "resume", "requeue",
  "requestCancellation", "advanceRevision", "bumpPriority", "updatePresentation", "injectCheckpointPatches",
  "delete", "terminalizeFailure", "terminalizeSuccess"]);
const MUTATOR_NAMES = new Set([...RUN_MUTATORS, "purge", "insert"]);
const LIFECYCLE_SQL = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+["`[]?(?:workflow_runs|tasks|workflow_workers|leases|archived_runs|deleted_runs|run_results|archive_relaunches)\b/iu;
const RUNS_VIEW_SQL = /\bFROM\s+["`[]?runs_view\b/iu;
function owner(node: ts.Node, name: string): boolean {
  for (let current: ts.Node | undefined = node; current !== undefined; current = current.parent) {
    if ((ts.isTypeAliasDeclaration(current) || ts.isClassDeclaration(current)) && current.name?.text === name) return true;
  }
  return false;
}
function executionBindingMutator(declaration: ts.Declaration): boolean {
  const property = ts.isPropertyAssignment(declaration) ? declaration
    : ts.isArrowFunction(declaration) && ts.isPropertyAssignment(declaration.parent) ? declaration.parent : undefined;
  if (property === undefined || !["terminalizeFailure", "terminalizeSuccess"].includes(property.name.getText())) return false;
  for (let current: ts.Node | undefined = property; current !== undefined; current = current.parent) {
    if (ts.isFunctionDeclaration(current) && current.name?.text === "bindRunLifecycle") return true;
  }
  return false;
}
function mutator(declaration: ts.Declaration | undefined, owners: ReadonlySet<ts.SourceFile>): boolean {
  if (declaration === undefined || !owners.has(declaration.getSourceFile())) return false;
  const file = repoRelative(declaration.getSourceFile().fileName);
  if (file === EXECUTION_BINDING) return executionBindingMutator(declaration);
  if (!(ts.isMethodSignature(declaration) || ts.isMethodDeclaration(declaration))) return false;
  const name = declaration.name.getText();
  return file === AUTHORITY_REPOSITORIES && (owner(declaration, "RunRepository") && RUN_MUTATORS.has(name)
    || owner(declaration, "DiagnosticBundleRepository") && name === "purge")
    || file === AUTHORITY_DATABASE && owner(declaration, "ArchivedRunRepository") && name === "insert";
}

const ARCHIVE_SECTION_SQL = "UPDATE archived_runs SET transactions_json=?, transactions_digest=? WHERE record_key=? AND transactions_json IS NULL";
const COMPLETION_SQL = "UPDATE workflow_runs SET record_json = ? WHERE record_key = ?";
function allowedCompletionSql(relative: string, node: ts.Node): boolean {
  if (relative !== "src/backend/storage/sqlite/completion-conversion.ts" || !ts.isStringLiteralLike(node) || node.text !== COMPLETION_SQL) return false;
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent)) return parent.name?.text === "convertRunCompletions";
  }
  return false;
}
function allowedArchiveSectionSql(relative: string, node: ts.Node): boolean {
  if (relative !== "src/backend/storage/sqlite/timeline-conversion.ts" || !ts.isStringLiteralLike(node)
    || node.text !== ARCHIVE_SECTION_SQL) return false;
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent)) return parent.name?.text === "freezeConvertedArchiveTransactions";
  }
  return false;
}
const FLAT_RUN_SETTLEMENT = "src/backend/storage/sqlite/authority-database/flat-queued-run-settlement.ts";
const FLAT_RUN_RESULT_SQL = "INSERT INTO run_results(run_id,workflow,attempt,result_digest,payload_json,created_at) VALUES(?,?,?,?,?,?)";
const RUN_DELETION_FILES = "src/backend/storage/sqlite/authority-database/run-deletion-files.ts";
const COMPLETE_DELETION_SQL = "UPDATE deleted_runs SET cleanup_state='complete' WHERE run_id=? AND cleanup_state='pending'";
function allowedNativeLifecycleSql(relative: string, node: ts.Node): boolean {
  if (!ts.isStringLiteralLike(node)) return false;
  const name = relative === "src/backend/storage/sqlite/native-run-deletion.ts"
    && node.text === "INSERT INTO deleted_runs VALUES(?,?,?,?,?,?,?,?,?,?,?)" ? "executeNativeRunDeletion"
    : relative === FLAT_RUN_SETTLEMENT && node.text === FLAT_RUN_RESULT_SQL ? "cancelQueuedRun"
      : relative === RUN_DELETION_FILES && node.text === COMPLETE_DELETION_SQL ? "removeCommittedDeletionFiles" : undefined;
  if (name === undefined) return false;
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent)) return parent.name?.text === name;
  }
  return false;
}
const TERMINAL_RESULT_ROWS = "src/backend/storage/sqlite/authority-database/terminal-result-rows.ts";
const INSERT_TERMINAL_RESULT = "c43cb53f9d486f62f5432e5831e13140a8f7038f4e6fc54bbdafb106bcefab0f";
function allowedTerminalResultSql(relative: string, node: ts.Node): boolean {
  if (relative !== TERMINAL_RESULT_ROWS || !ts.isTemplateExpression(node)
    || sha256Hex(node.getText()) !== INSERT_TERMINAL_RESULT) return false;
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent)) return parent.name?.text === "insertRunResult";
  }
  return false;
}
function allowedPredecessorEvidenceSql(relative: string, node: ts.Node): boolean {
  if (relative !== "src/backend/storage/sqlite/authority-upgrades.ts" || !ts.isTemplateExpression(node)
    || node.getText() !== '`INSERT INTO run_results (${Object.keys(columns).join(",")}) VALUES (${Object.keys(columns).map(() => "?").join(",")})`') return false;
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent)) return parent.name?.text === "settlePredecessorRunEvidence";
  }
  return false;
}
function allowedSettlementMigrationSql(relative: string, node: ts.Node): boolean {
  if (relative !== "src/backend/storage/sqlite/migrations.ts" || !ts.isStringLiteralLike(node)
    || sha256Hex(node.text) !== "77eed8af1ec09397d5b900e272238306f49f09ca6a9cb57040a0abedcad9ca0f") return false;
  const statements = node.parent;
  if (!ts.isArrayLiteralExpression(statements)) return false;
  const property = statements.parent;
  if (!ts.isPropertyAssignment(property) || property.name.getText() !== "statements") return false;
  const migration = property.parent;
  if (!ts.isObjectLiteralExpression(migration) || !migration.properties.some(property => ts.isPropertyAssignment(property)
    && property.name.getText() === "version" && ts.isNumericLiteral(property.initializer) && property.initializer.text === "20")) return false;
  for (let parent = migration.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isVariableDeclaration(parent)) return ts.isIdentifier(parent.name) && parent.name.text === "SQLITE_MIGRATIONS";
  }
  return false;
}
function allowedPauseOriginBackfillSql(relative: string, node: ts.Node): boolean {
  if (relative !== "src/backend/storage/sqlite/migrations.ts" || !ts.isStringLiteralLike(node)
    || sha256Hex(node.text) !== "d0b5037f0b211cbf7f06c2614c7bef7810138559a53e4747ed0f125b354acb95") return false;
  const declaration = node.parent;
  return ts.isVariableDeclaration(declaration) && declaration.initializer === node
    && declaration.name.getText() === "RUN_PAUSE_ORIGIN_BACKFILL_SQL"
    && (declaration.parent.flags & ts.NodeFlags.Const) !== 0
    && ts.isSourceFile(declaration.parent.parent.parent);
}
function nativeLifecycleSqlFixture(path: string, functionName: string, sql: string): boolean {
  const source = ts.createSourceFile(path, `function ${functionName}() { database.prepare(${JSON.stringify(sql)}); }`, ts.ScriptTarget.Latest, true);
  let accepted = false;
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) accepted = allowedNativeLifecycleSql(path, node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return accepted;
}

function moduleReference(node: ts.StringLiteralLike): boolean {
  const parent = node.parent;
  return ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node)
    || ts.isExternalModuleReference(parent)
    || (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent))
    || (ts.isModuleDeclaration(parent) && parent.name === node)
    || (ts.isCallExpression(parent) && parent.arguments[0] === node && (
      parent.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isMetaProperty(parent.expression) && parent.expression.keywordToken === ts.SyntaxKind.ImportKeyword)
      || (ts.isIdentifier(parent.expression) && parent.expression.text === "require")));
}

function mutatorSourceFiles(program: ts.Program, checker: ts.TypeChecker, owners: ReadonlySet<ts.SourceFile>): ReadonlySet<ts.SourceFile> {
  const sources = program.getSourceFiles();
  const dependents = new Map<ts.SourceFile, Set<ts.SourceFile>>();
  const ambient = new Set<ts.SourceFile>();
  const reachable = new Set(owners);
  for (const source of sources) {
    if (program.isSourceFileDefaultLibrary(source)) continue;
    if (!ts.isExternalModule(source)) ambient.add(source);
    if (source.text.includes("@jsxImportSource")) reachable.add(source);
    function visit(node: ts.Node): void {
      if (ts.isNamespaceExportDeclaration(node) || (ts.isModuleDeclaration(node)
        && (ts.isStringLiteral(node.name) || (node.flags & ts.NodeFlags.GlobalAugmentation)))) ambient.add(source);
      if (ts.isStringLiteralLike(node) && moduleReference(node)) {
        for (const declaration of checker.getSymbolAtLocation(node)?.declarations ?? []) {
          const dependency = declaration.getSourceFile();
          if (dependency === source) continue;
          const importers = dependents.get(dependency) ?? new Set<ts.SourceFile>();
          importers.add(source);
          dependents.set(dependency, importers);
        }
      }
      ts.forEachChild(node, visit);
    }
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)
        || /\b(?:import|require|module|namespace|global)\b|\\u/u.test(statement.getFullText(source))) visit(statement);
    }
  }
  for (const source of reachable) {
    if (ambient.has(source)) return new Set(sources);
    for (const importer of dependents.get(source) ?? []) reachable.add(importer);
  }
  return reachable;
}

function collectAudit(): readonly string[] {
  const roots = gitVisibleFiles(["src"]).filter((path) => /\.tsx?$/u.test(path));
  const extras = new Map(["sql", "mutator", "view", "transitive"].map((kind) => [resolve(REPO_ROOT, `src/core/guard-fixtures/${kind}.ts`),
    readFileSync(resolve(REPO_ROOT, `tests/architecture/storage/fixtures/lifecycle/${kind}.txt`), "utf8")]));
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, jsx: ts.JsxEmit.ReactJSX, strict: true, skipLibCheck: true };
  const files = [...roots.map((file) => resolve(REPO_ROOT, file)), ...extras.keys()];
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  host.readFile = (file) => extras.get(file) ?? readFile(file);
  host.jsDocParsingMode = ts.JSDocParsingMode.ParseForTypeErrors;
  const program = ts.createProgram(files, options, host);
  const checker = program.getTypeChecker();
  const owners = new Set([AUTHORITY_DATABASE, AUTHORITY_REPOSITORIES, EXECUTION_BINDING].map(file => {
    const source = program.getSourceFile(resolve(REPO_ROOT, file));
    assert.ok(source, file);
    return source;
  }));
  const mutatorSources = mutatorSourceFiles(program, checker, owners);
  const isMutator = (declaration: ts.Declaration | undefined) => mutator(declaration, owners);
  const possibleMutators = new WeakMap<ts.Type, boolean>();
  function mayCallMutator(expression: ts.Expression): boolean {
    if (ts.isIdentifier(expression) || ts.isPropertyAccessExpression(expression)) {
      let symbol = checker.getSymbolAtLocation(ts.isIdentifier(expression) ? expression : expression.name);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const declarations = symbol?.declarations;
      if (declarations?.length && declarations.every(ts.isFunctionDeclaration)) return false;
      if (symbol && !(symbol.flags & ts.SymbolFlags.Transient) && declarations?.length
        && declarations.every(declaration => (ts.isMethodDeclaration(declaration) || ts.isMethodSignature(declaration))
          && !isMutator(declaration))) return false;
    }
    const type = checker.getTypeAtLocation(expression);
    const cached = possibleMutators.get(type);
    if (cached !== undefined) return cached;
    const possible = checker.getApparentType(checker.getNonNullableType(type)).getCallSignatures()
      .some((signature) => isMutator(signature.declaration));
    possibleMutators.set(type, possible);
    return possible;
  }
  function fromView(expression: ts.Expression, seen = new Set<ts.Node>()): boolean {
    if (seen.has(expression)) return false; seen.add(expression);
    if (ts.isPropertyAccessExpression(expression) && expression.name.text === "runsView") return true;
    if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression)
      && expression.argumentExpression.text === "runsView") return true;
    if (ts.isIdentifier(expression)) {
      return checker.getSymbolAtLocation(expression)?.declarations?.some((declaration) =>
        ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined && fromView(declaration.initializer, seen)
        || ts.isBindingElement(declaration) && (declaration.propertyName?.getText() ?? declaration.name.getText()) === "runsView") ?? false;
    }
    return false;
  }
  const violations: string[] = []; let visited = 0;
  for (const file of files) {
    const relative = repoRelative(file); if (ALLOWLIST.includes(relative)) continue;
    const source = program.getSourceFile(file); assert.ok(source, relative);
    const checkMutators = mutatorSources.has(source);
    const checkLifecycleSql = LIFECYCLE_SQL.test(source.text);
    const checkViewSql = RUNS_VIEW_SQL.test(source.text);
    const checkViewReads = /\b(?:get|list)\b|\\u/u.test(source.text);
    if (!checkMutators && !checkLifecycleSql && !checkViewSql && !checkViewReads) continue;
    const report = (arm: string, node: ts.Node) => violations.push(`${relative}:${arm}:${node.getText().slice(0, 100)}`);
    function visit(node: ts.Node): void {
      visited++;
      if (ts.isPropertyAccessExpression(node)) {
        if (checkMutators && MUTATOR_NAMES.has(node.name.text)
          && checker.getSymbolAtLocation(node.name)?.declarations?.some(isMutator)) report("mutator", node);
        if (checkViewReads && (node.name.text === "get" || node.name.text === "list")
          && fromView(node.expression)) report("runs-view", node);
      } else if (checkMutators && ts.isCallExpression(node) && mayCallMutator(node.expression)) {
        if (isMutator(checker.getResolvedSignature(node)?.declaration)) report("mutator", node);
      } else if ((checkLifecycleSql || checkViewSql) && (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node))) {
        const text = node.getText();
        if (checkLifecycleSql && LIFECYCLE_SQL.test(text)
          && !allowedArchiveSectionSql(relative, node) && !allowedCompletionSql(relative, node) && !allowedNativeLifecycleSql(relative, node)
          && !allowedSettlementMigrationSql(relative, node) && !allowedPauseOriginBackfillSql(relative, node) && !allowedPredecessorEvidenceSql(relative, node)
          && !allowedTerminalResultSql(relative, node)) report("sql", node);
        if (checkViewSql && RUNS_VIEW_SQL.test(text)) report("runs-view", node);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.ok(visited > 1000 && roots.includes("src/backend/runs/commands/command-kernel.ts"), "walker must inspect production commands");
  return Object.freeze(violations);
}
let auditSnapshot: readonly string[] | undefined;
function audit(fixtures = false): readonly string[] {
  auditSnapshot ??= collectAudit();
  return fixtures ? auditSnapshot : auditSnapshot.filter((entry) => !entry.startsWith("src/core/guard-fixtures/"));
}
describe("no-lifecycle-sql-outside-the-adapter", () => {
  it("admits native tombstone SQL only at its exact deletion owner", () => {
    const path = "src/backend/storage/sqlite/native-run-deletion.ts";
    const sql = "INSERT INTO deleted_runs VALUES(?,?,?,?,?,?,?,?,?,?,?)";
    assert.equal(nativeLifecycleSqlFixture(path, "executeNativeRunDeletion", sql), true);
    assert.equal(nativeLifecycleSqlFixture("src/backend/transports/http/forged.ts", "executeNativeRunDeletion", sql), false);
    assert.equal(nativeLifecycleSqlFixture(path, "forgedDeletion", sql), false);
    assert.equal(nativeLifecycleSqlFixture(path, "executeNativeRunDeletion", "DELETE FROM deleted_runs"), false);
  });
  it("admits the stopped cancellation result only in its exact settlement function", () => {
    assert.equal(nativeLifecycleSqlFixture(FLAT_RUN_SETTLEMENT, "cancelQueuedRun", FLAT_RUN_RESULT_SQL), true);
    assert.equal(nativeLifecycleSqlFixture("src/backend/transports/http/forged.ts", "cancelQueuedRun", FLAT_RUN_RESULT_SQL), false);
    assert.equal(nativeLifecycleSqlFixture(FLAT_RUN_SETTLEMENT, "ordinaryRuntime", FLAT_RUN_RESULT_SQL), false);
    assert.equal(nativeLifecycleSqlFixture(FLAT_RUN_SETTLEMENT, "cancelQueuedRun", "DELETE FROM run_results"), false);
  });
  it("admits the cleanup-state write only in committed run deletion", () => {
    assert.equal(nativeLifecycleSqlFixture(RUN_DELETION_FILES, "removeCommittedDeletionFiles", COMPLETE_DELETION_SQL), true);
    assert.equal(nativeLifecycleSqlFixture("src/backend/transports/http/forged.ts", "removeCommittedDeletionFiles", COMPLETE_DELETION_SQL), false);
    assert.equal(nativeLifecycleSqlFixture(RUN_DELETION_FILES, "forgedDeletion", COMPLETE_DELETION_SQL), false);
    assert.equal(nativeLifecycleSqlFixture(RUN_DELETION_FILES, "removeCommittedDeletionFiles", "DELETE FROM deleted_runs"), false);
  });
  it("admits the result insert only in its terminal writer", () => {
    const sql = ['`INSERT INTO run_results (${Object.keys(columns).join(",")})',
      '        VALUES (${Object.keys(columns).map(() => "?").join(",")})`'].join("\n");
    const allowed = (path: string, owner: string, statement: string) => {
      const source = ts.createSourceFile(path, `function ${owner}() { database.prepare(${statement}); }`, ts.ScriptTarget.Latest, true);
      let result = false;
      const visit = (node: ts.Node): void => {
        if (allowedTerminalResultSql(path, node)) result = true;
        ts.forEachChild(node, visit);
      };
      visit(source);
      return result;
    };
    assert.equal(allowed(TERMINAL_RESULT_ROWS, "insertRunResult", sql), true);
    assert.equal(allowed(TERMINAL_RESULT_ROWS, "otherWriter", sql), false);
    assert.equal(allowed("src/core/forged.ts", "insertRunResult", sql), false);
    assert.equal(allowed(TERMINAL_RESULT_ROWS, "insertRunResult", sql.replace("INSERT INTO", "INSERT OR REPLACE INTO")), false);
  });
  it("admits only the exact reviewed settlement backfill in migration 20", () => {
    const path = "src/backend/storage/sqlite/migrations.ts";
    const source = ts.createSourceFile(path,readFileSync(resolve(REPO_ROOT,path),"utf8"),ts.ScriptTarget.Latest,true);
    let sql: string | undefined;
    const find = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) && allowedSettlementMigrationSql(path,node)) sql = node.text;
      ts.forEachChild(node,find);
    };
    find(source); assert.ok(sql);
    const check = (body: string, relative = path, version = 20, owner = "SQLITE_MIGRATIONS") => {
      const fixture = ts.createSourceFile(relative,`const ${owner}=[{version:${version},statements:[${JSON.stringify(body)}]}]`,ts.ScriptTarget.Latest,true);
      let admitted = false;
      const visit = (node: ts.Node): void => { if (allowedSettlementMigrationSql(relative,node)) admitted = true; ts.forEachChild(node,visit); };
      visit(fixture); return admitted;
    };
    assert.equal(check(sql),true);
    assert.equal(check(sql,"src/backend/transports/http/forged.ts"),false);
    assert.equal(check(sql,path,21),false);
    assert.equal(check(sql,path,20,"ordinaryRuntime"),false);
    assert.equal(check(sql.replace("JOIN runs", "LEFT JOIN runs")),false);
    assert.equal(check("DELETE FROM run_results"),false);
  });
  it("admits the exact pause origin backfill only in its migration declaration", () => {
    const path = "src/backend/storage/sqlite/migrations.ts", owner = "RUN_PAUSE_ORIGIN_BACKFILL_SQL";
    const source = ts.createSourceFile(path, readFileSync(resolve(REPO_ROOT, path), "utf8"), ts.ScriptTarget.Latest, true);
    const declaration = source.statements.filter(ts.isVariableStatement).flatMap(statement => statement.declarationList.declarations)
      .find(candidate => candidate.name.getText() === owner);
    assert.ok(declaration?.initializer && ts.isStringLiteralLike(declaration.initializer));
    const sql = declaration.initializer.text;
    const admits = (relative: string, name: string, statement: string) => {
      const fixture = ts.createSourceFile(relative, `export const ${name} = ${JSON.stringify(statement)};`, ts.ScriptTarget.Latest, true);
      const first = fixture.statements[0]; assert.ok(first && ts.isVariableStatement(first));
      const literal = first.declarationList.declarations[0]?.initializer; assert.ok(literal);
      return allowedPauseOriginBackfillSql(relative, literal);
    };
    assert.equal(admits(path, owner, sql), true);
    assert.equal(admits(path, owner, sql.replace("'operator'", "'shutdown'")), false);
    assert.equal(admits(path, "UNREVIEWED_BACKFILL_SQL", sql), false);
    assert.equal(admits("src/core/forged.ts", owner, sql), false);
  });
  it("admits only exact frozen-section SQL in its stopped converter", () => {
    const check = (sql: string, path: string, name: string) => {
      const source = ts.createSourceFile(path, `function ${name}() { db.prepare(${JSON.stringify(sql)}); }`, ts.ScriptTarget.Latest, true);
      let admitted = false;
      const visit = (node: ts.Node): void => { if (allowedArchiveSectionSql(path, node)) admitted = true; ts.forEachChild(node, visit); };
      visit(source); return admitted;
    };
    const path = "src/backend/storage/sqlite/timeline-conversion.ts";
    assert.equal(check(ARCHIVE_SECTION_SQL, path, "freezeConvertedArchiveTransactions"), true);
    assert.equal(check(ARCHIVE_SECTION_SQL, "src/core/guard-fixtures/sql.ts", "freezeConvertedArchiveTransactions"), false);
    assert.equal(check(ARCHIVE_SECTION_SQL, path, "ordinaryRuntime"), false);
    assert.equal(check(ARCHIVE_SECTION_SQL.replace(" AND transactions_json IS NULL", ""), path, "freezeConvertedArchiveTransactions"), false);
    assert.equal(check("UPDATE archived_runs SET record_json=? WHERE record_key=?", path, "freezeConvertedArchiveTransactions"), false);
  });
  it("admits only the exact validated stopped completion conversion statement", () => {
    const check = (path: string, name: string, sql: string) => {
      const source = ts.createSourceFile(path, `function ${name}() { db.prepare(${JSON.stringify(sql)}); }`, ts.ScriptTarget.Latest, true);
      let admitted = false;
      const visit = (node: ts.Node): void => { if (allowedCompletionSql(path,node)) admitted = true; ts.forEachChild(node,visit); };
      visit(source); return admitted;
    };
    assert.equal(check("src/backend/storage/sqlite/completion-conversion.ts","convertRunCompletions",COMPLETION_SQL),true);
    assert.equal(check("src/core/unsafe.ts","convertRunCompletions",COMPLETION_SQL),false);
    assert.equal(check("src/backend/storage/sqlite/completion-conversion.ts","runtime",COMPLETION_SQL),false);
    assert.equal(check("src/backend/storage/sqlite/completion-conversion.ts","convertRunCompletions","DELETE FROM workflow_runs"),false);
  });
  it("limits lifecycle writes to the service/adapter and remaining exact stopped conversions", () => { assert.deepEqual(audit(), []); }, scaledMs(45_000));
  it("reports the exact SQL, mutator and runs_view fixture violations", () => {
    const expected = {
      sql: [
        "sql:`UPDATE tasks SET record_json = '{}' WHERE record_key = ?`",
        "sql:`UPDATE workflow_runs SET record_json = '{}' WHERE record_key = ?`",
        "sql:`UPDATE workflow_workers SET state = 'idle' WHERE record_key = ?`",
        "sql:`UPDATE archived_runs SET record_json = '{}' WHERE record_key = ?`",
      ],
      mutator: [
        "repositories.runs.resume",
        "mutate({})",
        "mutatorFactory(repositories)({})",
        "facade.move({})",
        'indexed["continue"]({})',
        "overloaded({})",
        "optional?.({})",
        "generic({})",
        "union({})",
      ].map(expression => `mutator:${expression}`),
      view: ["runs-view:view.get"],
      transitive: ["mutator:aliases.finish({})"],
    };
    assert.deepEqual(audit(true), Object.entries(expected).flatMap(([fixture, entries]) =>
      entries.map(entry => `src/core/guard-fixtures/${fixture}.ts:${entry}`)));
  });
});
