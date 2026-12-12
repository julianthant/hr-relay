import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAP = "docs/reference/codebase-structure.md";
const INDEX = "docs/README.md";
const NPM_RUN = /\bnpm run (?:-[\w-]+ )*["']?([A-Za-z0-9:_.-]*)([<$*{]?)/gu;
const PATH_SHAPE = /^[A-Za-z0-9_.<>{},*/-]+$/u;
const FILE_TYPE = /\.(?:cjs|cmd|css|html|js|json|md|mjs|ps1|sh|ts|tsx|yml)$/u;
const UNTRACKED = /^(?:\.work|dist|node_modules)\/|\.local\.json$/u;

interface DocsInput {
  texts: Readonly<Record<string, string>>;
  tracked: readonly string[];
  scripts: readonly string[];
}

type Tree = ReturnType<typeof readTree>;
interface Passage { text: string; line: number; folder: string; section: string; ordinal: number }
interface Mention { path: string; found: boolean; resolved?: string[] }

function required(texts: DocsInput["texts"], file: string): string {
  const text = texts[file];
  if (text === undefined) throw new Error(`docs-existence: ${file} was not read`);
  return text;
}

function namesScript(name: string, placeholder: boolean, scripts: readonly string[]): boolean {
  if (placeholder) return scripts.some((script) => script.startsWith(name));
  const exact = name.replace(/[.:]+$/u, "");
  return exact === "" || scripts.includes(exact);
}

function scriptProblems({ texts, scripts }: DocsInput): string[] {
  const problems: string[] = [];
  for (const [file, text] of Object.entries(texts)) {
    for (const [, name = "", mark = ""] of text.matchAll(NPM_RUN)) {
      if (!namesScript(name, mark !== "", scripts)) problems.push(`${file}: npm run ${name} names no script in package.json`);
    }
  }
  return problems;
}

function linkedPages(index: string, text: string): string[] {
  return [...text.matchAll(/\]\(([^)\s#]+)(?:#[^)\s]*)?\)/gu)].map(([, target = ""]) => posix.join(posix.dirname(index), target));
}

function indexProblems({ texts, tracked }: DocsInput): string[] {
  const root = linkedPages(INDEX, required(texts, INDEX));
  return tracked
    .filter((page) => page.startsWith("docs/") && page.endsWith(".md") && page !== INDEX)
    .filter((page) => {
      const folder = `${posix.dirname(page)}/README.md`;
      const local = folder === page || folder === INDEX || !tracked.includes(folder) ? [] : linkedPages(folder, required(texts, folder));
      return !root.includes(page) && !local.includes(page);
    })
    .map((page) => `${page}: no row in ${INDEX} or its folder's README.md`);
}

function folders(path: string): string[] {
  const parts = path.split("/").filter((part) => part !== "");
  return parts.map((_, index) => `${parts.slice(0, index + 1).join("/")}/`);
}

function pattern(path: string): RegExp {
  const literal = path.split(/<[^>]*>|\*/u).map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"));
  return new RegExp(`^${literal.join("[^/]*")}$`, "u");
}

function readTree(tracked: readonly string[]) {
  const entries = new Set(tracked.flatMap((file) => [file, ...folders(posix.dirname(file)).map((folder) => folder.slice(0, -1))]));
  const suffixes = new Map<string, string | undefined>();
  for (const entry of entries) {
    for (const name of entry.split("/").map((_, index, parts) => parts.slice(index).join("/"))) {
      suffixes.set(name, suffixes.has(name) ? undefined : entry);
    }
  }
  const match = (set: ReadonlySet<string> | ReadonlyMap<string, string | undefined>, path: string): boolean => {
    const bare = path.replace(/\/+$/u, "");
    if (!/[<*]/u.test(bare)) return set.has(bare);
    const wanted = pattern(bare);
    return [...set.keys()].some((entry) => wanted.test(entry));
  };
  const unique = (path: string) => path.endsWith("/") ? suffixes.get(path.slice(0, -1))?.concat("/") : suffixes.get(path);
  return { has: (path: string) => match(entries, path), hasName: (path: string) => match(suffixes, path), unique };
}

function expand(token: string): string[] {
  const braces = /\{([^{}]*)\}/u.exec(token);
  if (!braces) return [token];
  const [whole, choices = ""] = braces;
  return choices.split(",").flatMap((choice) => expand(token.replace(whole, choice)));
}

function mapPaths(text: string): string[] {
  return [...text.matchAll(/`([^`]+)`/gu)]
    .map(([, token = ""]) => token)
    .filter((token) => PATH_SHAPE.test(token) && (token.endsWith("/") || FILE_TYPE.test(token)) && !UNTRACKED.test(token))
    .flatMap(expand);
}

function rowMentions(line: string, base: string, tree: Tree): Mention[] {
  const [, first = "", ...rest] = line.split(/(?<!\\)\|/u);
  const owners = mapPaths(first);
  const siblings = owners.map((path) => `${posix.dirname(base + path)}/`);
  const locate = (path: string, roots: string[]): Mention => {
    const resolved = roots.map((root) => root + path).filter(tree.has);
    return { path, resolved, found: resolved.length > 0 };
  };
  const column = owners.map((path) => locate(path, [base, "", ...siblings]));
  const near = owners.flatMap((path) => folders(path.endsWith("/") ? base + path : posix.dirname(base + path)));
  const roots = [...near, base, "", "src/"];
  const described = mapPaths(rest.join("|")).map((path) => {
    const mention = locate(path, roots);
    if (mention.found || path.replace(/\/$/u, "").includes("/")) return mention;
    return { path, found: tree.hasName(path) };
  });
  return [...column, ...described];
}

function mapProblems({ texts, tracked }: DocsInput): string[] {
  const tree = readTree(tracked);
  const problems: string[] = [];
  let section = "";
  let base = "";
  for (const line of required(texts, MAP).split("\n")) {
    const heading = /^#+ (.+)$/u.exec(line)?.[1];
    if (heading !== undefined) {
      section = heading;
      base = "";
    }
    base = /relative to `([^`]+\/)`/u.exec(line)?.[1] ?? base;
    const mentions = line.startsWith("|")
      ? rowMentions(line, base, tree)
      : mapPaths(line).map((path) => ({ path, found: tree.hasName(path) }));
    for (const { path, found } of mentions) {
      if (!found) problems.push(`${MAP}: ${section}: ${path} is not in the tree`);
    }
  }
  return problems;
}

export function checkDocsExistence(input: DocsInput): string[] {
  return [...scriptProblems(input), ...indexProblems(input), ...mapProblems(input)];
}

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

function* declarations(body: string) {
  let closing: RegExp | undefined;
  for (const [index, line] of body.split(/\r?\n/u).entries()) {
    if (/Docs unaffected/iu.test(line)) yield { line, index, blocked: closing !== undefined };
    if (closing) {
      if (closing.test(line)) closing = undefined;
      continue;
    }
    const fence = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    const tag = /^ {0,3}<(pre|code|script|style|textarea|template)\b/iu.exec(line)?.[1];
    if (fence) closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`, "u");
    else if (tag) closing = new RegExp(`</${tag}\\s*>`, "iu");
    else if (line.replace(/<!--[\s\S]*?-->/gu, "").includes("<!--")) closing = /-->/u;
    if (tag && closing?.test(line)) closing = undefined;
  }
}

function exemptions(body: string): Set<string> {
  const pages = new Set<string>();
  for (const { line, index, blocked } of declarations(body)) {
    const error = `Invalid Docs unaffected declaration on line ${index + 1}: ${line}`;
    if (blocked || !line.startsWith("Docs unaffected:") || /Docs unaffected/iu.test(line.slice("Docs unaffected:".length))) {
      throw new Error(error);
    }
    const visible = line.split("<!--")[0] ?? "";
    const [, page = "", reason = ""] = /^Docs unaffected:\s*`?(docs\/reference\/[^\s`]+\.md)`?\s+—\s+(.+)$/u.exec(visible) ?? [];
    const words = reason.replace(/<[^>]+>|`[^`]*`/gu, "").split(/\s+/u).filter((word) => /\p{L}/u.test(word));
    const placeholder = /\b(?:to[ -]?do|tbd|fixme|xxx|placeholder|lorem ipsum|specific reason of at least three words)\b/iu;
    const prompt = /^(?:add|enter|insert|provide|write|replace|fill in)\b.*\b(?:reason|explanation|here|this)\b/iu;
    if (words.length < 3 || placeholder.test(reason) || prompt.test(reason)) {
      throw new Error(`${error}. Expected Docs unaffected: docs/reference/<page>.md — <specific reason of at least three words>`);
    }
    pages.add(page);
  }
  return pages;
}

function passagePaths(page: string, text: string, folder: string): string[] {
  const paths = mapPaths(text);
  for (const [, target = ""] of text.matchAll(/\]\(<?([^\s)>?#]+)/gu)) {
    if (/^(?:[a-z]+:|\/\/)/iu.test(target)) continue;
    const path = decodeURIComponent(target);
    paths.push(path.startsWith("/") ? path.slice(1) : posix.join(posix.dirname(page), path));
  }
  const prose = text.replace(/\]\([^)]+\)/gu, "").replace(/https?:\/\/\S+/gu, "");
  for (const [name] of prose.matchAll(/(?<![\w./-])[\w.-]+\.[a-z0-9]+\b/giu)) {
    if (FILE_TYPE.test(name)) paths.push(name);
  }
  for (const [path] of prose.matchAll(/(?<![\w./-])(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]+\b/giu)) paths.push(path);
  return paths.flatMap((path) => [posix.normalize(path), posix.join(folder, path)]);
}

function passages(text: string) {
  let headings: string[] = [];
  const result: Passage[] = [];
  let ordinal = 0;
  let folder = "", pending = "";
  let start = 1;
  function flush(): void {
    if (pending) result.push({ text: pending, line: start, folder, section: JSON.stringify(headings), ordinal });
    pending = "";
  }
  for (const [index, line] of text.split("\n").entries()) {
    const row = line.startsWith("|");
    if (row || /^(?:\s*$|#|[-*] |\d+\. )/u.test(line)) flush();
    const marker = /^#+/u.exec(line)?.[0];
    if (marker) {
      ordinal += 1;
      folder = "";
      const title = line.trim().replace(/\s+#+$/u, "").replace(/\s+/gu, " ");
      headings = [...headings.filter((heading) => !heading.startsWith(marker)), title];
    }
    folder = /relative to `([^`]+\/)`/u.exec(line)?.[1] ?? folder;
    for (const part of row ? [line] : line.split(/(?<=[.!?])\s+/u)) {
      if (!pending) start = index + 1;
      pending = `${pending} ${part}`.trim().replace(/\s+/gu, " ");
      if (/[.!?]$/u.test(pending)) flush();
    }
    if (row || marker) flush();
  }
  flush();
  return result;
}

function changedPassages(page: string, [input, other]: [Passage[], Passage[]], tree: Tree, changed: ReadonlyMap<string, string>) {
  const sections = new Set(other.map(({ section }) => section));
  return input.map(({ text, folder, line, section, ordinal }) => {
    const key = JSON.stringify([sections.has(section) ? section : ordinal, folder, text]);
    const row = page === MAP && text.startsWith("|") ? rowMentions(text, folder, tree) : [];
    const paths = [...row.flatMap((mention) => mention.resolved ?? []), ...passagePaths(page, text, folder)];
    const matches = paths.map((name) => tree.has(name) ? name : tree.unique(name))
      .flatMap((name) => name === undefined ? [] : changed.get(name.replace(/\/+$/u, "")) ?? []);
    return { key, text, line, path: matches.find((name) => !name.endsWith("/")) ?? matches[0] };
  });
}

function draftProblems(body: string, branch: string): string[] {
  const exempt = exemptions(body);
  const base = (branch === "HEAD^1" ? git("rev-parse", branch) : git("merge-base", `origin/${branch}`, "HEAD")).trim();
  const diff = git("diff", "--no-renames", "--name-only", "-z", base, "HEAD").split("\0").filter(Boolean);
  const changed = new Map(diff.map((path) => [path, path]));
  const files = (ref: string) => git("ls-tree", "-rz", "--name-only", ref).split("\0").filter(Boolean);
  const baseFiles = files(base);
  const headFiles = new Set(files("HEAD"));
  const before = readTree(baseFiles);
  const after = readTree([...headFiles]);
  for (const folder of new Set(diff.flatMap((file) => folders(posix.dirname(file))))) {
    if (before.has(folder) !== after.has(folder)) changed.set(folder.slice(0, -1), folder);
  }
  const problems: string[] = [];
  for (const page of baseFiles) {
    if (!/^docs\/reference\/.+\.md$/u.test(page) || !headFiles.has(page) || exempt.has(page)) continue;
    const current = passages(git("show", `HEAD:${page}`));
    const original = changed.has(page) ? passages(git("show", `${base}:${page}`)) : current;
    const retained = new Map(changedPassages(page, [original, current], before, changed).map(({ key, path }) => [key, path]));
    for (const row of changedPassages(page, [current, original], after, changed)) {
      const path = row.path ?? retained.get(row.key);
      if (!path || !retained.has(row.key)) continue;
      problems.push(`${page}:${row.line}: ${path} changed. Update this passage or explain with Docs unaffected: ${page} — <reason>. ${row.text}`);
    }
  }
  return problems;
}

function existenceProblems(): string[] {
  const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter((file) => file !== "");
  const read = tracked.filter((file) => file.endsWith(".md") || file.startsWith("scripts/"));
  const texts = Object.fromEntries(read.map((file) => [file, readFileSync(file, "utf8")]));
  const manifest: unknown = JSON.parse(readFileSync("package.json", "utf8"));
  const scripts = typeof manifest === "object" && manifest !== null && "scripts" in manifest ? manifest.scripts : undefined;
  if (typeof scripts !== "object" || scripts === null) throw new Error("docs-existence: package.json has no scripts object");
  return checkDocsExistence({ texts, tracked, scripts: Object.keys(scripts) });
}

function main(): void {
  const [, , option, draft, base = "development"] = process.argv;
  const problems = option === "--draft" && draft !== undefined
    ? draftProblems(readFileSync(draft === "-" ? 0 : draft, "utf8"), base)
    : existenceProblems();
  if (problems.length === 0) return;
  process.stderr.write(`${problems.join("\n")}\n`);
  process.exitCode = 1;
}

const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === resolve(entry)) main();
