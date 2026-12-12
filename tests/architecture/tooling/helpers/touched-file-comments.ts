import ts from "typescript";
import {
  changedProofs, deletedObligations, missingProofs, readChanges, isEnvironmentDirective, isToolDirective, parseSource, scanComments,
} from "../../../../scripts/ci/names-check-obligations.js";
import type { Comment } from "../../../../scripts/ci/names-check-obligations.js";
import type { git } from "./development-ratchet.js";

interface ChangedFile {
  readonly path: string;
  readonly before?: string;
  readonly after: string;
}

interface KeptComment {
  readonly path: string;
  readonly text: string;
}

export { changedTypeScriptFiles } from "../../../../scripts/ci/names-check-obligations.js";

export function auditChanges(readGit: typeof git, base: string, kept: readonly KeptComment[]): string[] {
  const files = readChanges(readGit, base);
  const candidates = changedProofs(files);
  return files.flatMap(file => auditTouchedFile(file, kept, candidates));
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
      && !kept.some(entry => entry.path === file.path && entry.text === text);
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
