import ts from "typescript";
import { z } from "zod";
import {
  changedProofs, deletedObligations, missingProofs, readChangedSources, isEnvironmentDirective, isToolDirective, parseSource, scanComments,
} from "../../../../scripts/ci/names-check-obligations.js";
import type { Comment } from "../../../../scripts/ci/names-check-obligations.js";
import type { git } from "./development-ratchet.js";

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

export { changedTypeScriptFiles, readChangedSources } from "../../../../scripts/ci/names-check-obligations.js";

export function auditChanges(readGit: typeof git, base: string, kept: readonly KeptComment[]): string[] {
  const sources = ["src", "scripts", "tests", "electron"].flatMap(root => [root + "/*.ts", root + "/*.tsx"]);
  readGit(["diff", "--numstat", "--no-renames", "--diff-filter=MDT", base, "HEAD", "--", ...sources, ".oxlintrc.json", ".oxlintrc.shape.json"]);
  const files = readChangedSources(readGit, base);
  const candidates = changedProofs(files);
  return files.flatMap(file => auditTouchedFile(file, kept, candidates));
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

export function auditTouchedFile(file: ChangedFile, kept: readonly KeptComment[] = [], candidates: ReturnType<typeof changedProofs> = []): string[] {
  const source = parseSource(file.path, file.after);
  const comments = scanComments(source);
  const violations = comments.filter(comment => {
    const { text } = comment;
    return !isToolDirective(text) && !isEnvironmentDirective(comment)
      && !kept.some(entry => entry.path === file.path && entry.text === text && !missingProof(entry));
  });
  const before = parseSource(file.path, file.before ?? "");
  const original = scanComments(before);
  if (file.before !== file.after && file.before !== undefined &&
    withoutImportLines(before, original) === withoutImportLines(source, comments)) return [];
  const deleted = deletedObligations(before, source, original, comments);
  return missingProofs(deleted, candidates).concat(violations.map(({ start, text }) => {
    const { line } = source.getLineAndCharacterOfPosition(start);
    return `${file.path}:${line + 1}: ${text}`;
  }));
}
