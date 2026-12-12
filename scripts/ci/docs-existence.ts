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

interface Tree {
  has: (path: string) => boolean;
  hasName: (path: string) => boolean;
}

interface Mention {
  path: string;
  found: boolean;
  resolved?: string[];
}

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

function readTree(tracked: readonly string[]): Tree {
  const entries = new Set(tracked.flatMap((file) => [file, ...folders(posix.dirname(file)).map((folder) => folder.slice(0, -1))]));
  const names = new Set([...entries].flatMap((entry) => entry.split("/").map((_, index, parts) => parts.slice(index).join("/"))));
  const match = (set: ReadonlySet<string>, path: string): boolean => {
    const bare = path.replace(/\/+$/u, "");
    if (!/[<*]/u.test(bare)) return set.has(bare);
    const wanted = pattern(bare);
    return [...set].some((entry) => wanted.test(entry));
  };
  return { has: (path) => match(entries, path), hasName: (path) => match(names, path) };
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

function draftBase(base: string): string {
  if (base === "HEAD^1") {
    return git("rev-parse", "HEAD^1").trim();
  }
  return git("merge-base", `origin/${base}`, "HEAD").trim();
}

function* activeLines(body: string): Generator<string> {
  let fence = "";
  let comment = false;
  for (const line of body.split(/\r?\n/u)) {
    if (fence) {
      const marker = line.trim();
      if (marker.startsWith(fence) && [...marker].every((char) => char === fence[0])) fence = "";
      continue;
    }
    if (!comment) fence = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1] ?? "";
    if (fence) continue;
    let visible = "";
    for (const part of line.split(/(<!--|-->)/u)) {
      if (part === "<!--") comment = true;
      else if (part === "-->") comment = false;
      else if (!comment) visible += part;
    }
    if (!/^(?: {4}|\t)/u.test(visible)) yield visible;
  }
}

function exemptions(body: string): Set<string> {
  const pages = new Set<string>();
  for (const line of activeLines(body)) {
    if (!/^\s*Docs unaffected:/iu.test(line)) continue;
    const [, page = "", reason = ""] = /^Docs unaffected:\s*`?(docs\/reference\/[^\s`]+\.md)`?\s+—\s+(.+)$/u.exec(line.trim()) ?? [];
    const words = reason.replace(/<[^>]+>|`[^`]*`/gu, "").split(/\s+/u).filter((word) => /\p{L}/u.test(word));
    if (words.length < 3 || /^specific reason of at least three words[.!]?$/iu.test(reason)) {
      throw new Error(`Expected Docs unaffected: docs/reference/<page>.md — <specific reason of at least three words> (${line})`);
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
  for (const [path] of prose.matchAll(/(?<![\w./-])(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]+\b/giu)) paths.push(path);
  return paths.flatMap((path) => [posix.normalize(path), posix.join(folder, path)]);
}

function passages(text: string) {
  let folder = "";
  const result: { text: string; line: number; folder: string }[] = [];
  let pending = "";
  let start = 1;
  function flush(): void {
    if (pending) result.push({ text: pending, line: start, folder });
    pending = "";
  }
  for (const [index, line] of text.split("\n").entries()) {
    const row = line.startsWith("|");
    if (row || /^(?:\s*$|#|[-*] |\d+\. )/u.test(line)) flush();
    if (line.startsWith("#")) folder = "";
    folder = /relative to `([^`]+\/)`/u.exec(line)?.[1] ?? folder;
    const parts = row ? [line] : line.split(/(?<=[.!?])\s+/u);
    for (const part of parts) {
      if (!pending) start = index + 1;
      pending = `${pending} ${part}`.trim().replace(/\s+/gu, " ");
      if (/[.!?]$/u.test(pending)) flush();
    }
    if (row || line.startsWith("#")) flush();
  }
  flush();
  return result;
}

function mapChanges(revision: string, rows: ReturnType<typeof passages>, changed: ReadonlySet<string>): Map<string, string> {
  const tree = readTree(git("ls-tree", "-rz", "--name-only", revision).split("\0").filter(Boolean));
  const matches = new Map<string, string>();
  for (const { text, folder } of rows) {
    if (!text.startsWith("|")) continue;
    for (const { path, resolved, found } of rowMentions(text, folder, tree)) {
      if (!found) continue;
      const match = resolved === undefined
        ? [...changed].find((file) => file.endsWith(`/${path}`) && tree.has(file))
        : resolved.find((file) => changed.has(file));
      if (match) matches.set(text, match);
    }
  }
  return matches;
}

function impactProblems(page: string, base: string, changed: ReadonlySet<string>): string[] {
  const current = passages(git("show", `HEAD:${page}`));
  const previous = changed.has(page) ? passages(git("show", `${base}:${page}`)) : current;
  const rows = page === MAP
    ? new Map([...mapChanges(base, previous, changed), ...mapChanges("HEAD", current, changed)])
    : new Map<string, string>();
  const retained = new Set(previous.map(({ text }) => text));
  const problems: string[] = [];
  for (const { text, line, folder } of current) {
    if (!text || !retained.has(text)) continue;
    const path = rows.get(text) ?? passagePaths(page, text, folder).find((candidate) => changed.has(candidate));
    if (path) problems.push(`${page}:${line}: ${path} changed. Update this passage or explain with Docs unaffected: ${page} — <reason>. ${text}`);
  }
  return problems;
}

function draftProblems(body: string, branch: string): string[] {
  const exempt = exemptions(body);
  const base = draftBase(branch);
  const changed = new Set(git("diff", "--no-renames", "--name-only", "-z", base, "HEAD").split("\0").filter(Boolean));
  const pages = git("ls-tree", "-rz", "--name-only", base, "--", "docs/reference/").split("\0");
  const head = new Set(git("ls-tree", "-rz", "--name-only", "HEAD", "--", "docs/reference/").split("\0"));
  return pages.filter((page) => page.endsWith(".md") && head.has(page) && !exempt.has(page))
    .flatMap((page) => impactProblems(page, base, changed));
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
