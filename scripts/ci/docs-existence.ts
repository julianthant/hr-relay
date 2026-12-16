import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { draftLines, markdownPage } from "./markdown-tree.ts";
import { isDocsImpactTrigger } from "./names-check.ts";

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

type PageLine = ReturnType<typeof markdownPage>["lines"][number];
type Fragments = PageLine["fragments"];
type Tree = ReturnType<typeof readTree>;
interface Mention { path: string; found: boolean; resolved?: string }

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
    const content = file.endsWith(".md") ? markdownPage(text).scripts.join("\n") : text;
    for (const [, name = "", mark = ""] of content.matchAll(NPM_RUN)) {
      if (!namesScript(name, mark !== "", scripts)) problems.push(`${file}: npm run ${name} names no script in package.json`);
    }
  }
  return problems;
}

function linkedPages(index: string, text: string): string[] {
  return markdownPage(text).lines.flatMap(line => linkPaths(index, line.links));
}

function indexProblems({ texts, tracked }: DocsInput): string[] {
  const root = linkedPages(INDEX, required(texts, INDEX));
  const folders = new Map<string, string[]>();
  return tracked
    .filter((page) => page.startsWith("docs/") && page.endsWith(".md") && page !== INDEX)
    .filter((page) => {
      const folder = `${posix.dirname(page)}/README.md`;
      if (root.includes(page)) return false;
      if (folder === page || folder === INDEX || !tracked.includes(folder)) return true;
      const local = folders.get(folder) ?? linkedPages(folder, required(texts, folder));
      folders.set(folder, local);
      return !local.includes(page);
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

function mapPaths(fragments: Fragments): string[] {
  return fragments.filter(fragment => fragment.code).map(fragment => fragment.value)
    .filter(token => PATH_SHAPE.test(token) && (token.endsWith("/") || FILE_TYPE.test(token)) && !UNTRACKED.test(token))
    .flatMap(expand);
}

function rowMentions(fragments: Fragments, base: string, tree: Tree, paths = mapPaths): Mention[] {
  const first = fragments.filter(part => part.column === 0);
  const rest = fragments.filter(part => part.column > 0);
  const locate = (path: string, roots: string[]): Mention => {
    const resolved = roots.map((root) => root + path).find(tree.has);
    return resolved === undefined ? { path, found: false } : { path, resolved, found: true };
  };
  const column: Mention[] = [];
  const owners: string[] = [];
  for (const path of mapPaths(first)) {
    const mention = locate(path, [...owners, base].filter(Boolean).concat(""));
    column.push(mention);
    const resolved = mention.resolved;
    if (resolved) owners.push(resolved.endsWith("/") ? resolved : `${posix.dirname(resolved)}/`);
  }
  const near = owners.flatMap((path) => folders(path).reverse());
  const roots = [...near, base, "", "src/"].filter((root) => root !== "./");
  const described = paths(rest).map((path) => {
    const mention = locate(path, roots);
    if (mention.found || path.replace(/\/$/u, "").includes("/")) return mention;
    return { path, found: tree.hasName(path) };
  });
  return [...column, ...described];
}

function* passages(text: string, purpose: "existence" | "impact") {
  let section = "";
  let folder = "";
  for (const line of markdownPage(text, purpose).lines) {
    if (line.heading) {
      section = line.heading;
      folder = "";
    }
    for (const [index, part] of line.fragments.entries()) {
      const prior = line.fragments[index - 1];
      if (part.code && part.value.endsWith("/") && prior && !prior.code && prior.value.endsWith("relative to ")) folder = part.value;
    }
    yield { ...line, section, folder, row: line.fragments.some(part => part.column >= 0) };
  }
}

function mapProblems({ texts, tracked }: DocsInput): string[] {
  const tree = readTree(tracked);
  const problems: string[] = [];
  for (const { fragments, section, folder, row } of passages(required(texts, MAP), "existence")) {
    const mentions = row ? rowMentions(fragments, folder, tree)
      : mapPaths(fragments).map(path => ({ path, found: tree.hasName(path) }));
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

function exemptions(body: string): Set<string> {
  const pages = new Set<string>();
  for (const { raw, number, visible } of draftLines(body)) {
    if (!/Docs unaffected/iu.test(raw)) continue;
    const error = `Invalid Docs unaffected declaration on line ${number}: ${raw}`;
    if (!raw.startsWith("Docs unaffected:") || /Docs unaffected/iu.test(raw.slice("Docs unaffected:".length))) throw new Error(error);
    if (!visible) throw new Error(`${error}. Use a top-level paragraph with a blank line after any list or quote.`);
    const [, page = "", reason = ""] = /^Docs unaffected:\s*(`?docs\/reference\/[^\s`]+\.md`?)\s+—\s+(.+)$/u.exec(visible.replaceAll("\0", " ")) ?? [];
    const words = reason.split(/\s+/u).filter(word => /\p{L}/u.test(word));
    const placeholder = /\b(?:to[ -]?do|tbd|fixme|xxx|placeholder|lorem ipsum|specific reason of at least three words)\b/iu;
    const prompt = /^(?:add|enter|insert|provide|write|replace|fill in)\b.*\b(?:reason|explanation|here|this)\b/iu;
    if (words.length < 3 || placeholder.test(reason) || prompt.test(reason)) {
      throw new Error(`${error}. Expected Docs unaffected: docs/reference/<page>.md — <specific reason of at least three words>`);
    }
    pages.add(page.replaceAll("`", ""));
  }
  return pages;
}

function linkPaths(page: string, links: string[]): string[] {
  const paths: string[] = [];
  for (const link of links) {
    const target = link.split(/[?#]/u)[0];
    if (!target || /^(?:[a-z]+:|\/\/)/iu.test(target)) continue;
    const path = decodeURIComponent(target);
    paths.push(path.startsWith("/") ? path.slice(1) : posix.join(posix.dirname(page), path));
  }
  return paths;
}

function prosePaths(fragments: Fragments): string[] {
  const visible = fragments.map(part => part.value).join(" ").replace(/https?:\/\/\S+/gu, "");
  const paths = mapPaths(fragments);
  for (const [name] of visible.matchAll(/(?<![\w./-])[\w.-]+\.[a-z0-9]+\b/giu)) {
    if (FILE_TYPE.test(name)) paths.push(name);
  }
  for (const [path] of visible.matchAll(/(?<![\w./-])(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]+\b/giu)) paths.push(path);
  return [...new Set(paths)];
}

function addedLines(base: string, page: string): Set<number> {
  const patch = git("diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--text", "-U0", "--inter-hunk-context=0", base, "HEAD", "--", page);
  const lines = new Set<number>();
  for (const [, start, count = "1"] of patch.matchAll(/(?:^|\n)@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gu)) {
    const first = Number(start);
    for (let line = first; line < first + Number(count); line += 1) lines.add(line);
  }
  return lines;
}

type Passage = PageLine & { row: boolean; folder: string };

function referencePaths(page: string, line: Passage, tree: Tree) {
  const { row, fragments, folder, links } = line;
  const paths = page === MAP && row
    ? rowMentions(fragments, folder, tree, prosePaths).map(({ path, resolved }) => resolved ?? tree.unique(path))
    : prosePaths(fragments).map((path) => {
      const owned = posix.join(folder, path);
      const root = posix.normalize(path);
      if (tree.has(owned)) return owned;
      return tree.has(root) ? root : tree.unique(root);
    });
  return [...paths, ...linkPaths(page, links)];
}

function pageProblems(page: string, base: string, tree: Tree, changed: ReadonlyMap<string, string>): string[] {
  const added = changed.has(page) ? addedLines(base, page) : new Set<number>();
  const problems: string[] = [];
  for (const line of passages(git("show", `HEAD:${page}`), "impact")) {
    if (added.has(line.number)) continue;
    const matches = referencePaths(page, line, tree)
      .flatMap((path) => path === undefined ? [] : changed.get(path.replace(/\/+$/u, "")) ?? [])
      .filter(isDocsImpactTrigger);
    const path = matches.find((name) => !name.endsWith("/")) ?? matches[0];
    if (path) problems.push(`${page}:${line.number}: ${path} changed. Update this passage or explain with Docs unaffected: ${page} — <reason>. ${line.raw}`);
  }
  return problems;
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
  const tree = {
    ...after,
    has: (path: string) => after.has(path) || before.has(path),
    unique: (path: string) => after.unique(path) ?? before.unique(path),
  };
  for (const folder of new Set(diff.flatMap((file) => folders(posix.dirname(file))))) {
    if (before.has(folder) !== after.has(folder)) changed.set(folder.slice(0, -1), folder);
  }
  const problems: string[] = [];
  for (const page of baseFiles) {
    if (!/^docs\/reference\/.+\.md$/u.test(page) || !headFiles.has(page) || exempt.has(page)) continue;
    problems.push(...pageProblems(page, base, tree, changed));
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
