import ts from "typescript";
import { RUNNERS, type RunnerName, type traceRunnerBindings } from "./runner-binding-origins.js";
import { resolvedModule, walkSource } from "./runner-source-ast.js";

export const BOOTSTRAP = "src/backend/app/bootstrap/secure-env-bootstrap.ts";
const BOOTSTRAP_WRAPPER = "scripts/dev/secure-env-bootstrap.ts";

interface RunnerReference {
  readonly runner: RunnerName;
  readonly node: ts.Node;
}

interface RunnerReferences {
  readonly dynamicImports: readonly RunnerReference[];
  readonly invocations: readonly RunnerReference[];
}

type ExpressionOrigins = ReturnType<typeof traceRunnerBindings>["expressionOrigins"];
type Compact = (node: ts.Node) => string;

export function auditBootstrapWrapper(source: ts.SourceFile, path: string, violations: string[]): void {
  if (path === BOOTSTRAP_WRAPPER) {
    const compact = ts.createPrinter({ removeComments: true }).printFile(source).replace(/\s+/gu, "");
    const expected = 'import{isBackendEntrypoint}from"../../src/backend/app/host/backend-entry.js";exportasyncfunctionrunSecureEnvironmentEntrypoint(args:readonlystring[]=process.argv.slice(2)):Promise<void>{const{captureBuildId}=awaitimport("../../src/backend/runtime/build-id.js");captureBuildId();const{runSecureEnvironmentBootstrap}=awaitimport("../../src/backend/app/bootstrap/secure-env-bootstrap.js");awaitrunSecureEnvironmentBootstrap(args);}if(isBackendEntrypoint(import.meta.url)){awaitrunSecureEnvironmentEntrypoint();}';
    if (compact !== expected) violations.push(`${path}: bootstrap dispatcher must retain the guarded ordinary bootstrap invocation`);
  }
}

function isAdmissionBinding(origins: ReturnType<ExpressionOrigins>): boolean {
  return origins.has("admission") || origins.has("runtime-admission");
}

function collectAdmissions(
  source: ts.SourceFile,
  path: string,
  expressionOrigins: ExpressionOrigins,
  violations: string[],
) {
  const admissionCalls: ts.CallExpression[] = [];
  const runtimeAdmissionCalls: ts.CallExpression[] = [];
  walkSource(source, (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      && isAdmissionBinding(expressionOrigins(node.left))) violations.push(`${path}: canonical admission binding cannot be reassigned`);
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && isAdmissionBinding(expressionOrigins(node.name))) violations.push(`${path}: canonical admission binding cannot be shadowed`);
    if (!ts.isCallExpression(node)) return;
    if (expressionOrigins(node.expression).has("admission")) admissionCalls.push(node);
    if (expressionOrigins(node.expression).has("runtime-admission")) runtimeAdmissionCalls.push(node);
  });

  return { admissionCalls, runtimeAdmissionCalls };
}

function hasCanonicalTopology(source: ts.SourceFile, compact: Compact): boolean {
  let keyRefusal = 0;
  let mainAdmission = 0;
  walkSource(source, (node) => {
    if (ts.isIfStatement(node) && ts.isBlock(node.parent) && ts.isTryStatement(node.parent.parent) && compact(node.expression) === '!bootDiagnostics&&!(entrypoint==="cli"&&(entrypointArgs[0]==="storage"||entrypointArgs[0]==="test-data"))'
      && compact(node.thenStatement) === '{(dependencies.assertEnvironment??(()=>assertNoMigratedEnvironmentKeys()))();}' && node.elseStatement === undefined) keyRefusal += 1;
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "admission" && node.initializer !== undefined
      && compact(node.initializer) === 'await(dependencies.acquireAdmission??((requested)=>entrypoint==="cli"&&entrypointArgs[0]==="worker"?RuntimeAdmission.issue.acquireWorker(workspace,workerLifetime()):bootDiagnostics?acquireExclusiveRuntimeAdmission(workspace,rootLifetime()):entrypoint==="cli"&&entrypointArgs[0]==="dashboard"?acquireDashboardEntrypointAdmission(profileBrowserClosure,workspace,requested,rootLifetime()):acquireEntrypointAdmission(workspace,requested,rootLifetime())))(mode,lifetime.lock)') mainAdmission += 1;
  });
  return keyRefusal === 1 && mainAdmission === 1;
}

function hasCanonicalSelector(source: ts.SourceFile, compact: Compact): boolean {
  const selector = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "secureEnvironmentEntrypoint");
  return selector !== undefined && ts.isFunctionDeclaration(selector) && selector.body?.statements.length === 2
    && ts.isIfStatement(selector.body.statements[0]) && compact(selector.body.statements[0].expression) === 'selector==="cli"||selector==="test-target-document-number"'
    && compact(selector.body.statements[0].thenStatement) === 'returnselector;' && selector.body.statements[0].elseStatement === undefined && ts.isThrowStatement(selector.body.statements[1]);
}

function auditRunnerOrder(
  source: ts.SourceFile,
  admission: ts.Node | undefined,
  references: RunnerReferences,
  violations: string[],
): void {
  const path = BOOTSTRAP;
  const { dynamicImports, invocations } = references;
  const admissionPosition = admission?.getStart(source);
  for (const runner of RUNNERS) {
    const imports = dynamicImports.filter((entry) => entry.runner === runner.exportName);
    const calls = invocations.filter((entry) => entry.runner === runner.exportName);
    if (imports.length !== 1 || calls.length !== 1) {
      violations.push(
        `${path}: ${runner.exportName} must have one canonical dynamic import and one direct invocation`,
      );
      continue;
    }
    const imported = imports[0];
    const called = calls[0];
    if (imported === undefined || called === undefined) {
      violations.push(`${path}: ${runner.exportName} canonical import/call lookup was inconsistent`);
      continue;
    }
    if (admissionPosition === undefined
      || admissionPosition >= imported.node.getStart(source)
      || admissionPosition >= called.node.getStart(source)) {
      violations.push(`${path}: environment admission must precede ${runner.exportName}`);
    }
  }
}

function hasExclusiveAdmissionImport(source: ts.SourceFile, path: string): boolean {
  return source.statements.some(statement => ts.isImportDeclaration(statement)
    && ts.isStringLiteral(statement.moduleSpecifier) && resolvedModule(path, statement.moduleSpecifier.text) === "src/backend/storage/admission/admission.ts"
    && statement.importClause?.namedBindings !== undefined && ts.isNamedImports(statement.importClause.namedBindings)
    && statement.importClause.namedBindings.elements.some(element => !element.isTypeOnly && element.name.text === "acquireExclusiveRuntimeAdmission" && element.propertyName === undefined));
}

export function auditBootstrap(
  source: ts.SourceFile,
  references: RunnerReferences,
  expressionOrigins: ExpressionOrigins,
  violations: string[],
): void {
  const path = BOOTSTRAP;
  const { invocations } = references;
  const { admissionCalls, runtimeAdmissionCalls } = collectAdmissions(source, path, expressionOrigins, violations);
  const compact = (node: ts.Node): string => ts.createPrinter({ removeComments: true }).printNode(ts.EmitHint.Unspecified, node, source).replace(/\s+/gu, "");
  const machineAdmissions = runtimeAdmissionCalls.filter(call => compact(call) === "acquireEntrypointAdmission(workspace,requested,rootLifetime())");
  const exclusiveAdmission = runtimeAdmissionCalls.filter(call => compact(call) === "acquireExclusiveRuntimeAdmission(workspace,rootLifetime())");
  const admittedCall = invocations.filter(call => call.runner === "runCli").find(call => compact(call.node) === 'runCli(admission,()=>{if(entrypointArgs[0]!=="dashboard"||dashboardOwnsAdmission)thrownewError("dashboardadmissionownershipunavailable");dashboardOwnsAdmission=true;},lifetime)');
  if (admissionCalls.length !== 1 || runtimeAdmissionCalls.length !== 2 || machineAdmissions.length !== 1 || exclusiveAdmission.length !== 1
    || !hasCanonicalTopology(source, compact) || !hasCanonicalSelector(source, compact) || admittedCall === undefined || !hasExclusiveAdmissionImport(source, path)) {
    violations.push(`${path}: secure environment bootstrap requires canonical key refusal, exact storage/test-data exemptions, strict selector and canonical runtime admission`);
  }
  auditRunnerOrder(source, admissionCalls[0], references, violations);
}
