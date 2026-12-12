import ts from "typescript";

export interface Comment {
  readonly start: number;
  readonly text: string;
}

export function parseSource(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
}

function* tokens(node: ts.Node, source: ts.SourceFile): Generator<ts.Node> {
  if (ts.isJSDoc(node)) return;
  if (node === source.endOfFileToken) {
    yield node;
    return;
  }
  const children = node.getChildren(source);
  if (children.length === 0 && node.getFullWidth() > 0) yield node;
  for (const child of children) yield* tokens(child, source);
}

export function scanComments(source: ts.SourceFile): Comment[] {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, source.languageVariant, source.text);
  const comments: Comment[] = [];
  let cursor = 0;
  for (const token of tokens(source, source)) {
    const start = token === source.endOfFileToken ? source.text.length :
      token.kind === ts.SyntaxKind.JsxText ? token.getFullStart() : token.getStart(source);
    scanner.resetTokenState(cursor);
    while (scanner.getTokenEnd() < start) {
      const kind = scanner.scan();
      if (kind === ts.SyntaxKind.SingleLineCommentTrivia || kind === ts.SyntaxKind.MultiLineCommentTrivia) {
        comments.push({ start: scanner.getTokenStart(), text: scanner.getTokenText() });
      }
    }
    cursor = Math.max(cursor, token.getEnd());
  }
  return comments;
}

export function isToolDirective(text: string): boolean {
  const body = (text.startsWith("//") ? text.slice(2) : text.slice(2, -2)).trim();
  return /^@ts-(?:expect-error|ignore|nocheck)\b(?:\s*:\s*|[ \t]+)[^\s:]/u.test(body)
    || /^(?:eslint|oxlint)-(?:disable(?:-next-line|-line)?|enable)\b[^\n]*?\s--\s+\S/u.test(body)
    || /^(?:(?:c8|v8)\s+ignore\s+(?:next(?:\s+\d+)?|start|stop)|istanbul\s+ignore\s+(?:next|if|else|file))\b/u.test(body);
}

export function isEnvironmentDirective({ start, text }: Comment): boolean {
  return start === 0 && /^\/\/ @vitest-environment [a-z][a-z0-9-]*$/u.test(text);
}

interface Obligation {
  location: string;
  text: string;
  message: string;
}

const requirement = /\b(?:must|before|only|never|requires?|cannot|order(?:ing)?|at module initiali[sz]ation)\b/iu;

function statesRequirement(text: string): boolean {
  if (!requirement.test(text)) return false;
  if (/\b(?:must|never|requires?|cannot|at module initiali[sz]ation)\b/iu.test(text)) return true;
  return !/^(?:columns?|rows?|fields?|labels?|legend|key|example|table)\b[^:]*:\s+(?:the|a|an)\b/iu.test(text);
}

function commentBlocks(source: ts.SourceFile, comments: readonly Comment[]): Comment[] {
  const blocks: Comment[] = [];
  for (const comment of comments) {
    if (isToolDirective(comment.text) || isEnvironmentDirective(comment)) continue;
    const last = blocks.at(-1);
    const gap = last && source.text.slice(last.start + last.text.length, comment.start);
    if (last && last.text.startsWith("//") && comment.text.startsWith("//") && gap && /^[ \t]*\r?\n[ \t]*$/u.test(gap)) {
      blocks[blocks.length - 1] = { start: last.start, text: last.text + gap + comment.text };
    } else blocks.push(comment);
  }
  return blocks;
}

function sentences(source: ts.SourceFile, comments: readonly Comment[]): Comment[] {
  return commentBlocks(source, comments).flatMap(({ start, text }) => {
    const body = text.replace(/\*\/$/u, "").replace(/^[ \t]*(?:\/\/|\/\*+|\*)[ \t]*/gmu, "").trim();
    return body.split(/(?<=[.!?])\s+/u).map(sentence => ({ start, text: sentence.replace(/\s+/gu, " ") }));
  });
}

export function deletedObligations(
  before: ts.SourceFile, after: ts.SourceFile, original = scanComments(before), current = scanComments(after),
): Obligation[] {
  const retained = sentences(after, current).map(comment => comment.text);
  const deleted: Obligation[] = [];
  for (const { start, text } of sentences(before, original)) {
    if (!statesRequirement(text)) continue;
    const index = retained.indexOf(text);
    if (index >= 0) {
      retained.splice(index, 1);
      continue;
    }
    const location = `${before.fileName}:${before.getLineAndCharacterOfPosition(start).line + 1}`;
    deleted.push({ location, text, message: `${location}: deleted obligation: ${text}` });
  }
  return deleted;
}

interface Proof {
  location: string;
  code: string;
}

function proofCode(node: ts.Node, source: ts.SourceFile, inTest: boolean): string | undefined {
  if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
    if (ts.isInterfaceDeclaration(node) && !node.members.length) return;
    if (ts.isTypeAliasDeclaration(node) && /^(?:unknown|any|\{\s*\})$/u.test(node.type.getText(source))) return;
    return node.getText(source);
  }
  if (!ts.isCallExpression(node)) return;
  const callee = node.expression.getText(source);
  if (inTest && /\.test\.tsx?$/u.test(source.fileName) && /^(?:expect\s*\([\s\S]+\)\.[\w.]+|assert(?:\.\w+)?)$/u.test(callee)) {
    return node.getText(source);
  }
  if (/lint/u.test(source.fileName) && callee.endsWith(".report") && node.arguments.length) return node.getText(source);
}

function disabled(callee: string): boolean {
  return /^(?:it|test|describe|suite)\b/u.test(callee)
    && /\.\s*(?:skip|todo|fails)\b|\.\s*skipIf\s*\((?!\s*false\s*\))|\.\s*runIf\s*\((?!\s*true\s*\))/u.test(callee);
}

function proofs(source: ts.SourceFile): Proof[] {
  const found: Proof[] = [];
  function visit(node: ts.Node, inTest: boolean): void {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source);
      if (disabled(callee)) return;
      const name = node.arguments[0];
      if (/^(?:it|test)(?:\.|$)/u.test(callee) && name && ts.isStringLiteralLike(name)) inTest = true;
    }
    const code = proofCode(node, source, inTest);
    if (code) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      found.push({ location: `${source.fileName}:${line}`, code });
    } else ts.forEachChild(node, child => visit(child, inTest));
  }
  visit(source, false);
  return found;
}

function words(text: string): Set<string> {
  const split = text.replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase();
  return new Set((split.match(/[a-z]{3,}/gu) ?? []).filter(word =>
    !requirement.test(word) && !/^(?:the|and|for|with|from|this|that|should|not|can|when|are|expect|true|false|type)$/u.test(word)));
}

function coversCondition(text: string, assertion: string, code: Set<string>): boolean {
  if (/\bcombined failures?\b/iu.test(text)) {
    return code.has("combined") && (code.has("failure") || code.has("failures"))
      && (!/certify damage/iu.test(text) || (code.has("damage") && code.has("certify")));
  }
  if (/\bat module initiali[sz]ation\b/iu.test(text)) {
    return code.has("module") && (code.has("initialization") || code.has("initialisation"));
  }
  return !/\b(?:before|order|ordering)\b/iu.test(text)
    || /before|after|order|toBeLessThan|toBeGreaterThan|to(?:Strict)?Equal\(\s*\[/iu.test(assertion);
}

function related(rule: Obligation, proof: Proof): boolean {
  const terms = words(rule.text);
  const code = words(proof.code.replace(/\bAggregateError\b/gu, "combined failures"));
  if (/\.toBe(?:Defined|Truthy)\(\s*\)$/u.test(proof.code) && /\b(?:before|order|ordering|at module initiali[sz]ation)\b/iu.test(rule.text)) return false;
  if (!coversCondition(rule.text, proof.code, code)) return false;
  const matching = [...terms].filter(term => code.has(term));
  return matching.length > 0 && matching.length >= Math.min(terms.size > 5 ? 3 : 2, terms.size);
}

interface Change {
  path: string;
  before?: string;
  after: string;
}

export function changedProofs(files: readonly Change[]): Proof[] {
  return files.flatMap(file => {
    const previous = proofs(parseSource(file.path, file.before ?? "")).map(proof => proof.code);
    return proofs(parseSource(file.path, file.after)).filter(proof => {
      const index = previous.indexOf(proof.code);
      if (index < 0) return true;
      previous.splice(index, 1);
      return false;
    });
  });
}

export function missingProofs(rules: Obligation[], candidates: Proof[], draft?: string): string[] {
  const lines = new Set(draft?.split(/\r?\n/u));
  return rules.filter(rule => !candidates.some(proof => related(rule, proof) &&
    (draft === undefined || lines.has(`Obligation: ${rule.location} | ${rule.text} | ${proof.location}`))))
    .map(rule => rule.message);
}

type ReadGit = (args: string[]) => Buffer;

export function changedTypeScriptFiles(readGit: ReadGit, base: string, includeDeleted = false, head = "HEAD"): { path: string; status: string }[] {
  const records = readGit([
    "diff", "--name-status", "-z", "--no-renames", includeDeleted ? "--diff-filter=ADMT" : "--diff-filter=AMT", base, head,
    "--", "src/", "scripts/", "tests/", "electron/",
  ]).toString("utf8").split("\0");
  const files: { path: string; status: string }[] = [];
  for (let index = 0; index < records.length - 1; index += 2) {
    const status = records[index];
    const path = records[index + 1];
    if (/\.tsx?$/u.test(path)) files.push({ status, path });
  }
  return files;
}

export function readChanges(readGit: ReadGit, base: string, head = "HEAD"): Change[] {
  return changedTypeScriptFiles(readGit, base, true, head).map(({ path, status }) => ({
    path,
    before: status === "A" ? undefined : readGit(["show", `${base}:${path}`]).toString("utf8"),
    after: status === "D" ? "" : readGit(["show", `${head}:${path}`]).toString("utf8"),
  }));
}

export function draftProblems(readGit: ReadGit, base: string, draft: string, head: string): string[] {
  const files = readChanges(readGit, base, head);
  const rules = files.flatMap(file => deletedObligations(
    parseSource(file.path, file.before ?? ""), parseSource(file.path, file.after),
  ));
  return rules.length ? missingProofs(rules, changedProofs(files), draft) : [];
}
