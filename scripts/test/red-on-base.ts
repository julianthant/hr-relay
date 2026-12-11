import { execFileSync } from "node:child_process";
import { matchesGlob } from "node:path";
import ts from "typescript";
import { proveRedOnBase } from "./red-on-base-proof.js";
import type { ProofCase, ProofFile } from "./red-on-base-proof.js";
import { NATIVE_FILES, SERIAL_FILES, SERIAL_STORAGE_FILES } from "./ci-files.js";
import { isDirectExecution } from "./scope-files.js";
import { REBUILD_TEST_PROJECTS } from "../../vitest.config.js";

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
  uncollected: { file: string; reason: string }[];
};
type TestCase = ProofCase & { syntax: string };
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

function readCases(file: string, text: string): Omit<ProofFile, "cases"> & { cases: TestCase[] } {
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
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { file, lines: source.getLineStarts(), cases };
}

function changedCases(before: TestCase[], after: TestCase[]): TestCase[] {
  const remaining = new Map<string, number>();
  for (const { syntax } of before) remaining.set(syntax, (remaining.get(syntax) ?? 0) + 1);
  const changed: TestCase[] = [];
  for (const test of after) {
    const { syntax } = test;
    const count = remaining.get(syntax) ?? 0;
    if (count > 0) {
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

function visiblePath(file: string): string {
  return file.split("/").map(segment => (segment.startsWith(".") ? `_${segment.slice(1)}` : segment)).join("/");
}

function matchesProjectGlob(file: string, glob: string): boolean {
  if (glob.split("/").some(segment => segment.startsWith("."))) {
    throw new Error(`Project glob ${JSON.stringify(glob)} names a dot-prefixed segment, which the planner cannot match`);
  }
  return matchesGlob(visiblePath(file), glob);
}

function collectedByProject(file: string): boolean {
  return REBUILD_TEST_PROJECTS.some(({ include, exclude }) =>
    include.some(glob => matchesProjectGlob(file, glob)) && !exclude.some(glob => matchesProjectGlob(file, glob)));
}

function gitAt(root: string): Git {
  return (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

function proofPlan(git: Git, before: string, after: string) {
  const run: ProofFile[] = [];
  const excluded: RedOnBasePlan["excluded"] = [];
  const uncollected: RedOnBasePlan["uncollected"] = [];
  for (const { file, previous } of changedPaths(git, before, after)) {
    const reason = exclusions.find(([, files]) => files.includes(file))?.[0];
    if (reason === undefined && !collectedByProject(file)) {
      uncollected.push({ file, reason: "not collected by any Vitest project" });
      continue;
    }
    const prior = previous === undefined ? [] : readCases(previous, git("show", `${before}:${previous}`)).cases;
    const current = readCases(file, git("show", `${after}:${file}`));
    const cases = changedCases(prior, current.cases);
    if (cases.length === 0) continue;
    if (reason === undefined) run.push({ ...current, cases });
    else excluded.push({ file, reason });
  }
  return { run, excluded, uncollected };
}

export function planRedOnBase(root: string, base: string, head: string): RedOnBasePlan {
  const git = gitAt(root);
  const { run, excluded, uncollected } = proofPlan(git, resolveCommit(git, base), resolveCommit(git, head));
  return { run: run.map(({ file, cases }) => ({ file, cases: cases.map(test => test.title) })), excluded, uncollected };
}

if (isDirectExecution(import.meta.url)) {
  const [base, head, ...extra] = process.argv.slice(2);
  const root = process.cwd();
  if (!base || !head || extra.length > 0) throw new Error("Usage: red-on-base <base-ref> <head-ref> | --prove <summary-path>");
  if (base === "--prove") {
    const git = gitAt(root);
    const after = resolveCommit(git, "HEAD");
    const before = git("merge-base", "origin/development", after).trim();
    process.exitCode = await proveRedOnBase({ root, summaryPath: head, git, before, after, ...proofPlan(git, before, after) });
  } else {
    process.stdout.write(JSON.stringify(planRedOnBase(root, base, head)) + "\n");
  }
}
