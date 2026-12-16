import { execFileSync } from "node:child_process";
import ts from "typescript";
import { printTrailerPlan, proveRedOnBase } from "./red-on-base-proof.js";
import type { ProofCase, ProofFile } from "./red-on-base-proof.js";
import { NATIVE_FILES, SERIAL_FILES, SERIAL_STORAGE_FILES } from "./ci-files.js";
import { isDirectExecution } from "./scope-files.js";

const exclusions = [
  ["SERIAL_STORAGE_FILES", SERIAL_STORAGE_FILES],
  ["NATIVE_FILES", NATIVE_FILES],
  ["SERIAL_FILES", SERIAL_FILES],
] as const;
const testFile = /\.test\.[cm]?[jt]sx?$/u;
const caseModifiers = new Set(["concurrent", "fails", "only", "sequential", "skip", "todo"]);
const caseFactories = new Set(["each", "extend", "for", "runIf", "skipIf"]);

type ExclusionReason = (typeof exclusions)[number][0];
type RedOnBasePlan = {
  run: { file: string; cases: string[] }[];
  excluded: { file: string; reason: ExclusionReason }[];
};
type TestCase = ProofCase & { syntax: string; args: readonly ts.Expression[] };
type CaseSyntax = [ts.SyntaxKind, string | CaseSyntax[]];
type Git = (...args: string[]) => string;

class RedOnBaseRefError extends Error {
  override name = "RedOnBaseRefError";
}

class RedOnBaseParseError extends Error {
  override name = "RedOnBaseParseError";
}

function resolveCommit(git: Git, ref: string): string {
  try {
    return git("rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`).trim();
  } catch (cause) {
    throw new RedOnBaseRefError(`Cannot resolve commit ref ${JSON.stringify(ref)}`, { cause });
  }
}

function readSource(file: string, text: string): ts.SourceFile {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const options = { noLib: true, noResolve: true, types: [], jsx: ts.JsxEmit.Preserve };
  const program = ts.createProgram([file], options, {
    ...ts.createCompilerHost(options),
    getSourceFile: name => name === file ? source : undefined,
  });
  const error = program.getSyntacticDiagnostics(source)[0];
  if (error) throw new RedOnBaseParseError(`${file}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
  return source;
}

function isTestCallee(expression: ts.Expression): boolean {
  if (ts.isIdentifier(expression)) return expression.text === "it" || expression.text === "test";
  if (ts.isPropertyAccessExpression(expression)) {
    return caseModifiers.has(expression.name.text) && isTestCallee(expression.expression);
  }
  const factory = ts.isCallExpression(expression) ? expression.expression
    : ts.isTaggedTemplateExpression(expression) ? expression.tag : undefined;
  return factory !== undefined && ts.isPropertyAccessExpression(factory)
    && caseFactories.has(factory.name.text) && isTestCallee(factory.expression);
}

function caseSyntax(node: ts.Node, source: ts.SourceFile): CaseSyntax {
  if (ts.isStringLiteralLike(node)) return [node.kind, node.text];
  const children = node.getChildren(source).filter(child => !ts.isJSDoc(child));
  if (node.kind === ts.SyntaxKind.SyntaxList && children.at(-1)?.kind === ts.SyntaxKind.CommaToken) children.pop();
  return [node.kind, children.length > 0
    ? children.map(child => caseSyntax(child, source))
    : node.getText(source)];
}

function caseTitle(title: ts.Expression, source: ts.SourceFile): string {
  if (ts.isStringLiteralLike(title)) return title.text;
  const text = title.getText(source);
  return ts.isTemplateExpression(title) ? text.slice(1, -1) : text;
}

function readCases(file: string, text: string) {
  const source = readSource(file, text);
  const cases: TestCase[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && isTestCallee(node.expression)) {
      const title = node.arguments[0];
      if (title) cases.push({
        title: caseTitle(title, source),
        start: node.getStart(source),
        end: title.getStart(source),
        syntax: JSON.stringify(caseSyntax(node, source)),
        args: node.arguments.slice(1),
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { source, cases };
}

function observeHandlers(source: ts.SourceFile, cases: TestCase[]): ProofFile {
  const inserts = cases.flatMap(test => test.args.filter(arg => !ts.isSpreadElement(arg)).flatMap(arg => [
    { at: arg.getStart(source), text: 'globalThis[Symbol.for("relay.proof.handler")](' },
    { at: arg.end, text: ")" },
  ])).sort((a, b) => a.at - b.at);
  let text = "";
  let offset = 0;
  for (const insert of inserts) {
    text += source.text.slice(offset, insert.at) + insert.text;
    offset = insert.at;
  }
  text += source.text.slice(offset);
  const adjusted = readSource(source.fileName, text);
  const position = (at: number) => inserts.reduce((n, edit) => n + (edit.at <= at ? edit.text.length : 0), at);
  return {
    file: source.fileName, text, lines: adjusted.getLineStarts(),
    cases: cases.map(({ title, start, end }) => ({ title, start: position(start), end: position(end) })),
  };
}

function changedCases(before: TestCase[], after: TestCase[]): TestCase[] {
  const remaining = new Map<string, number>();
  for (const { syntax } of before) {
    const prior = remaining.get(syntax);
    remaining.set(syntax, prior === undefined ? 1 : prior + 1);
  }
  const changed: TestCase[] = [];
  for (const test of after) {
    const { syntax } = test;
    const count = remaining.get(syntax);
    if (count !== undefined && count > 0) {
      remaining.set(syntax, count - 1);
    } else {
      changed.push(test);
    }
  }
  return changed;
}

function changedPaths(git: Git, base: string, head: string): { file: string; previous: string | undefined }[] {
  const fields = git("diff", "--no-ext-diff", "--no-textconv", "--find-renames", "--diff-filter=AMR",
    "--name-status", "-z", base, head, "--", ":(glob)tests/**/*.test.*").split("\0");
  const files: { file: string; previous: string | undefined }[] = [];
  for (let index = 0; index < fields.length - 1;) {
    const status = fields[index++];
    const from = fields[index++];
    const file = status.startsWith("R") ? fields[index++] : from;
    if (testFile.test(file)) files.push({ file, previous: status === "A" ? undefined : from });
  }
  return files.sort((left, right) => left.file.localeCompare(right.file, "en"));
}

function gitAt(root: string): Git {
  return (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

function proofPlan(git: Git, before: string, after: string) {
  const run: ProofFile[] = [];
  const excluded: RedOnBasePlan["excluded"] = [];
  const changed: string[] = [];
  for (const { file, previous } of changedPaths(git, before, after)) {
    const reason = exclusions.find(([, files]) => files.includes(file))?.[0];
    if (reason === undefined) changed.push(file);
    const prior = previous === undefined ? [] : readCases(previous, git("show", `${before}:${previous}`)).cases;
    const current = readCases(file, git("show", `${after}:${file}`));
    const cases = changedCases(prior, current.cases);
    if (cases.length === 0) continue;
    if (reason === undefined) run.push(observeHandlers(current.source, cases));
    else excluded.push({ file, reason });
  }
  return { run, excluded, changed };
}

export function planRedOnBase(root: string, base: string, head: string): RedOnBasePlan {
  const git = gitAt(root);
  const { run, excluded } = proofPlan(git, resolveCommit(git, base), resolveCommit(git, head));
  return { run: run.map(({ file, cases }) => ({ file, cases: cases.map(test => test.title) })), excluded };
}

if (isDirectExecution(import.meta.url)) {
  const trailers = process.argv[2] === "--trailers";
  const [base, head, ...extra] = process.argv.slice(trailers ? 3 : 2);
  const root = process.cwd();
  if (!base || !head || extra.length > 0) throw new Error("Usage: red-on-base [--trailers] <base-ref> <head-ref> | --prove <summary-path>");
  if (trailers) {
    const git = gitAt(root);
    const before = resolveCommit(git, base);
    const after = resolveCommit(git, head);
    printTrailerPlan({ git, before, after, ...proofPlan(git, before, after) });
  } else if (base === "--prove") {
    const git = gitAt(root);
    const after = resolveCommit(git, "HEAD");
    const before = git("merge-base", "origin/development", after).trim();
    process.exitCode = await proveRedOnBase({ root, summaryPath: head, git, before, after, ...proofPlan(git, before, after) });
  } else {
    process.stdout.write(JSON.stringify(planRedOnBase(root, base, head)) + "\n");
  }
}
