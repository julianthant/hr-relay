import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { decodeHTMLStrict } from "entities";
import { parse, postprocess, preprocess } from "micromark";

interface DraftOptions {
  issue?: string;
  draft?: string;
  owned: string[];
}

const baseline = /^tests\/architecture\/tooling\/helpers\/(?:source-size-ceilings|(?:shape|dead-code|duplication)-baseline)\.json$/u;

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const rowKeys = [
  ["folder"], ["importer", "target"], ["binding"], ["path", "title", "line"],
  ["path", "text"], ["system", "legacyKey"], ["name"],
];

function identityFields(row: Record<string, unknown>) {
  return rowKeys.find(keys => keys.every(key => typeof row[key] === "string"));
}

function rowIdentity(row: unknown): string | undefined {
  if (typeof row === "string") return JSON.stringify(["string", row]);
  if (!isRecord(row)) return undefined;
  const fields = identityFields(row);
  return fields && JSON.stringify([fields, ...fields.map(key => row[key])]);
}

function displayPart(part: string): string {
  return !part || /[\s"]/u.test(part) ? JSON.stringify(part) : part;
}

function rowLabel(row: unknown): string {
  if (typeof row === "string") return displayPart(row);
  if (!isRecord(row)) throw new Error("Expected a keyed inventory row");
  const keys = identityFields(row);
  if (!keys) throw new Error("Missing inventory row identity");
  return keys.map((key, index) => {
    const value = row[key];
    if (typeof value !== "string") throw new Error(`Missing row field ${key}`);
    return index === keys.length - 1 && index > 0 ? value : displayPart(value);
  }).join(" ");
}

interface Change {
  pointer: string;
  old: unknown;
  current: unknown;
  row?: string;
}

function compareRow(pointer: string, row: string, old: unknown, current: unknown): Change[] {
  if (isRecord(old) && isRecord(current) && typeof old.folder === "string") {
    const { frozenImports: previous, ...left } = old;
    const { frozenImports: next, ...right } = current;
    const changes = compare("/frozenImports", previous, next).map(change => ({
      ...change, pointer, row: [row, change.pointer, change.row].filter(Boolean).join(" "),
    }));
    if (!isDeepStrictEqual(left, right)) changes.push({ pointer, row, old, current });
    return changes;
  }
  return [{ pointer, row, old, current }];
}

function compareRows(pointer: string, before: unknown[], after: unknown[]): Change[] | undefined {
  const left = Map.groupBy(before, rowIdentity);
  const right = Map.groupBy(after, rowIdentity);
  if (left.has(undefined) || right.has(undefined)) return undefined;
  const changes: Change[] = [];
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const remaining = right.get(key) ?? [];
    const previous = left.get(key) ?? [];
    const repeated = Math.max(previous.length, remaining.length) > 1;
    const removed = previous.filter(row => {
      const match = remaining.findIndex(candidate => isDeepStrictEqual(row, candidate));
      if (match < 0) return true;
      remaining.splice(match, 1);
      return false;
    });
    for (let i = 0; i < Math.max(removed.length, remaining.length); i++) {
      const label = rowLabel(removed[i] ?? remaining[i]);
      const row = repeated ? `${label} [${i + 1}]` : label;
      changes.push(...compareRow(pointer, row, removed[i], remaining[i]));
    }
  }
  return changes;
}

function compare(pointer: string, old: unknown, current: unknown): Change[] {
  if (isDeepStrictEqual(old, current)) return [];
  const replacement = [{ pointer, old, current }];
  const arrays = Array.isArray(old) || Array.isArray(current);
  const valid = (value: unknown) => value === undefined || (arrays ? Array.isArray(value) : isRecord(value));
  if (!valid(old) || !valid(current)) return replacement;
  const left = old ?? [];
  const right = current ?? [];
  if (Array.isArray(left) && Array.isArray(right) && (left.length || right.length)) {
    const rows = compareRows(pointer, left, right);
    if (rows) return rows;
  }
  const before = new Map<string, unknown>(Object.entries(left));
  const after = new Map<string, unknown>(Object.entries(right));
  const keys = new Set([...before.keys(), ...after.keys()]);
  if (!keys.size) return replacement;
  return [...keys].flatMap(key => {
    const segment = key.replaceAll("~", "~0").replaceAll("/", "~1");
    return compare(`${pointer}/${segment}`, before.get(key), after.get(key));
  });
}

function baselineKey(pointer: string): string {
  const parts = pointer.split("/");
  if (parts.length !== 3) return displayPart(pointer);
  return parts.slice(1).map(part => part.replaceAll("~1", "/").replaceAll("~0", "~")).join(" ");
}

function changes(path: string, base: string, status: string): string[] {
  if (path !== "docs/guard-inventory.json" && !(path.startsWith("tests/architecture/") && path.endsWith(".json"))) {
    return [];
  }
  const before: unknown = status === "A" ? undefined : JSON.parse(git("show", `${base}:${path}`));
  const after: unknown = status === "D" ? undefined : JSON.parse(git("show", `HEAD:${path}`));
  return compare("", before, after).map(({ pointer, old, current, row }) => {
    if (baseline.test(path)) {
      const from = old === undefined ? "added" : JSON.stringify(old);
      const to = current === undefined ? "removed" : JSON.stringify(current);
      return `${path} ${baselineKey(pointer)} ${from} -> ${to}`;
    }
    const action = old === undefined ? "added" : current === undefined ? "removed" : "changed";
    const label = row && !pointer ? row : [displayPart(pointer), row].filter(Boolean).join(" ");
    return `${path} ${action} ${label}`;
  });
}

function declarations(owned: string[]) {
  const base = git("merge-base", "origin/development", "HEAD").trim();
  const delta = git("diff", "--no-renames", "--name-status", "-z", base, "HEAD", "--").split("\0");
  const exclusions = owned.map(pattern => `:(exclude,glob)${pattern}`);
  const implied = new Set(git("diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--", ".", ...exclusions).split("\0"));
  const required = new Map<string, string>();
  for (let i = 0; i < delta.length - 1; i += 2) {
    const path = delta[i + 1];
    const lines = changes(path, base, delta[i]);
    if (!lines.length && (path.startsWith("tests/architecture/") || implied.has(path))) lines.push(path);
    for (const line of lines) required.set(line, path);
  }
  return { required, implied };
}

const interruptions = new Set(["codeText", "htmlText", "image", "autolink"]);
const textTokens = new Set(["data", "characterEscapeValue", "characterReference"]);
const textBlocks = new Set(["paragraph", "atxHeadingText", "setextHeadingText"]);
const textContainers = new Set([
  "emphasis", "emphasisText", "strong", "strongText", "link", "label", "labelText", "characterEscape",
]);

function visibleContext(ancestors: string[]): boolean {
  const block = ancestors.findLastIndex(type => textBlocks.has(type));
  return block >= 0 && ancestors.slice(block + 1).every(type => textContainers.has(type));
}

function visibleLines(body: string) {
  const closing: string[] = [];
  const endOfLine = /[ \t]*(?:\r?\n|$)/uy;
  const lines: string[] = [];
  const ancestors: string[] = [];
  const events = postprocess(parse().document().write(preprocess()(body, "utf8", true)));
  for (const [action, token, context] of events) {
    if (action === "exit") {
      ancestors.pop();
      continue;
    }
    const visible = visibleContext(ancestors);
    const line = token.start.line - 1;
    if (visible && interruptions.has(token.type)) {
      lines[line] = (lines[line] ?? "") + "\n";
    }
    if (visible && textTokens.has(token.type)) {
      const source = context.sliceSerialize(token);
      const text = token.type === "characterReference" ? decodeHTMLStrict(source) : source;
      lines[line] = (lines[line] ?? "") + text;
      endOfLine.lastIndex = token.end.offset;
      if (token.type === "data" && token.start.column === 1 && /^Closes #\d+[ \t]*$/u.test(text) && endOfLine.test(body)) {
        closing.push(text.trim());
      }
    }
    ancestors.push(token.type);
  }
  return { lines: lines.map(line => line.trim()), closing };
}

function hasReason(lines: string[], path: string, required: Map<string, string>): boolean {
  return lines.some((line, index) => {
    if (line !== path && required.get(line) !== path) return false;
    return /^Reason:[ \t]+\S/u.test(lines[index + 1] ?? "");
  });
}

export function draftProblems(options: DraftOptions): string[] {
  if (!options.issue || !/^[1-9]\d*$/u.test(options.issue)) return ["expected --issue <number>"];
  if (!options.draft) return ["expected --draft <path>"];
  const { lines, closing } = visibleLines(readFileSync(options.draft, "utf8"));
  const expected = `Closes #${options.issue}`;
  const problems = closing.length === 1 && closing[0] === expected ? [] : [`expected only ${expected}`];
  const { required, implied } = declarations(options.owned);
  const present = new Set(lines);
  const needsReason = new Set<string>();
  for (const [declaration, path] of required) {
    if (!present.has(declaration)) problems.push(`missing ${declaration}`);
    else if (implied.has(path)) needsReason.add(path);
  }
  for (const path of needsReason) {
    if (!hasReason(lines, path, required)) problems.push(`missing reason for ${path}`);
  }
  return problems;
}
