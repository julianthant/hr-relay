import { z } from "zod";
import ts from "typescript";
import { type git, trackedTypeScriptSourcesAt } from "./development-ratchet.js";

interface ChangedFile {
  readonly path: string;
  readonly before?: string;
  readonly after: string;
}

export const keptCommentLedger = z.array(z.strictObject({
  path: z.string().regex(/^(?:src|scripts|tests|electron)\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.tsx?$/u),
  text: z.string().min(1),
  source: z.string().optional(),
  ruling: z.string().optional(),
}));

type KeptComment = z.infer<typeof keptCommentLedger>[number];

interface Comment {
  readonly start: number;
  readonly text: string;
}

export function changedTypeScriptFiles(readGit: typeof git, base: string): { path: string; status: string }[] {
  const records = readGit([
    "diff", "--name-status", "-z", "--no-renames", "--diff-filter=AMT", base, "HEAD",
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

function sourceReader(commit: string, paths: string[], readGit: typeof git) {
  const sources = new Map(paths.length === 0 ? [] : trackedTypeScriptSourcesAt(commit, paths, readGit));
  return (path: string): string => {
    const source = sources.get(path);
    if (source === undefined) throw new Error(`Cannot read ${path} from ${commit}`);
    return source;
  };
}

export function readChangedSources(readGit: typeof git, base: string): ChangedFile[] {
  const files = changedTypeScriptFiles(readGit, base);
  const before = sourceReader(base, files.filter(file => file.status !== "A").map(file => file.path), readGit);
  const after = sourceReader("HEAD", files.map(file => file.path), readGit);
  return files.map(({ path, status }) => ({
    path,
    before: status === "A" ? undefined : before(path),
    after: after(path),
  }));
}

function parseSource(path: string, text: string): ts.SourceFile {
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

function scanComments(source: ts.SourceFile): Comment[] {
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

function isToolDirective(text: string): boolean {
  const body = (text.startsWith("//") ? text.slice(2) : text.slice(2, -2)).trim();
  return /^@ts-(?:expect-error|ignore|nocheck)\b(?:\s*:\s*|[ \t]+)[^\s:]/u.test(body)
    || /^(?:eslint|oxlint)-(?:disable(?:-next-line|-line)?|enable)\b[^\n]*?\s--\s+\S/u.test(body)
    || /^(?:(?:c8|v8)\s+ignore\s+(?:next(?:\s+\d+)?|start|stop)|istanbul\s+ignore\s+(?:next|if|else|file))\b/u.test(body);
}

function isEnvironmentDirective({ start, text }: Comment): boolean {
  return start === 0 && /^\/\/ @vitest-environment [a-z][a-z0-9-]*$/u.test(text);
}

function missingProof({ source, ruling }: KeptComment): string | undefined {
  if (!ruling || !/^https:\/\/github\.com\/julianthant\/hr-relay\/issues\/[1-9]\d*#issuecomment-[1-9]\d*$/u.test(ruling)) {
    return "operator ruling";
  }
  if (!source || !/^https:\/\/[^\s/@\\?#]+(?:[/?#][^\s\\]*)?$/u.test(source) || !URL.canParse(source)) return "source";
  return undefined;
}

function tokenProblem(entry: KeptComment, after: string | undefined): string | undefined {
  const matches = after === undefined ? [] :
    scanComments(parseSource(entry.path, after)).filter(comment => comment.text === entry.text);
  if (matches.length !== 1) return "expected exactly one matching comment token";
  if (isToolDirective(entry.text) || isEnvironmentDirective(matches[0])) return "tool directive needs no exception";
  if (/[\r\n\u2028\u2029]/u.test(entry.text)) return "expected a one-line comment";
  return undefined;
}

export function auditKeptComments(
  kept: readonly KeptComment[],
  base: readonly KeptComment[],
  read: (path: string) => string | undefined,
): string[] {
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const entry of kept) {
    const { path, text } = entry;
    const key = JSON.stringify([path, text]);
    if (seen.has(key)) problems.push(`${path}: duplicate exception`);
    seen.add(key);
    const missing = missingProof(entry);
    if (missing) {
      const retained = base.some(row => row.path === path && row.text === text);
      problems.push(`${path}: ${retained ? "retained" : "new"} exception requires ${missing} URL`);
      continue;
    }
    const problem = tokenProblem(entry, read(path));
    if (problem) problems.push(`${path}: ${problem}`);
  }
  return problems;
}

function withoutImportLines(source: ts.SourceFile, comments: readonly Comment[]): string {
  const { text } = source;
  let retained = "";
  let cursor = 0;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isImportEqualsDeclaration(statement)) continue;
    const start = statement.getStart(source);
    const end = statement.getEnd();
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const nextBreak = text.indexOf("\n", end);
    const lineEnd = nextBreak < 0 ? text.length : nextBreak;
    if (text.slice(lineStart, start).trim() || text.slice(end, lineEnd).trim()) continue;
    if (comments.some(comment => comment.start >= start && comment.start < end)) continue;
    retained += text.slice(cursor, lineStart);
    cursor = nextBreak < 0 ? lineEnd : lineEnd + 1;
  }
  return retained + text.slice(cursor);
}

function changesOnlyImports(file: ChangedFile, source: ts.SourceFile, comments: readonly Comment[]): boolean {
  if (file.before === undefined || file.before === file.after) return false;
  const before = parseSource(file.path, file.before);
  return withoutImportLines(before, scanComments(before)) === withoutImportLines(source, comments);
}

export function auditTouchedFile(file: ChangedFile, kept: readonly KeptComment[] = []): string[] {
  const source = parseSource(file.path, file.after);
  const comments = scanComments(source);
  const violations = comments.filter(comment => {
    const { text } = comment;
    return !isToolDirective(text) && !isEnvironmentDirective(comment)
      && !kept.some(entry => entry.path === file.path && entry.text === text && !missingProof(entry));
  });
  if (violations.length === 0 || changesOnlyImports(file, source, comments)) return [];
  return violations.map(({ start, text }) => {
    const { line } = source.getLineAndCharacterOfPosition(start);
    return `${file.path}:${line + 1}: ${text}`;
  });
}
