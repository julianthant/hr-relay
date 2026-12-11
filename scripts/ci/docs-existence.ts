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
  const column = owners.map((path) => ({ path, found: [base, "", ...siblings].some((folder) => tree.has(folder + path)) }));
  const near = owners.flatMap((path) => folders(path.endsWith("/") ? base + path : posix.dirname(base + path)));
  const roots = [...near, base, "", "src/"];
  const described = mapPaths(rest.join("|")).map((path) => ({
    path,
    found: path.replace(/\/$/u, "").includes("/") ? roots.some((folder) => tree.has(folder + path)) : tree.hasName(path),
  }));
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

function main(): void {
  const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter((file) => file !== "");
  const read = tracked.filter((file) => file.endsWith(".md") || file.startsWith("scripts/"));
  const texts = Object.fromEntries(read.map((file) => [file, readFileSync(file, "utf8")]));
  const manifest: unknown = JSON.parse(readFileSync("package.json", "utf8"));
  const scripts = typeof manifest === "object" && manifest !== null && "scripts" in manifest ? manifest.scripts : undefined;
  if (typeof scripts !== "object" || scripts === null) throw new Error("docs-existence: package.json has no scripts object");
  const problems = checkDocsExistence({ texts, tracked, scripts: Object.keys(scripts) });
  if (problems.length === 0) return;
  process.stderr.write(`${problems.join("\n")}\n`);
  process.exitCode = 1;
}

const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === resolve(entry)) main();
