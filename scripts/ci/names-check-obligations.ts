import ts from "typescript";
import { proofs } from "./names-check-proofs.ts";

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

const requirement = /\b(?:must|before|after|only|never|requires?|cannot|order(?:ing)?|at module initiali[sz]ation)\b/iu;

function statesRequirement(text: string): boolean {
  if (!requirement.test(text)) return false;
  if (/\b(?:must|never|requires?|cannot|at module initiali[sz]ation)\b/iu.test(text)) return true;
  if (/\b(?:before|after)\b/iu.test(text) && /\b(?:was|were|had|used to|lived|previously|formerly)\b/iu.test(text)) return false;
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

type Proof = ReturnType<typeof proofs>[number];

interface Change {
  path: string;
  before?: string;
  after: string;
}

export function changedProofs(files: readonly Change[]): Proof[] {
  return files.flatMap(file => {
    const previous = proofs(parseSource(file.path, file.before ?? ""));
    return proofs(parseSource(file.path, file.after)).filter(proof => {
      const index = previous.findIndex(old => old.reference === proof.reference && old.code === proof.code);
      if (index < 0) return true;
      previous.splice(index, 1);
      return false;
    });
  });
}

function isCompact(reference: string, located: readonly Obligation[], references: ReadonlySet<string>): boolean {
  const prefixes = located.map(rule => `${rule.text} | `).filter(prefix => reference.startsWith(prefix));
  if (prefixes.some(prefix => references.has(reference.slice(prefix.length)))) return false;
  if (references.has(reference)) return true;
  return !prefixes.length && /^(?:test|type|lint) [^\s|]+ \| /u.test(reference)
    && !/ \| (?:test|type|lint) [^\s|]+ \| /u.test(reference);
}

const noneMarker = /^none(?: \||$)/u;

function noneReference(value: string, located: readonly Obligation[], references: ReadonlySet<string>) {
  if (references.has(value)) return;
  const sentence = located.find(rule => value.startsWith(`${rule.text} | `));
  if (sentence) {
    const suffix = value.slice(sentence.text.length + 3);
    return noneMarker.test(suffix) ? { reference: suffix, stale: false } : undefined;
  }
  if (noneMarker.test(value)) return { reference: value, stale: false };
  const marker = value.search(/ \| none(?: \||$)/u);
  if (marker < 0 || isCompact(value, located, references)) return;
  for (const match of value.matchAll(/ \| test [^\s|]+\.test\.tsx? \| /gu)) {
    if (match.index >= marker) break;
    if (!located.length || references.has(value.slice(match.index + 3))) return;
  }
  return { reference: value, stale: true };
}

function citations(rules: readonly Obligation[], draft: string, references: ReadonlySet<string>, review: string[]) {
  const compact = new Map<string, string[]>();
  const unknown: string[] = [];
  const full: string[] = [];
  for (const line of draft.split(/\r?\n/u)) {
    const match = /^Obligation: ([^|]+) \| (.*)$/u.exec(line);
    if (!match) continue;
    const [, location, reference] = match;
    const located = rules.filter(rule => rule.location === location);
    const none = noneReference(reference, located, references);
    if (none) review.push(line);
    if (!none && !isCompact(reference, located, references)) full.push(line);
    else if (!located.length) unknown.push(`${location}: unknown deleted obligation location`);
    else if (none?.stale) unknown.push(`${location}: unknown deleted obligation sentence`);
    else {
      const entries = compact.get(location) ?? [];
      entries.push(none?.reference ?? reference);
      compact.set(location, entries);
    }
  }
  return { compact, full, unknown };
}

export function missingProofs(rules: Obligation[], candidates: Proof[], draft?: string, review: string[] = []): string[] {
  if (draft === undefined) return candidates.length ? [] : rules.map(rule => rule.message);
  const references = new Set(candidates.map(proof => proof.reference));
  const { compact, full, unknown } = citations(rules, draft, references, review);
  const problems = rules.flatMap(rule => {
    const prefix = `Obligation: ${rule.location} | ${rule.text} | `;
    const matches = full.filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length));
    const short = compact.get(rule.location);
    if (short) {
      const count = rules.filter(other => other.location === rule.location).length;
      if (count > 1) {
        const advice = short.some(entry => noneMarker.test(entry)) ? "none requires a unique location" : "cite the sentence";
        return [`${rule.message} (location names ${count} deleted obligations; ${advice})`];
      }
      matches.push(...short);
    }
    if (matches.length > 1) return [`${rule.message} (multiple enforcement references)`];
    const reference = matches[0];
    if (!reference?.trim()) return [`${rule.message} (missing enforcement reference)`];
    if (noneMarker.test(reference)) {
      const reason = reference.startsWith("none | ") ? reference.slice(7) : "";
      if (!reason.trim()) return [`${rule.message} (empty reason)`];
      if ([...reason].length > 200) return [`${rule.message} (reason exceeds 200 characters)`];
      return [];
    }
    return references.has(reference) ? [] : [`${rule.message} (unresolved or unchanged enforcement reference: ${reference})`];
  });
  return problems.concat(unknown);
}

type ReadGit = (args: string[], input?: string) => Buffer;

const lintConfigs = [".oxlintrc.json", ".oxlintrc.shape.json"];

function changedFiles(readGit: ReadGit, base: string, includeDeleted: boolean, head: string): { path: string; status: string }[] {
  const records = readGit([
    "diff", "--name-status", "-z", "--no-renames", includeDeleted ? "--diff-filter=ADMT" : "--diff-filter=AMT", base, head,
    "--", "src/", "scripts/", "tests/", "electron/", ...(includeDeleted ? lintConfigs : []),
  ]).toString("utf8").split("\0");
  const files: { path: string; status: string }[] = [];
  for (let index = 0; index < records.length - 1; index += 2) {
    const status = records[index];
    const path = records[index + 1];
    if (/\.tsx?$/u.test(path) || (includeDeleted && lintConfigs.includes(path))) files.push({ status, path });
  }
  return files;
}

export function changedTypeScriptFiles(readGit: ReadGit, base: string): { path: string; status: string }[] {
  return changedFiles(readGit, base, false, "HEAD");
}

function sourceReader(commit: string, paths: string[], readGit: ReadGit) {
  const sources = new Map<string, string>();
  if (paths.length) {
    const entries = readGit(["ls-tree", "-rz", commit, "--", ...paths]).toString("utf8").split("\0");
    const blobs = entries.filter(entry => entry.startsWith("100")).map(entry => {
      const tab = entry.indexOf("\t");
      return { path: entry.slice(tab + 1), oid: entry.slice(12, tab) };
    });
    const data = readGit(["cat-file", "--batch"], blobs.map(({ oid }) => `${oid}\n`).join(""));
    let offset = 0;
    for (const { path, oid } of blobs) {
      const newline = data.indexOf(10, offset);
      const header = data.toString("utf8", offset, newline).match(/^(\S+) blob (\d+)$/u);
      const end = newline + 1 + Number(header?.[2]);
      if (header?.[1] !== oid || data[end] !== 10) throw new Error(`Cannot read ${path} from ${commit}`);
      sources.set(path, data.toString("utf8", newline + 1, end));
      offset = end + 1;
    }
  }
  return (path: string): string => {
    const source = sources.get(path);
    if (source === undefined) throw new Error(`Cannot read ${path} from ${commit}`);
    return source;
  };
}

export function readChangedSources(readGit: ReadGit, base: string, head = "HEAD"): Change[] {
  const files = changedFiles(readGit, base, true, head);
  const before = sourceReader(base, files.filter(file => file.status !== "A").map(file => file.path), readGit);
  const after = sourceReader(head, files.filter(file => file.status !== "D").map(file => file.path), readGit);
  return files.map(({ path, status }) => ({
    path,
    before: status === "A" ? undefined : before(path),
    after: status === "D" ? "" : after(path),
  }));
}

export function draftProblems(readGit: ReadGit, base: string, draft: string, head: string): string[] {
  return draftReview(readGit, base, draft, head).problems;
}

export function draftReview(readGit: ReadGit, base: string, draft: string, head: string) {
  const files = readChangedSources(readGit, base, head);
  const rules = files.flatMap(file => deletedObligations(
    parseSource(file.path, file.before ?? ""), parseSource(file.path, file.after),
  ));
  const review: string[] = [];
  const candidates = rules.length || draft.includes("Obligation: ") ? changedProofs(files) : [];
  return { problems: missingProofs(rules, candidates, draft, review), review };
}
