import ts from "typescript";
import { DELEGATION_AUDIT_READS, refusalPredicates, type DelegationAuditRead } from "../fixtures/command-audit-read-proofs.js";
import { admitsCanonicalCommandScope, type readCommandScopeSources } from "./control-command-single-path-scope.js";
import { compactSource, importsName, isProofExpression, nearestSourceNode, sourceNodes } from "./control-command-source-nodes.js";

export const RECEIPT_QUERIES: readonly string[] = ["src/backend/runs/queries/intake-command-result.ts", "src/backend/runs/queries/resume-command-result.ts",
  "src/backend/runs/queries/start-command-result.ts", "src/backend/runs/queries/worker-command-result.ts"];
function withoutIntakeCommandReceiptRead(content: string): string {
  const source = ts.createSourceFile("candidate.ts", content, ts.ScriptTarget.Latest, true);
  const auditUses: ts.PropertyAccessExpression[] = [];
  let admitted: ts.PropertyAccessExpression | undefined;
  for (const node of sourceNodes(source)) {
    if (ts.isIdentifier(node) && node.text === "commandAudits" && ts.isPropertyAccessExpression(node.parent)
      && node.parent.name === node) auditUses.push(node.parent);
    const receipt = snapshotReceiptRead(node, source);
    if (receipt !== undefined) admitted = receipt;
  }
  if (auditUses.length !== 1 || admitted !== auditUses[0]) return content;
  const start = admitted.name.getStart(source);
  return content.slice(0, start) + "receiptReads" + content.slice(admitted.name.end);
}
function snapshotReceiptRead(node: ts.Node, source: ts.SourceFile): ts.PropertyAccessExpression | undefined {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)
    || !ts.isPropertyAccessExpression(node.expression.expression) || node.expression.getText(source) !== "database.authority.commandAudits.findByCommand"
    || node.arguments.length !== 1 || node.arguments[0].getText(source) !== "id") return undefined;
  const callback = nearestSourceNode(node.parent, ts.isArrowFunction);
  if (callback === undefined || !ts.isCallExpression(callback.parent)
    || callback.parent.expression.getText(source) !== "database.withAuthorityReadSnapshot"
    || callback.parent.arguments.length !== 1 || callback.parent.arguments[0] !== callback) return undefined;
  return node.expression.expression;
}

function repositoriesImportPath(path: string): string {
  if (path === "src/backend/runs/workbook-audit.ts") return "../storage/sqlite/authority-repositories.js";
  const runOwners = ["src/backend/runs/lifecycle/delegation-admission.ts", "src/backend/runs/lifecycle/ocr-review-authority.ts",
    "src/backend/runs/commands/ocr-source-service.ts"];
  return runOwners.includes(path) ? "../../storage/sqlite/authority-repositories.js" : "./authority-repositories.js";
}

function refusalValue(expression: ts.Expression): ts.Expression {
  return ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression) || ts.isParenthesizedExpression(expression)
    ? refusalValue(expression.expression) : expression;
}

function refusesAuthority(node: ts.Node): boolean {
  if (ts.isThrowStatement(node)) return true;
  const returned = ts.isReturnStatement(node) ? node.expression : undefined;
  if (returned === undefined) return false;
  if (returned.kind === ts.SyntaxKind.FalseKeyword) return true;
  return ts.isObjectLiteralExpression(returned) && returned.properties.some(property => {
    if (!ts.isPropertyAssignment(property) || property.name.getText() !== "state") return false;
    const value = refusalValue(property.initializer);
    return ts.isStringLiteral(value) && value.text === "unavailable";
  });
}

function refusalGuards(owner: ts.Block): Set<string> {
  return new Set(sourceNodes(owner).filter(ts.isIfStatement)
    .filter(node => sourceNodes(node.thenStatement).some(refusesAuthority))
    .flatMap(node => sourceNodes(node.expression).filter(isProofExpression))
    .map(compactSource));
}

function orderedWorkbookProof(owner: ts.Block, spec: DelegationAuditRead): boolean {
  if (spec.ordered === undefined) return true;
  const batch = spec.owner === "batchReferenceSelections";
  const names = batch ? ["checkScope", "checkSource", "checkTarget", "checkSelection"] : ["checkGate", "checkCommand", "checkEvent"];
  const refusal = 'thrownewWorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");';
  const end = batch
    ? 'if(audit.result.commandId!==event.commandId)' + refusal + 'selections.set(event.key,{candidate,record});'
    : 'if(audit.result.commandId!==gate.commandId)' + refusal + 'return{native:referenceNative(run,recorded)};';
  const expected = spec.ordered.reduceRight((tail, predicate, index) =>
    `const${names[index]}=()=>{if(${predicate})${refusal}${tail}};${batch ? "" : "return"}${names[index]}();`, end);
  const loop = owner.statements.find(ts.isForOfStatement);
  const block = batch ? loop?.statement : owner;
  return block !== undefined && ts.isBlock(block) && block.statements.slice(-2).map(compactSource).join("") === expected;
}

function matchesProofs(owner: ts.Block, spec: DelegationAuditRead): boolean {
  const guards = refusalGuards(owner), calls = new Set<string>(), bindings = new Map<string, string>();
  for (const node of sourceNodes(owner)) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      bindings.set(node.name.text, compactSource(node.initializer));
    }
    if (ts.isCallExpression(node)) calls.add(compactSource(node));
  }
  return orderedWorkbookProof(owner, spec) && refusalPredicates(spec).every(proof => guards.has(proof)) && (spec.calls?.every(proof => calls.has(proof)) ?? true)
    && Object.entries(spec.bindings ?? {}).every(([name, value]) => bindings.get(name) === value);
}

function hasScopeCustody(body: ts.Block): boolean {
  const installed = body.statements.some(statement => ts.isExpressionStatement(statement)
    && compactSource(statement) === "activeRunCommand={repositories,request:canonicalJsonStringify(request)};");
  const guarded = body.statements.filter(ts.isTryStatement);
  return installed && guarded.length === 1 && guarded[0].finallyBlock !== undefined
    && compactSource(guarded[0].finallyBlock) === "{activeRunCommand=undefined;}"
    && guarded[0].tryBlock.statements.length === 3
    && compactSource(guarded[0].tryBlock.statements[0]) === "constresult=work();"
    && ts.isReturnStatement(guarded[0].tryBlock.statements[2])
    && compactSource(guarded[0].tryBlock.statements[2]) === "returnresult;";
}

function hasDelegationTransaction(source: ts.SourceFile, owner: ts.FunctionDeclaration, call: ts.CallExpression): boolean {
  if (owner.parameters[0]?.name.getText(source) !== "dependencies" || owner.parameters[0].type?.getText(source) !== "RunRecordServiceDependencies"
    || !importsName(source, "./run-record-service.js", "RunRecordServiceDependencies")) return false;
  for (let callback: ts.Node | undefined = call.parent; callback !== undefined; callback = callback.parent) {
    if (ts.isArrowFunction(callback) && ts.isCallExpression(callback.parent)
      && compactSource(callback.parent.expression) === "dependencies.database.withAuthorityTransaction") {
      return callback.parameters[0]?.name.getText(source) === "repositories";
    }
  }
  return false;
}

function exactAuditLookup(use: ts.PropertyAccessExpression, id: string): ts.CallExpression | undefined {
  const method = use.parent, call = method.parent;
  if (compactSource(use.expression) !== "repositories" || !ts.isPropertyAccessExpression(method) || method.name.text !== "findByCommand"
    || !ts.isCallExpression(call) || call.expression !== method || call.arguments.length !== 1 || compactSource(call.arguments[0]) !== id) return undefined;
  return call;
}

function proofBoundRead(source: ts.SourceFile, uses: readonly ts.PropertyAccessExpression[], spec: DelegationAuditRead): ts.PropertyAccessExpression | undefined {
  const owner = source.statements.filter(ts.isFunctionDeclaration).find(fn => fn.name?.text === spec.owner);
  if (owner?.body === undefined) return undefined;
  if (spec.owner !== "admitDelegation" && (owner.parameters[0]?.name.getText(source) !== "repositories"
    || owner.parameters[0].type?.getText(source) !== "AuthorityRepositories")) return undefined;
  const candidates = uses.filter(use => nearestSourceNode(use.parent, ts.isFunctionDeclaration) === owner);
  if (candidates.length !== 1) return undefined;
  const [use] = candidates;
  const call = exactAuditLookup(use, spec.id);
  if (call === undefined) return undefined;
  if (!matchesProofs(owner.body, spec)) return undefined;
  if (spec.owner === "withCanonicalRunCommandScope" && !hasScopeCustody(owner.body)) return undefined;
  if (spec.owner === "admitDelegation" && !hasDelegationTransaction(source, owner, call)) return undefined;
  return use;
}

function hasPrivateOcrReceiptRead(source: ts.SourceFile): boolean {
  const owner = source.statements.filter(ts.isFunctionDeclaration).find(node => node.name?.text === "readOcrCommandResult");
  if (owner === undefined || ts.getModifiers(owner)?.some(node => node.kind === ts.SyntaxKind.ExportKeyword) === true) return false;
  const references = sourceNodes(source).filter(ts.isIdentifier).filter(node => node.text === "readOcrCommandResult" && node !== owner.name);
  if (references.length !== 1 || !ts.isCallExpression(references[0].parent) || references[0].parent.expression !== references[0]) return false;
  const call = references[0].parent;
  const statement = call.parent, callback = statement.parent;
  return ts.isReturnStatement(statement) && ts.isBlock(callback) && ts.isArrowFunction(callback.parent)
    && ts.isCallExpression(callback.parent.parent) && compactSource(callback.parent.parent.expression) === "input.database.withAuthorityReadSnapshot"
    && compactSource(callback) === "{input.assertCurrent();returnreadOcrCommandResult(input.database.authority,input.reader,runId,commandId);}";
}

function withoutDelegationAuditReads(content: string, path: string, commandSources: ReturnType<typeof readCommandScopeSources>): string {
  const specs = DELEGATION_AUDIT_READS[path];
  if (specs === undefined) return content;
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
  if (!importsName(source, repositoriesImportPath(path), "AuthorityRepositories")) return content;
  const uses = sourceNodes(source).filter(ts.isPropertyAccessExpression).filter(node => node.name.text === "commandAudits");
  if (uses.length !== specs.length) return content;
  const admitted: ts.PropertyAccessExpression[] = [];
  for (const spec of specs) {
    const use = proofBoundRead(source, uses, spec);
    if (use === undefined) return content;
    admitted.push(use);
  }
  if (path.endsWith("/command-record-row.ts") && !admitsCanonicalCommandScope(commandSources)) return content;
  if (path === "src/backend/runs/commands/ocr-source-service.ts" && !hasPrivateOcrReceiptRead(source)) return content;
  for (const use of admitted.sort((left, right) => right.name.getStart(source) - left.name.getStart(source))) {
    content = content.slice(0, use.name.getStart(source)) + "receiptReads" + content.slice(use.name.end);
  }
  return content;
}

export function withoutCommandAuditReads(content: string, path: string, commandSources: ReturnType<typeof readCommandScopeSources>): string {
  return RECEIPT_QUERIES.includes(path)
    ? withoutIntakeCommandReceiptRead(content)
    : withoutDelegationAuditReads(content, path, commandSources);
}
