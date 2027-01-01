import { dirname, resolve } from "node:path";
import ts from "typescript";
import { repoRelative, REPO_ROOT } from "../support/helpers/guard-files.js";
import { walkSource } from "./helpers/runner-source-ast.js";

export const FORBIDDEN_SHARED_IMPORTS: readonly RegExp[] = [
  /src\/backend\/storage\/configuration\/(?:credential-store|current-credential-document)\.js$/u,
  /secure-env-bootstrap/u,
  /^dotenv/u,
  /^playwright/u,
  /^node:sqlite$/u,
];

export const DEFERRED_CAPABILITIES = [
  { importer: "tests/support/helpers/predecessor-profile-credentials.ts", module: "src/backend/storage/configuration/current-credential-document.js", symbol: "authenticateDocument" },
  { importer: "tests/support/helpers/exclusive-session-leases.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/helpers/backend/storage-restore-world.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/helpers/backend/emergency-contact-retry-world.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/helpers/backend/emergency-contact-retry-world.ts", module: "node:sqlite", symbol: "backup" },
  { importer: "tests/support/helpers/credential-source-retention.ts", module: "src/backend/storage/configuration/credential-store.js", symbol: "createCredentialStore" },
  { importer: "tests/support/helpers/credential-source-retention.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: 'tests/support/helpers/backend/dashboard-port-world.ts', module: 'src/backend/storage/configuration/credential-store.js', symbol: 'createCredentialStore' },
  { importer: "tests/support/helpers/backend/dashboard-journey-process.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/helpers/credential-persistence-fixtures.ts", module: "src/backend/storage/configuration/credential-store.js", symbol: "createCredentialStore" },
  { importer: "tests/support/helpers/synthetic-database-admission.ts", module: "src/backend/storage/configuration/credential-store.js", symbol: "createCredentialStore" },
  { importer: "tests/support/fixtures/integration/separations-run-fixtures.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/fixtures/integration/settings-runtime-corruption-fixtures.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/helpers/integration/storage-recovery-fixture.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/helpers/admission-fixture.ts", module: "src/backend/storage/configuration/credential-store.js", symbol: "createCredentialStore" },
  { importer: "tests/support/helpers/synthetic-storage-admission.ts", module: "src/backend/storage/configuration/credential-store.js", symbol: "createCredentialStore" },
  { importer: "tests/support/helpers/backend/dashboard-harness.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/helpers/backend/settings-authority-world.ts", module: "src/backend/storage/configuration/credential-store.js", symbol: "createCredentialStore" },
  { importer: "tests/support/fixtures/preflight/corpus.ts", module: "playwright", symbol: "chromium" },
  { importer: "tests/support/helpers/backend/http-route-harness.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/helpers/assistant-m1-history-fixture.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/fixtures/storage/historical-recent-schema.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/fixtures/storage/historical-authority-archive.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/fixtures/storage/historical-run-schema.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/fixtures/storage/older-build-authority.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/fixtures/storage/historical-flat-profile-fixture.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/fixtures/storage/retained-historical-data.ts", module: "node:sqlite", symbol: "DatabaseSync" },
  { importer: "tests/support/fixtures/storage/historical-incomplete-profile-fixture.ts", module: "src/backend/storage/configuration/current-credential-document.js", symbol: "authenticateDocument" },
  { importer: "tests/support/fixtures/storage/historical-incomplete-profile-fixture.ts", module: "node:sqlite", symbol: "DatabaseSync" },
] as const;

export function parseSource(path: string, text: string) {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}
export function ancestors(node: ts.Node): ts.Node[] {
  const found: ts.Node[] = [];
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) found.push(parent);
  return found;
}
export function insideDeferredBody(node: ts.Node): boolean {
  const parents = ancestors(node);
  const functions = parents.filter(ts.isFunctionLike);
  if (functions.length === 0) return false;
  return !functions.some((fn) => {
    const outer = ancestors(fn);
    return outer.some((parent) => ts.isCallExpression(parent) || ts.isNewExpression(parent))
      && !outer.some(ts.isFunctionLike);
  });
}

function launchSpy(node: ts.Identifier, source: ts.SourceFile): boolean {
  const call = node.parent;
  return ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression)
    && call.expression.expression.getText(source) === "vi" && call.expression.name.text === "spyOn"
    && call.arguments[0] === node && call.arguments.length === 2
    && ts.isStringLiteral(call.arguments[1]) && ["launch", "launchPersistentContext"].includes(call.arguments[1].text);
}

function checkOwners(source: ts.SourceFile, deferredOwners: Set<string>, failures: string[]) {
  const path = source.fileName;
  let previous: number;
  do {
    previous = deferredOwners.size;
    walkSource(source, node => {
      if (ts.isIdentifier(node) && deferredOwners.has(node.text)
        && !ancestors(node).some((parent) => ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent))
        && !(ts.isFunctionDeclaration(node.parent) && node.parent.name === node)
        && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)
        && !ancestors(node).some(ts.isTypeNode)) {
        if (!insideDeferredBody(node)) failures.push(`${path}: eager capability owner ${node.text}`);
        for (const parent of ancestors(node)) {
          if (ts.isFunctionDeclaration(parent) && parent.name !== undefined) deferredOwners.add(parent.name.text);
        }
      }
    });
  } while (deferredOwners.size !== previous);
}

function recordOwners(node: ts.Identifier, deferredOwners: Set<string>) {
  for (const parent of ancestors(node)) {
    if (ts.isFunctionDeclaration(parent) && parent.name !== undefined) deferredOwners.add(parent.name.text);
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) && parent.initializer !== undefined
      && (ts.isArrowFunction(parent.initializer) || ts.isFunctionExpression(parent.initializer))) deferredOwners.add(parent.name.text);
  }
}

function checkBinding(source: ts.SourceFile, binding: ts.ImportSpecifier, symbol: string, failures: string[]) {
  const path = source.fileName;
  const deferredOwners = new Set<string>();
  walkSource(source, node => {
    if (ts.isIdentifier(node) && node.text === binding.name.text && node !== binding.name && node !== binding.propertyName
      && !ancestors(node).some(ts.isTypeNode)) {
      if (!insideDeferredBody(node)) failures.push(`${path}: eager ${symbol}`);
      recordOwners(node, deferredOwners);
      if (symbol === "chromium" && !launchSpy(node, source)) {
        failures.push(`${path}: chromium must only install launch refusal spies`);
      }
    }
  });
  checkOwners(source, deferredOwners, failures);
}

function checkNamedImports(source: ts.SourceFile, clause: ts.ImportClause | undefined,
  allowed: readonly { symbol: string }[], failures: string[]) {
  const path = source.fileName;
  if (clause?.name !== undefined || clause?.namedBindings === undefined || !ts.isNamedImports(clause.namedBindings)) {
    failures.push(`${path}: capability must use exact named imports`); return;
  }
  for (const binding of clause.namedBindings.elements) {
    if (binding.isTypeOnly) continue;
    const symbol = binding.propertyName?.text ?? binding.name.text;
    if (!allowed.some((entry) => entry.symbol === symbol)) { failures.push(`${path}: unrecorded ${symbol}`); continue; }
    checkBinding(source, binding, symbol, failures);
  }
}

function allowsWildcard(path: string, resolved: string): boolean {
  return resolved === "node:sqlite" || (path === "tests/support/helpers/synthetic-storage-admission.ts"
    && resolved === "src/backend/storage/configuration/credential-store.js");
}

function checkDeclaration(source: ts.SourceFile, declaration: ts.Statement, failures: string[]) {
  const path = source.fileName;
  if (!(ts.isImportDeclaration(declaration) || ts.isExportDeclaration(declaration))
    || declaration.moduleSpecifier === undefined || !ts.isStringLiteral(declaration.moduleSpecifier)) return;
  const specifier = declaration.moduleSpecifier.text;
  const resolved = specifier.startsWith(".") ? repoRelative(resolve(REPO_ROOT, dirname(path), specifier)) : specifier;
  if (!FORBIDDEN_SHARED_IMPORTS.some((pattern) => pattern.test(resolved) || pattern.test(specifier))) return;
  if (ts.isExportDeclaration(declaration) ? declaration.isTypeOnly : declaration.importClause?.isTypeOnly) return;
  const allowed = DEFERRED_CAPABILITIES.filter((entry) => entry.importer === path && entry.module === resolved);
  if (allowed.length === 0) { failures.push(`${path} -> ${specifier}`); return; }
  if (ts.isExportDeclaration(declaration)) {
    if (declaration.exportClause !== undefined || !allowsWildcard(path, resolved)) {
      failures.push(`${path}: unrecorded capability reexport`);
    }
    return;
  }
  checkNamedImports(source, declaration.importClause, allowed, failures);
}

export function capabilityViolations(path: string, text: string): string[] {
  const source = parseSource(path, text);
  const failures: string[] = [];
  function rejectDynamicCapability(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0] !== undefined && ts.isStringLiteral(node.arguments[0])) {
      const specifier = node.arguments[0].text;
      const resolved = specifier.startsWith(".") ? repoRelative(resolve(REPO_ROOT, dirname(path), specifier)) : specifier;
      if (FORBIDDEN_SHARED_IMPORTS.some((pattern) => pattern.test(resolved) || pattern.test(specifier))) failures.push(`${path}: dynamic capability import`);
    }
    ts.forEachChild(node, rejectDynamicCapability);
  }
  rejectDynamicCapability(source);
  for (const declaration of source.statements) checkDeclaration(source, declaration, failures);
  return failures;
}
