import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "../../support/helpers/guard-files.js";
import { compactSource, importsName, nearestSourceNode, sourceNodes } from "./control-command-source-nodes.js";

export const KERNEL_PATH = "src/backend/runs/commands/command-kernel.ts";
export const WORKER_COMMANDS_PATH = "src/backend/runs/commands/worker-pool-commands.ts";
export const SETTINGS_COMMAND_PATH = "src/backend/runs/commands/settings-command.ts";
export const REPLAY_PATH = "src/backend/runs/commands/command-replay.ts";
export const RUN_LIFECYCLE_COMMANDS_PATH = "src/backend/runs/commands/run-lifecycle-commands.ts";
const STOP_CANCELS = 'constcancels=[...(run===undefined?[]:[journaledResetCancel(repositories,run,false)]),...workerPauseHeldRuns(repositories,member.workerId,"paused").map(held=>journaledResetCancel(repositories,held,true))];';
export function stopCancelsDeclaration(kernel: ts.SourceFile): ts.VariableStatement | undefined {
  const clauses = sourceNodes(kernel).filter(ts.isCaseClause).filter(node => node.expression.getText(kernel) === '"stop-worker"');
  const found = clauses.flatMap(clause => sourceNodes(clause).filter(ts.isVariableStatement)
    .filter(statement => statement.declarationList.declarations.some(declaration => declaration.name.getText(kernel) === "cancels")));
  return found.length === 1 ? found[0] : undefined;
}

function isStopHeldCancelAdmission(worker: ts.SourceFile): boolean {
  const declaration = stopCancelsDeclaration(worker);
  if (declaration === undefined || compactSource(declaration) !== STOP_CANCELS) return false;
  const callback = nearestSourceNode(declaration.parent, ts.isArrowFunction);
  if (callback === undefined || !ts.isCallExpression(callback.parent) || compactSource(callback.parent.expression) !== "transact"
    || callback.body !== declaration.parent) return false;
  const clause = nearestSourceNode(callback, ts.isCaseClause);
  if (clause === undefined) return false;
  const calls = sourceNodes(clause).filter(ts.isCallExpression);
  const journaled = calls.filter(call => compactSource(call.expression) === "journaledResetCancel");
  const scopedOrBare = calls.filter(call => ["executeCancel", "withCanonicalRunCommandScope"].includes(compactSource(call.expression)));
  let owner: ts.Node | undefined = scopedOrBare[0];
  while (owner !== undefined && !(ts.isVariableDeclaration(owner) && owner.name.getText(worker) === "journaledResetCancel")) owner = owner.parent;
  return journaled.length === 2 && scopedOrBare.length === 2 && owner !== undefined
    && scopedOrBare.every(call => { let node: ts.Node | undefined = call; while (node !== undefined && node !== owner) node = node.parent; return node === owner; });
}

export function readCommandScopeSources() {
  return {
    kernel: readFileSync(join(REPO_ROOT, KERNEL_PATH), "utf8"),
    worker: readFileSync(join(REPO_ROOT, WORKER_COMMANDS_PATH), "utf8"),
  };
}

function scopeCalls(source: ts.SourceFile): ts.CallExpression[] {
  return sourceNodes(source).filter(ts.isCallExpression)
    .filter(call => ts.isIdentifier(call.expression) && call.expression.text === "withCanonicalRunCommandScope");
}

function argumentsOf(call: ts.CallExpression): string {
  return call.arguments.map(compactSource).join(",");
}

function admitsWorkerScope(worker: ts.SourceFile, scope: ts.CallExpression): boolean {
  const resetOwner = nearestSourceNode(scope.parent, ts.isArrowFunction);
  if (resetOwner === undefined || !ts.isVariableDeclaration(resetOwner.parent)
    || resetOwner.parent.name.getText(worker) !== "journaledResetCancel") return false;
  const resetBefore: ts.CallExpression[] = [], resetAfter: ts.CallExpression[] = [], resetStray: ts.CallExpression[] = [];
  function resetJournal(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const expression = node.expression.getText(worker);
      if (expression === "repositories.commands.insert" && node.getText(worker) === "repositories.commands.insert(cancel)") resetBefore.push(node);
      else if (expression === "repositories.commandAudits.insert") resetAfter.push(node);
      else if (expression.startsWith("repositories.command")) resetStray.push(node);
    }
    ts.forEachChild(node, resetJournal);
  }
  resetJournal(resetOwner.body);
  if (resetBefore.length !== 1 || resetAfter.length !== 1 || resetStray.length !== 0 || resetBefore[0].end >= scope.getStart(worker)
    || scope.end >= resetAfter[0].getStart(worker)) return false;
  return isStopHeldCancelAdmission(worker);
}

function applyTransaction(scope: ts.CallExpression): ts.CallExpression | undefined {
  const selection = scope.parent;
  if (!ts.isConditionalExpression(selection) || selection.whenTrue !== scope
    || compactSource(selection.condition) !== 'request.family==="ocr-review"||request.family==="start"||request.family==="run"&&(request.type==="retry"||request.type==="cancel"||request.type==="resume")') return undefined;
  const callback = nearestSourceNode(scope.parent, ts.isArrowFunction);
  if (callback === undefined || !ts.isCallExpression(callback.parent)
    || callback.parent.expression.getText() !== "dependencies.authority.withAuthorityTransaction") return undefined;
  return callback.parent;
}

function admissionOwnerForSharedPaths(kernel: ts.SourceFile): ts.ArrowFunction | undefined {
  const helpers: ts.VariableDeclaration[] = [], starts: ts.MethodDeclaration[] = [];
  const helperCalls: ts.CallExpression[] = [];
  let escapedHelper = false;
  function sharedPaths(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
      && ["admitCommand", "executeSync"].includes(node.name.text)) helpers.push(node);
    if (ts.isMethodDeclaration(node) && node.name.getText(kernel) === "executeStart") starts.push(node);
    if (ts.isIdentifier(node) && ["admitCommand", "applyCommand"].includes(node.text)) {
      if (ts.isCallExpression(node.parent) && node.parent.expression === node) helperCalls.push(node.parent);
      else if (!ts.isVariableDeclaration(node.parent) || node.parent.name !== node) escapedHelper = true;
    }
    ts.forEachChild(node, sharedPaths);
  }
  sharedPaths(kernel);
  const admissionOwner = helpers.find(node => node.name.getText(kernel) === "admitCommand")?.initializer;
  const syncOwner = helpers.find(node => node.name.getText(kernel) === "executeSync")?.initializer;
  if (helpers.length !== 2 || starts.length !== 1 || escapedHelper || helperCalls.length !== 4
    || admissionOwner === undefined || !ts.isArrowFunction(admissionOwner)
    || syncOwner === undefined || !ts.isArrowFunction(syncOwner) || starts[0].body === undefined) return undefined;
  if (!sharedEntryOrder(compactSource(syncOwner.body), compactSource(starts[0].body), compactSource(kernel))) return undefined;
  const expectedCalls = ["dependencies,request,parentCommandId,preferenceCurrent", "dependencies,request,parentCommandId,assertEffectCurrent"].sort();
  for (const name of ["admitCommand", "applyCommand"]) {
    const actual = helperCalls.filter(call => call.expression.getText(kernel) === name).map(argumentsOf).sort();
    if (JSON.stringify(actual) !== JSON.stringify(expectedCalls)) return undefined;
  }
  return admissionOwner;
}

function sharedEntryOrder(syncText: string, startText: string, kernel: string): boolean {
  return kernel.includes('executeStart:(input:unknown)=>executeStart(input),executeRetry:(request:RunBasicCommand,parentCommandId?:string)=>executeStart(request,"retry",parentCommandId),')
    && syncText.includes("constreplayed=admitCommand(dependencies,request,parentCommandId,preferenceCurrent);if(replayed!==undefined)returnreplayed;")
    && syncText.endsWith("returnapplyCommand(dependencies,request,parentCommandId,preferenceCurrent);}")
    && startText.includes("constreplayed=admitCommand(dependencies,request,parentCommandId,assertEffectCurrent);if(replayed!==undefined)returnreplayed;admitted=true;")
    && startText.includes("returnfailCommand(dependencies,error,request,{admitted,parentCommandId});")
    && startText.includes("returnapplyCommand(dependencies,request,parentCommandId,assertEffectCurrent);")
    && startText.indexOf("awaitdependencies.preflight.prepare(scope,newAbortController().signal)") > startText.indexOf("admitted=true;")
    && startText.indexOf("returnapplyCommand(") > startText.indexOf("awaitdependencies.preflight.prepare(");
}

function hasOrderedJournal(
  kernel: ts.SourceFile, scope: ts.CallExpression, effect: ts.CallExpression,
  bodies: { admission: ts.ConciseBody; application: ts.ConciseBody },
): boolean {
  const transactions: ts.CallExpression[] = [], inserts: ts.CallExpression[] = [], audits: ts.CallExpression[] = [];
  function journal(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const expression = node.expression.getText(kernel);
      if (expression === "dependencies.authority.withAuthorityTransaction") transactions.push(node);
      if (expression === "repositories.commands.insert") inserts.push(node);
      if (expression === "repositories.commandAudits.insert") audits.push(node);
    }
    ts.forEachChild(node, journal);
  }
  journal(bodies.admission);
  journal(bodies.application);
  const admission = transactions[0];
  if (transactions.length !== 2 || transactions[1] !== effect || inserts.length !== 1 || audits.length !== 1
    || inserts[0].getStart(kernel) <= admission.getStart(kernel) || inserts[0].end >= admission.end
    || scope.end >= audits[0].getStart(kernel) || audits[0].end >= effect.end) return false;
  const admissionText = admission.getText(kernel).replace(/\s+/gu, "");
  if (!admissionText.includes("repositories.commands.assertIdentity(request,parentCommandId);repositories.commands.insert(request,parentCommandId);if(repositories.commandAudits.findByCommand(request.commandId)===undefined)returnundefined;if(request.family===\"assistant-model-preference\")repositories.assistantModelPreference.get();returnreplay(dependencies,repositories,request,")
    || !bodies.admission.getText(kernel).replace(/\s+/gu, "").startsWith("{return" + admissionText)
    || !bodies.application.getText(kernel).replace(/\s+/gu, "").includes("constresult=dependencies.authority.withAuthorityTransaction(")) return false;
  return true;
}

function admitsKernelScope(kernel: ts.SourceFile, scope: ts.CallExpression): boolean {
  const effect = applyTransaction(scope);
  if (effect === undefined) return false;
  const owner = nearestSourceNode(effect.parent, ts.isArrowFunction);
  if (owner === undefined || !ts.isVariableDeclaration(owner.parent) || owner.parent.name.getText(kernel) !== "applyCommand") return false;
  const admissionOwner = admissionOwnerForSharedPaths(kernel);
  return admissionOwner !== undefined && hasOrderedJournal(kernel, scope, effect, { admission: admissionOwner.body, application: owner.body });
}

export function admitsCanonicalCommandScope(commandSources: ReturnType<typeof readCommandScopeSources>): boolean {
  const kernel = ts.createSourceFile(KERNEL_PATH, commandSources.kernel, ts.ScriptTarget.Latest, true);
  const worker = ts.createSourceFile(WORKER_COMMANDS_PATH, commandSources.worker, ts.ScriptTarget.Latest, true);
  const scopeModule = "../../storage/sqlite/command-record-row.js";
  if (!importsName(kernel, scopeModule, "withCanonicalRunCommandScope") || !importsName(worker, scopeModule, "withCanonicalRunCommandScope")) return false;
  const workerCalls = scopeCalls(worker), calls = scopeCalls(kernel);
  if (workerCalls.length !== 1 || argumentsOf(workerCalls[0]) !== "repositories,cancel,()=>executeCancel(dependencies,repositories,cancel,{now,finishFencedWrite:!held})"
    || calls.length !== 1 || argumentsOf(calls[0]) !== "repositories,request,()=>dispatchActive(dependencies,repositories,request,{now,auditId}),parentCommandId") return false;
  return admitsWorkerScope(worker, workerCalls[0]) && admitsKernelScope(kernel, calls[0]);
}
