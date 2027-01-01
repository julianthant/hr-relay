import { createGuardProgram } from "../../support/helpers/caching-compiler-host.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT, repoRelative } from "../support/helpers/guard-files.js";

const MUTATORS = new Set([
  "enqueue", "claimNext", "claimEligible", "renewClaim", "transition", "resume", "requeue",
  "requestCancellation", "advanceRevision", "bumpPriority", "updatePresentation",
  "injectCheckpointPatches", "delete", "terminalizeFailure", "terminalizeSuccess",
]);

function ancestor(node: ts.Node, predicate: (candidate: ts.Node) => boolean): boolean {
  for (let current: ts.Node | undefined = node; current !== undefined; current = current.parent) {
    if (predicate(current)) return true;
  }
  return false;
}

function repositoryMutator(declaration: ts.Declaration | undefined): boolean {
  if (declaration === undefined) return false;
  const file = repoRelative(declaration.getSourceFile().fileName);
  if (file === "src/backend/storage/sqlite/authority-repositories.ts" && ts.isMethodSignature(declaration)) {
    return MUTATORS.has(declaration.name.getText())
      && ancestor(declaration, node => ts.isTypeAliasDeclaration(node) && node.name.text === "RunRepository");
  }
  if (file !== "src/backend/storage/sqlite/authority-database/execution-binding.ts") return false;
  const property = ts.isPropertyAssignment(declaration) ? declaration
    : ts.isArrowFunction(declaration) && ts.isPropertyAssignment(declaration.parent) ? declaration.parent : undefined;
  return property !== undefined && ["terminalizeFailure", "terminalizeSuccess"].includes(property.name.getText())
    && ancestor(property, node => ts.isFunctionDeclaration(node) && node.name?.text === "bindRunLifecycle");
}

function ownsMutation(file: string, node: ts.Node): boolean {
  if (file === "src/backend/runs/lifecycle/run-record-service.ts" && ts.isClassDeclaration(node)
    && node.name?.text === "RunRecordService") return true;

  if (file === "src/backend/runtime/writes/write-recovery.ts"
    && ((ts.isMethodDeclaration(node) && node.name.getText() === "resolveAbsent")
      || (ts.isIfStatement(node) && node.expression.getText() === 'evaluation.state === "safe-to-retry"'))) return true;
  return false;
}

function audit(extraSource?: string): readonly string[] {
  const roots = gitVisibleFiles(["src/backend/runtime", "src/backend/runs"])
    .filter((file) => file.endsWith(".ts") && !["src/backend/runs/commands/command-kernel.ts", "src/backend/runs/lifecycle/run-fan-out.ts"].includes(file));
  roots.push("src/backend/app/composition/dashboard/write-safety.ts");
  const fixture = resolve(REPO_ROOT, "src/backend/runtime/worker-mutator-proof.ts");
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, skipLibCheck: true };
  const program = createGuardProgram([...roots.map((file) => resolve(REPO_ROOT, file)),
    ...(extraSource === undefined ? [] : [fixture])], options,
    extraSource === undefined ? undefined : new Map([[fixture, extraSource]]));
  const checker = program.getTypeChecker();
  const violations: string[] = [];
  let visited = 0;
  for (const file of [...roots, ...(extraSource === undefined ? [] : [repoRelative(fixture)])]) {
    const source = program.getSourceFile(resolve(REPO_ROOT, file));
    assert.ok(source, `guard source missing: ${file}`);
    const visit = (node: ts.Node): void => {
      if (ownsMutation(file, node)) return;
      if (file === "src/backend/app/composition/dashboard/write-safety.ts") {
        if (!ancestor(node, (parent) => ts.isCallExpression(parent)
          && parent.expression.getText() === "createWriteResolutionExecutor")) {
          ts.forEachChild(node, visit);
          return;
        }
      }
      visited++;
      const declarations = ts.isPropertyAccessExpression(node)
        ? checker.getSymbolAtLocation(node.name)?.declarations : undefined;
      const signature = ts.isCallExpression(node) ? checker.getResolvedSignature(node)?.declaration : undefined;
      if (repositoryMutator(signature) || declarations?.some(repositoryMutator)) {
        violations.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.getText().slice(0, 100)}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.ok(visited > 0 && roots.includes("src/backend/runtime/writes/write-sequencer.ts") && roots.includes("src/backend/runtime/writes/write-recovery.ts"));
  return violations;
}

describe("worker-loop-writes-only-through-the-service", () => {
  it("rejects direct lifecycle access throughout the worker and shared continuation seam", () => {
    assert.deepEqual(audit(), []);
  });

  it("detects a relocated helper and aliased repository mutators", () => {
    const violations = audit(`
      import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
      import type { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
      export function relocated(repositories: AuthorityRepositories, database: AuthorityDatabase) {
        repositories.runs.transition({});
        const resume = repositories.runs.resume;
        resume({});
        database.runLifecycle.terminalizeSuccess({});
      }
    `);
    assert.ok(violations.some((entry) => entry.includes("repositories.runs.transition")));
    assert.ok(violations.some((entry) => entry.includes("resume({})")));
    assert.ok(violations.some((entry) => entry.includes("database.runLifecycle.terminalizeSuccess")));
  });

  it("keeps the worker capability closed to eight mutations and two execution reads", () => {
    const source = readFileSync(resolve(REPO_ROOT, "src/backend/runs/lifecycle/run-record-service.ts"), "utf8");
    const port = source.slice(source.indexOf("export type WorkerRunLifecyclePort"), source.indexOf("export interface RunContinuationPort"));
    assert.deepEqual([...port.matchAll(/"([a-zA-Z]+)"/gu)].map((match) => match[1]).sort(),
      ["claimNext", "renewClaim", "workerTransition", "acknowledgePause", "terminalize", "requeue", "admitDelegation", "stopBeforeWrite", "assertCurrentExecution", "delegationRetryExecution"].sort());
  });
});
