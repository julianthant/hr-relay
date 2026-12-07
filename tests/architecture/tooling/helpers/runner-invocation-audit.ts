import ts from "typescript";
import { RUNNERS, traceRunnerBindings, type RunnerName } from "./runner-binding-origins.js";
import { auditBootstrap, auditBootstrapWrapper, BOOTSTRAP } from "./runner-bootstrap-audit.js";
import { importModule, normalized, sourceFile, walkSource, type RunnerSource } from "./runner-source-ast.js";

type RunnerBindings = ReturnType<typeof traceRunnerBindings>;

interface RunnerReference {
  readonly runner: RunnerName;
  readonly node: ts.CallExpression;
}

interface RunnerCalls {
  readonly invocations: RunnerReference[];
  readonly dynamicImports: RunnerReference[];
  readonly unresolvedDynamicImports: ts.CallExpression[];
}

function recordDynamicImport(
  node: ts.CallExpression,
  source: ts.SourceFile,
  staticSpecifier: RunnerBindings["staticSpecifier"],
  calls: RunnerCalls,
): void {
  const path = source.fileName;
  const [specifier] = node.arguments;
  const module = importModule(node, path, staticSpecifier);
  const generationImport = path === "scripts/dev/relay-start.ts"
    && /^pathToFileURL\(join\(generation, (?:"app", )?"relay\.js"\)\)\.href$/u.test(specifier?.getText(source) ?? "");
  if ((specifier === undefined || staticSpecifier(specifier) === undefined) && !generationImport) {
    calls.unresolvedDynamicImports.push(node);
    return;
  }
  if (module === undefined) return;
  for (const runner of RUNNERS) {
    if (runner.module === module) calls.dynamicImports.push({ runner: runner.exportName, node });
  }
}

function findRunnerCalls(source: ts.SourceFile, bindings: RunnerBindings): RunnerCalls {
  const calls: RunnerCalls = { invocations: [], dynamicImports: [], unresolvedDynamicImports: [] };
  walkSource(source, (node) => {
    if (!ts.isCallExpression(node)) return;
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      recordDynamicImport(node, source, bindings.staticSpecifier, calls);
      return;
    }
    for (const origin of bindings.expressionOrigins(node.expression)) {
      const runner = RUNNERS.find(({ exportName }) => origin === `runner:${exportName}`);
      if (runner !== undefined) calls.invocations.push({ runner: runner.exportName, node });
    }
  });
  return calls;
}

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function auditOutsideBootstrap(
  source: ts.SourceFile,
  bindings: RunnerBindings,
  calls: RunnerCalls,
  violations: string[],
): void {
  const { fileName: path } = source;
  for (const node of [...bindings.runnerImports, ...bindings.reexports, ...calls.dynamicImports.map(({ node }) => node)]) {
    violations.push(`${path}:${String(lineOf(source, node))}: admitted runner is reachable outside ${BOOTSTRAP}`);
  }
  for (const invocation of calls.invocations) {
    violations.push(`${path}:${String(lineOf(source, invocation.node))}: ${invocation.runner} is invoked outside ${BOOTSTRAP}`);
  }
}

export function auditSoleRunnerInvocation(sources: readonly RunnerSource[]): readonly string[] {
  const violations: string[] = [];
  for (const input of sources) {
    const path = normalized(input.path);
    const source = sourceFile({ ...input, path });
    const bindings = traceRunnerBindings(source, path);
    const calls = findRunnerCalls(source, bindings);
    auditBootstrapWrapper(source, path, violations);
    for (const node of calls.unresolvedDynamicImports) {
      violations.push(
        `${path}:${String(lineOf(source, node))}: dynamic import specifier is unresolved; production import paths must resolve statically`,
      );
    }
    if (path === BOOTSTRAP) {
      auditBootstrap(source, calls, bindings.expressionOrigins, violations);
    } else {
      auditOutsideBootstrap(source, bindings, calls, violations);
    }
  }
  return violations;
}
