import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parse, postprocess, preprocess } from "micromark";

interface DraftOptions {
  issue?: string;
  draft?: string;
  owned: string[];
}

type Entries = Map<string, unknown>;

const baseline = /^tests\/architecture\/tooling\/helpers\/(?:source-size-ceilings|(?:shape|dead-code|duplication)-baseline)\.json$/u;

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function rowIdentity(row: unknown): string | undefined {
  if (typeof row === "string") return row;
  if (!isRecord(row)) return undefined;
  if (typeof row.name === "string") return row.name;
  if (typeof row.path === "string" && typeof row.text === "string") return `${row.path} ${row.text}`;
  return undefined;
}

function collectRows(entries: Entries, pointer: string, rows: unknown[]): boolean {
  const identities = rows.map(rowIdentity);
  if (!identities.every(id => id !== undefined) || new Set(identities).size !== rows.length) return false;
  for (const [index, identity] of identities.entries()) {
    const key = pointer ? `${pointer} ${identity}` : identity;
    entries.set(key, rows[index]);
  }
  return true;
}

function collectEntries(entries: Entries, pointer: string, value: unknown): void {
  const children = Array.isArray(value) || isRecord(value) ? Object.entries(value) : [];
  if (!children.length) {
    entries.set(pointer, value);
    return;
  }
  if (Array.isArray(value) && collectRows(entries, pointer, value)) return;
  for (const [key, child] of children) {
    const segment = key.replaceAll("~", "~0").replaceAll("/", "~1");
    collectEntries(entries, `${pointer}/${segment}`, child);
  }
}

function baselineKey(pointer: string): string {
  const parts = pointer.split("/");
  if (parts.length !== 3) return pointer;
  return parts.slice(1).map(part => part.replaceAll("~1", "/").replaceAll("~0", "~")).join(" ");
}

function entriesAt(path: string, revision: string): Entries {
  if (path !== "docs/guard-inventory.json" && !(path.startsWith("tests/architecture/") && path.endsWith(".json"))) {
    return new Map();
  }
  const entries: Entries = new Map();
  collectEntries(entries, "", JSON.parse(git("show", `${revision}:${path}`)));
  return entries;
}

function changes(path: string, before: Entries, after: Entries): string[] {
  const lines: string[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(key);
    const current = after.get(key);
    if (isDeepStrictEqual(old, current)) continue;
    if (baseline.test(path)) {
      const from = before.has(key) ? JSON.stringify(old) : "added";
      const to = after.has(key) ? JSON.stringify(current) : "removed";
      lines.push(`${path} ${baselineKey(key)} ${from} -> ${to}`);
    } else {
      const action = !before.has(key) ? "added" : after.has(key) ? "changed" : "removed";
      lines.push(`${path} ${action} ${key || '""'}`);
    }
  }
  return lines;
}

function declarations(owned: string[]) {
  const base = git("merge-base", "origin/development", "HEAD").trim();
  const delta = git("diff", "--no-renames", "--name-status", "-z", base, "HEAD", "--").split("\0");
  const exclusions = owned.map(pattern => `:(exclude,glob)${pattern}`);
  const implied = new Set(git("diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--", ".", ...exclusions).split("\0"));
  const required = new Map<string, string>();
  for (let i = 0; i < delta.length - 1; i += 2) {
    const path = delta[i + 1];
    const before: Entries = delta[i] === "A" ? new Map() : entriesAt(path, base);
    const after: Entries = delta[i] === "D" ? new Map() : entriesAt(path, "HEAD");
    const lines = changes(path, before, after);
    if (!lines.length && (path.startsWith("tests/architecture/") || implied.has(path))) lines.push(path);
    for (const line of lines) required.set(line, path);
  }
  return { required, implied };
}

const textBlocks = new Set(["paragraph", "atxHeadingText", "setextHeadingText"]);
const textContainers = new Set([
  "emphasis", "emphasisText", "strong", "strongText", "link", "label", "labelText", "characterEscape",
]);

function visibleLines(body: string): string[] {
  const lines: string[] = [];
  const ancestors: string[] = [];
  const events = postprocess(parse().document().write(preprocess()(body, "utf8", true)));
  for (const [action, token, context] of events) {
    if (action === "exit") {
      ancestors.pop();
      continue;
    }
    if (token.type === "data" || token.type === "characterEscapeValue") {
      const block = ancestors.findLastIndex(type => textBlocks.has(type));
      if (block >= 0 && ancestors.slice(block + 1).every(type => textContainers.has(type))) {
        const line = token.start.line - 1;
        lines[line] = (lines[line] ?? "") + context.sliceSerialize(token);
      }
    }
    ancestors.push(token.type);
  }
  return lines.map(line => line.trim());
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
  const lines = visibleLines(readFileSync(options.draft, "utf8"));
  const closing = lines.filter(line => /^Closes #\d+[ \t]*$/u.test(line));
  const expected = `Closes #${options.issue}`;
  const problems = closing.length === 1 && closing[0].trim() === expected ? [] : [`expected only ${expected}`];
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
