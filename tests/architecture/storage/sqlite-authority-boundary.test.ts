import { createGuardProgram } from "../../support/helpers/caching-compiler-host.js";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";


const PRIVATE_SQLITE_ADAPTERS = [
  "src/backend/storage/sqlite/assistant-applied-edits.ts",
  "src/backend/storage/sqlite/assistant-chains.ts",
  "src/backend/storage/sqlite/assistant-attachments.ts",
  "src/backend/storage/sqlite/assistant-authorization.ts",
  "src/backend/storage/sqlite/assistant-effort-migration.ts",
  "src/backend/storage/sqlite/assistant-grant-retirement.ts",
  "src/backend/storage/sqlite/assistant-history.ts",
  "src/backend/storage/sqlite/assistant-model-preference.ts",
  "src/backend/storage/sqlite/assistant-proposals.ts",
  "src/backend/storage/sqlite/assistant-run-watches.ts",
  "src/backend/storage/sqlite/authority-change-admission.ts",
  "src/backend/storage/sqlite/authority-connection.ts",
  "src/backend/storage/sqlite/authority-dashboard-snapshot.ts",
  "src/backend/storage/sqlite/authority-database.ts",
  "src/backend/storage/sqlite/authority-inspection.ts",
  "src/backend/storage/sqlite/authority-run-evidence.ts",
  "src/backend/storage/sqlite/authority-stopped-reads.ts",
  "src/backend/storage/sqlite/authority-stored-rows.ts",
  "src/backend/storage/sqlite/authority-upgrades.ts",
  "src/backend/storage/sqlite/backup-inspection.ts",
  "src/backend/storage/sqlite/command-record-row.ts",
  "src/backend/storage/sqlite/dashboard-read-host.ts",
  "src/backend/storage/sqlite/exclusive-session-leases.ts",
  "src/backend/storage/sqlite/failure-note-removal-migration.ts",
  "src/backend/storage/sqlite/failure-resolution.ts",
  "src/backend/storage/sqlite/generated-artifacts.ts",
  "src/backend/storage/sqlite/imported-artifacts.ts",
  "src/backend/storage/sqlite/isolated-history-store.ts",
  "src/backend/storage/sqlite/log-database-maintenance.ts",
  "src/backend/storage/sqlite/log-database-reconcile.ts",
  "src/backend/storage/sqlite/native-run-deletion.ts",
  "src/backend/storage/sqlite/notification-publications.ts",
  "src/backend/storage/sqlite/pre-build-run-deletion.ts",
  "src/backend/storage/sqlite/worker-custody-migration.ts",
  "src/backend/storage/sqlite/ocr-review.ts",
  "src/backend/storage/sqlite/profile-local-databases.ts",
  "src/backend/storage/sqlite/readonly-authority-snapshot.ts",
  "src/backend/storage/sqlite/run-record-row.ts",
  "src/backend/storage/sqlite/run-search-index.ts",
  "src/backend/storage/sqlite/run-settlement-row.ts",
  "src/backend/storage/sqlite/run-state-facts.ts",
  "src/backend/storage/sqlite/run-summaries.ts",
  "src/backend/storage/sqlite/settings-activation.ts",
  "src/backend/storage/sqlite/settings-storage.ts",
  "src/backend/storage/sqlite/timeline-repository.ts",
  "src/backend/storage/sqlite/transaction-selection.ts",
  "src/backend/storage/sqlite/workbook-library-repository.ts",
  "src/backend/storage/sqlite/workbook-migrations.ts",
  "src/backend/storage/sqlite/workbook-storage-shared.ts",
  "src/backend/storage/sqlite/worker-slots.ts",
];
const ADAPTER_PATH = "src/backend/storage/sqlite/authority-database.ts";
const DASHBOARD_LOG_COMPOSITION = "src/backend/app/composition/dashboard/runtime-resources.ts";
const SIDECAR_WRITERS: Readonly<Record<string, readonly string[]>> = {
  openLogDatabases: ["src/backend/storage/events/log-writer-thread.ts", "src/backend/storage/sqlite/log-database-maintenance.ts"],
  openSidecar: ["src/backend/storage/sqlite/log-database-maintenance.ts"],
  initializeLogDatabases: ["src/backend/storage/sqlite/authority-database.ts"],
  applyStoppedLogAppends: ["src/backend/storage/sqlite/authority-database.ts"],
  copyStoppedSpanRoot: ["src/backend/runs/recovery/span-root-repair.ts"],
};

function assertQueuedDashboardDebugWrites(source: string) {
  assert.match(source, /createDebugEventWriter\(\{\s*enqueue:\s*logWriter\.appendDebug\b/u);
  assert.match(source, /bindLogPublisher\(logWriter\.publish, "writer-thread"\)/u);
  assert.match(source, /importAvailableBootDiagnostics\(stateRoot, logWriter\.appendDebug\)/u);
  assert.match(source, /importAvailableBootDiagnostics\(machineAdmission\.stateRoot, logWriter\.appendDebug\)/u);
}

it("requires the BFF debug emitter and boot import to hand off to the log writer", () => {
  const composition = readFileSync(join(REPO_ROOT, DASHBOARD_LOG_COMPOSITION), "utf8");
  assertQueuedDashboardDebugWrites(composition);
  assert.throws(() => assertQueuedDashboardDebugWrites(composition.replace("enqueue: logWriter.appendDebug", "repository: database.authority.timelineEvents")));
  assert.throws(() => assertQueuedDashboardDebugWrites(composition.replace("importAvailableBootDiagnostics(", "importLocalDebugLog(")));
});

function assertSidecarWriterOwnership(file: string, source: string) {
  const sidecarModule = /(?:^|\/)(?:profile-local-databases|log-database-maintenance)(?:\.[cm]?[jt]s)?$/u;
  if (!/profile-local-databases|log-database-maintenance/u.test(source)) return;
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) && sidecarModule.test(node.text)) {
      assert.ok(ts.isImportDeclaration(node.parent) && node.parent.moduleSpecifier === node, `${file} must use named profile-local database imports`);
      const bindings = node.parent.importClause?.namedBindings;
      assert.ok(bindings !== undefined && ts.isNamedImports(bindings), `${file} must use named profile-local database imports`);
      for (const specifier of bindings.elements) {
        const name = (specifier.propertyName ?? specifier.name).text;
        const owners = Object.hasOwn(SIDECAR_WRITERS, name) ? SIDECAR_WRITERS[name] : undefined;
        assert.ok(owners === undefined || owners.includes(file), `${file} cannot import writable sidecar API ${name}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
}

it("limits writable log sidecars to the log writer thread and offline restore owners", () => {
  for (const file of gitVisibleFiles(["src"]).filter(path => /\.tsx?$/u.test(path))) {
    assertSidecarWriterOwnership(file, readFileSync(join(REPO_ROOT, file), "utf8"));
  }
  const file = "src/backend/app/composition/dashboard/dashboard-wiring.ts";
  const source = readFileSync(join(REPO_ROOT, file), "utf8");
  const adapter = "../../../storage/sqlite/profile-local-databases.js";
  assert.throws(() => assertSidecarWriterOwnership(file, `import { openLogDatabases } from "${adapter}";\n${source}\nopenLogDatabases(statePath, root).reconcile();`), /cannot import writable sidecar API openLogDatabases/u);
  assert.throws(() => assertSidecarWriterOwnership(file, `import { initializeLogDatabases as initialize } from "${adapter}";`), /cannot import writable sidecar API initializeLogDatabases/u);
  assert.throws(() => assertSidecarWriterOwnership(file, 'import { applyStoppedLogAppends } from "../../../storage/sqlite/log-database-maintenance.js";'), /cannot import writable sidecar API applyStoppedLogAppends/u);
  assert.throws(() => assertSidecarWriterOwnership(file, `import * as stores from "${adapter}";`), /must use named profile-local database imports/u);
});

function isPrivateMember(member: ts.ClassElement): boolean {
  const hashPrivate = member.name !== undefined && ts.isPrivateIdentifier(member.name);
  const keywordPrivate = ts.canHaveModifiers(member)
    && ts.getModifiers(member)?.some(({ kind }) => kind === ts.SyntaxKind.PrivateKeyword) === true;
  return hashPrivate || keywordPrivate;
}

function publicSqliteLeaks(file: string): readonly string[] {
  const program = createGuardProgram([file], { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, skipLibCheck: true });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  if (source === undefined) throw new Error(`missing SQLite boundary source ${file}`);
  const issues: string[] = [];
  function rawType(type: ts.Type, location: ts.Node, seen = new Set<ts.Type>(), activeSymbols = new Set<ts.Symbol>()): boolean {
    if (seen.has(type)) return false;
    seen.add(type);
    const symbol = type.getSymbol();
    if (symbol?.name === "DatabaseSync" || type.aliasSymbol?.name === "DatabaseSync") return true;
    if (type.isUnionOrIntersection()) return type.types.some(member => rawType(member, location, seen, activeSymbols));
    if (type.aliasTypeArguments?.some(argument => rawType(argument, location, seen, activeSymbols))) return true;
    if ((type.flags & ts.TypeFlags.TypeParameter) !== 0) {
      const constraint = checker.getBaseConstraintOfType(type);
      return constraint !== undefined && rawType(constraint, location, seen, activeSymbols);
    }
    if ((type.flags & ts.TypeFlags.Conditional) !== 0) {
      const { trueType, falseType } = (type as ts.ConditionalType).root.node;
      return [trueType, falseType].some(branch => rawType(checker.getTypeFromTypeNode(branch), branch, seen, activeSymbols));
    }
    if ((type.flags & ts.TypeFlags.IndexedAccess) !== 0) {
      return rawType((type as ts.IndexedAccessType).objectType, location, seen, activeSymbols);
    }
    if ((type.flags & ts.TypeFlags.Object) === 0) return false;
    if (((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Mapped) !== 0) {
      for (const declaration of symbol?.declarations ?? []) {
        const mapped = ts.isMappedTypeNode(declaration) ? declaration
          : ts.isTypeAliasDeclaration(declaration) && ts.isMappedTypeNode(declaration.type) ? declaration.type : undefined;
        if (mapped?.type !== undefined && rawType(checker.getTypeFromTypeNode(mapped.type), mapped.type, seen, activeSymbols)) return true;
      }
    }
    // Check each concrete payload, then visit the generic declaration instead of fluent wrapper permutations.
    if (((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0) {
      const reference = type as ts.TypeReference;
      if (checker.getTypeArguments(reference).some(argument => rawType(argument, location, seen, activeSymbols))) return true;
      if (reference.target !== type) return rawType(reference.target, location, seen, activeSymbols);
    }
    if (symbol !== undefined && (activeSymbols.has(symbol)
      || symbol.declarations?.every(declaration => /\/typescript\/lib\/lib\.[^/]+\.d\.ts$/u.test(declaration.getSourceFile().fileName.replaceAll("\\", "/"))) === true)) return false;
    if (symbol !== undefined) activeSymbols.add(symbol);
    try {
      for (const signature of type.getCallSignatures()) {
        if (rawType(signature.getReturnType(), location, seen, activeSymbols)
          || signature.parameters.some(parameter => rawType(checker.getTypeOfSymbolAtLocation(parameter, location), location, seen, activeSymbols))) return true;
      }
      return type.getProperties().some(property => {
        if (property.declarations?.some(declaration => ts.isClassDeclaration(declaration.parent) && isPrivateMember(declaration as ts.ClassElement)) === true) return false;
        return rawType(checker.getTypeOfSymbolAtLocation(property, location), location, seen, activeSymbols);
      });
    } finally { if (symbol !== undefined) activeSymbols.delete(symbol); }
  }
  function returnedRaw(node: ts.Node): boolean {
    if (ts.isReturnStatement(node) && node.expression !== undefined) {
      let expression = node.expression;
      while (ts.isAsExpression(expression) || ts.isTypeAssertionExpression(expression) || ts.isParenthesizedExpression(expression)) expression = expression.expression;
      if (rawType(checker.getTypeAtLocation(expression), expression)) return true;
    }
    return ts.forEachChild(node, returnedRaw) === true;
  }
  for (const statement of source.statements) {
    if (!ts.isClassDeclaration(statement) || statement.name?.text !== "AuthorityDatabase") continue;
    for (const member of statement.members) {
      if (isPrivateMember(member)) continue;
      const name = member.name?.getText(source) ?? "constructor";
      if (ts.isConstructorDeclaration(member)) {
        if (member.parameters.some(parameter => rawType(checker.getTypeAtLocation(parameter), parameter))) issues.push(`${name}: raw SQLite parameter`);
      } else if (rawType(checker.getTypeAtLocation(member), member) || returnedRaw(member)) issues.push(`${name}: public SQLite handle escapes`);
    }
  }
  return issues;
}

describe("SQLite authority boundary", () => {
  it("binds dashboard log reads to the profile log files", () => {
    const source = (path: string) => readFileSync(join(REPO_ROOT, "src/backend", path), "utf8");
    const detail = source("runs/queries/run-detail/read-lane.ts");
    assert.match(detail, /const timeline = context\.logs\.timeline\(\)/u);
    assert.match(detail, /const logsPosition = timeline\.highWaterMark\(\);\s*resources\.update\(facts, logsPosition\)/u);
    assert.match(detail, /return \{ detail, logs, logsPosition, sections \}/u);
    assert.doesNotMatch(detail, /context\.(history|native)\.authority\.timelineEvents/u);
    const compose = source("app/composition/dashboard/run-detail.ts");
    assert.match(compose, /page: log\.page, highWaterMark: log\.highWaterMark, withReadSnapshot: log\.withReadSnapshot/u);
    assert.match(source("storage/sqlite/dashboard-background-read-worker.ts"), /if \(request\.readLogFiles === true\) \{\s*const timeline = context\.logs\.timeline\(\)/u);
    assert.match(source("app/composition/dashboard/activity.ts"), /priority: "background"[\s\S]+timing = readLogTiming \? logs\.timeline\(\)/u);
    assert.match(source("app/composition/dashboard/dashboard-wiring.ts"), /composeActivity\(\{[^}]+readLogTiming: true/u);
    assert.doesNotMatch(source("runs/queries/activity-timing.ts"), /\.authority\.|state\.db/u);
    assert.match(source("app/composition/explain-compose.ts"), /readDashboardLogPage\(reader,/u);
    assert.doesNotMatch(source("app/composition/explain-compose.ts"), /\.debug(?:Page|HighWaterMark)\(/u);
  });

  it("keeps node:sqlite and DatabaseSync private to the adapter implementation", () => {
    const sourceFiles = gitVisibleFiles(["src"]).filter((path) => path.endsWith(".ts") || path.endsWith(".tsx"));
    const nodeSqliteImports: string[] = [];
    const databaseSyncIdentifiers: string[] = [];
    for (const path of sourceFiles) {
      const source = readFileSync(join(REPO_ROOT, path), "utf8");
      if (/from\s+["']node:sqlite["']/.test(source)) nodeSqliteImports.push(path);
      if (/\bDatabaseSync\b/.test(source)) databaseSyncIdentifiers.push(path);
    }
    assert.deepEqual(nodeSqliteImports.sort(), [...PRIVATE_SQLITE_ADAPTERS].sort());
    assert.deepEqual(databaseSyncIdentifiers.sort(), [...PRIVATE_SQLITE_ADAPTERS].sort());
  });

  it("exports repositories and inspections without a raw connection or SQL escape hatch", () => {
    const entrypoint = readFileSync(join(REPO_ROOT, "src/backend/storage/sqlite/index.ts"), "utf8");
    assert.doesNotMatch(entrypoint, /node:sqlite|DatabaseSync|\b(exec|prepare|connection|rawDatabase)\b/);

    const adapterText = readFileSync(join(REPO_ROOT, ADAPTER_PATH), "utf8");
    const source = ts.createSourceFile(ADAPTER_PATH, adapterText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const authorityClass = source.statements.find(
      (statement): statement is ts.ClassDeclaration => ts.isClassDeclaration(statement)
        && statement.name?.text === "AuthorityDatabase",
    );
    assert.ok(authorityClass, "AuthorityDatabase class must exist");
    assert.deepEqual(publicSqliteLeaks(join(REPO_ROOT, ADAPTER_PATH)), []);

    const publicEscapeHatches = authorityClass.members
      .filter((member) => !isPrivateMember(member))
      .map((member) => member.name)
      .filter((name): name is ts.Identifier => name !== undefined && ts.isIdentifier(name))
      .map(({ text }) => text)
      .filter((name) => ["database", "connection", "exec", "prepare", "query", "raw"].includes(name));
    assert.deepEqual(publicEscapeHatches, []);
  });
});

it("allows closed results from private local SQLite use and rejects direct, aliased, field, getter and nested handles", () => {
  const root = resolve(tmpdir(), `hrauto-sqlite-api-${String(process.pid)}-${String(Date.now())}`);
  const file = join(root, "boundary.ts");
  const header = 'declare class DatabaseSync { close(): void; } export class AuthorityDatabase {';
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, header + ' classify(): "prestate" | "committed" { const database = new DatabaseSync(); try { return "prestate"; } finally { database.close(); } } }');
    assert.deepEqual(publicSqliteLeaks(file), []);
    for (const body of [
      'open() { const connection = new DatabaseSync(); return Promise.resolve({ wrapped: new Map([["raw", connection]]) }); }',
      'open() { const connection = new DatabaseSync(); const cycle: { next?: typeof cycle; raw: DatabaseSync } = { raw: connection }; cycle.next = cycle; return cycle; }',
      'open() { return new DatabaseSync(); }',
      'open() { const connection = new DatabaseSync(); const alias = connection; return alias; }',
      'readonly connection = new DatabaseSync();',
      '#connection = new DatabaseSync(); get value() { return this.#connection; }',
      'open() { const connection = new DatabaseSync(); return { nested: [connection] }; }',
      'open(connection: DatabaseSync) { return "prestate"; }',
      'open() { const connection = new DatabaseSync(); return connection as any; }',
    ]) {
      writeFileSync(file, header + body + '}');
      assert.ok(publicSqliteLeaks(file).length > 0, body);
    }
    for (const body of [
      'open<T>(): T extends string ? { raw: DatabaseSync } : string { throw new Error("fixture"); }',
      'open() { class Holder<T> { readonly value?: T; readonly raw = new DatabaseSync(); } return new Holder<string>(); }',
      'open() { class Holder<T> { value!: { [K in keyof T]: DatabaseSync }; } return new Holder<{ safe: string }>(); }',
      'open() { type Fields<T> = { [K in keyof T]: DatabaseSync }; class Holder<T> { value!: Fields<T>; } return new Holder<{ safe: string }>(); }',
      'open() { class Holder<T> { value!: { [K in keyof T]: K extends string ? DatabaseSync : never }[keyof T]; } return new Holder<{ safe: string }>(); }',
      'open<T extends { nested: DatabaseSync }>(input: T) { return Promise.resolve(new Map([["raw", input]])); }',
    ]) {
      writeFileSync(file, header + body + '}');
      assert.ok(publicSqliteLeaks(file).length > 0, body);
    }
    writeFileSync(file, header + 'open() { class Holder<T> { value!: { [K in keyof T]: T[K] }; } return new Holder<{ safe: string }>(); } }');
    assert.deepEqual(publicSqliteLeaks(file), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
