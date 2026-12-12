import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse, postprocess, preprocess } from "micromark";

interface DraftOptions {
  issue?: string;
  draft?: string;
  owned: string[];
}

type Entries = Map<string, string>;

const baseline = /^tests\/architecture\/tooling\/helpers\/(?:source-size-ceilings|(?:shape|dead-code|duplication)-baseline)\.json$/u;

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("Expected a declaration object");
  return value;
}

function field(value: unknown, key: string): string {
  const item = record(value)[key];
  if (typeof item !== "string" || !item) throw new Error(`Invalid declaration field ${key}`);
  return item;
}

function baselineEntries(data: unknown): Entries {
  const entries: Entries = new Map();
  for (const [rule, counts] of Object.entries(record(data))) {
    if (rule === "roleBudgetVersion") continue;
    for (const [key, count] of Object.entries(record(counts))) {
      if (typeof count !== "number") throw new Error(`Invalid count for ${rule} ${key}`);
      entries.set(`${rule} ${key}`, String(count));
    }
  }
  return entries;
}

function addSettings(entries: Entries, prefix: string, settings: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(settings)) {
    const name = `${prefix}.${key}`;
    if (isRecord(value)) addSettings(entries, name, value);
    else entries.set(name, JSON.stringify(value));
  }
}

function inventoryEntries(data: unknown): Entries {
  const entries: Entries = new Map();
  const inventory = record(data);
  for (const key of ["architectureRoot", "testScript"]) {
    if (inventory[key] !== undefined) entries.set(key, field(inventory, key));
  }
  for (const group of ["guards", "repositoryChecks"]) {
    const rows = inventory[group];
    if (rows === undefined) continue;
    if (!Array.isArray(rows)) throw new Error(`Invalid ${group}`);
    for (const row of rows) entries.set(field(row, "name"), JSON.stringify(row));
  }
  if (inventory.coveragePolicy !== undefined) {
    addSettings(entries, "coveragePolicy", record(inventory.coveragePolicy));
  }
  if (inventory.rebuildRatchetActivation !== undefined) {
    const { requiredGuardNames: names, ...settings } = record(inventory.rebuildRatchetActivation);
    addSettings(entries, "rebuildRatchetActivation", settings);
    if (!Array.isArray(names)) throw new Error("Invalid requiredGuardNames");
    for (const name of names) {
      if (typeof name !== "string" || !name) throw new Error("Invalid required guard name");
      entries.set(`rebuildRatchetActivation.requiredGuardNames ${name}`, name);
    }
  }
  return entries;
}

function jsonEntries(path: string, data: unknown): Entries {
  if (baseline.test(path)) return baselineEntries(data);
  if (path === "docs/guard-inventory.json") return inventoryEntries(data);
  const entries: Entries = new Map();
  if (path.endsWith("/kept-comments.json")) {
    if (!Array.isArray(data)) throw new Error("Invalid kept comments");
    for (const row of data) entries.set(`${field(row, "path")} ${field(row, "text")}`, JSON.stringify(row));
  } else if (Array.isArray(data)) {
    for (const row of data) entries.set(typeof row === "string" ? row : JSON.stringify(row), JSON.stringify(row));
  } else return groupedEntries(record(data));
  return entries;
}

function groupedEntries(data: Record<string, unknown>): Entries {
  const entries: Entries = new Map();
  for (const [key, value] of Object.entries(data)) {
    if (!Array.isArray(value)) {
      entries.set(key, JSON.stringify(value));
      continue;
    }
    for (const row of value) entries.set(`${key} ${JSON.stringify(row)}`, JSON.stringify(row));
  }
  return entries;
}

function entriesAt(path: string, revision: string): Entries {
  if (path !== "docs/guard-inventory.json" && !(path.startsWith("tests/architecture/") && path.endsWith(".json"))) {
    return new Map();
  }
  return jsonEntries(path, JSON.parse(git("show", `${revision}:${path}`)));
}

function changes(path: string, before: Entries, after: Entries): string[] {
  const lines: string[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(key);
    const current = after.get(key);
    if (old === current) continue;
    if (baseline.test(path)) {
      lines.push(`${path} ${key} ${old ?? "added"} -> ${current ?? "removed"}`);
    } else {
      const action = !before.has(key) ? "added" : after.has(key) ? "changed" : "removed";
      lines.push(`${path} ${action} ${key}`);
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
    const before = delta[i] === "A" ? new Map<string, string>() : entriesAt(path, base);
    const after = delta[i] === "D" ? new Map<string, string>() : entriesAt(path, "HEAD");
    const lines = changes(path, before, after);
    if (!lines.length && (path.startsWith("tests/architecture/") || implied.has(path))) lines.push(path);
    for (const line of lines) required.set(line, path);
  }
  return { required, implied };
}

function visibleLines(body: string): string[] {
  const lines = body.split(/\r?\n/u);
  const hidden = new Set(["codeFenced", "codeIndented", "definition", "htmlFlow", "htmlText"]);
  const events = postprocess(parse().document().write(preprocess()(body, "utf8", true)));
  for (const [action, token] of events) {
    if (action !== "enter") continue;
    const multilineSpan = token.type === "codeText" && token.start.line !== token.end.line;
    if (hidden.has(token.type) || multilineSpan) lines.fill("", token.start.line - 1, token.end.line);
  }
  return lines;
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
  const body = visibleLines(readFileSync(options.draft, "utf8"));
  const closing = body.filter(line => /^Closes #\d+[ \t]*$/u.test(line));
  const expected = `Closes #${options.issue}`;
  const problems = closing.length === 1 && closing[0].trim() === expected ? [] : [`expected only ${expected}`];
  const lines = body.map(line => line.trim().replace(/^[-*] +/u, "").replace(/^`(.*)`$/u, "$1"));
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
