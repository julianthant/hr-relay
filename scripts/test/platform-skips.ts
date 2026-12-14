import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { z } from "zod";

const skipListSchema = z.array(z.strictObject({
  file: z.string().startsWith("tests/"), title: z.string().min(1), platform: z.enum(["darwin", "linux", "win32"]),
}));
type SkipEntry = z.infer<typeof skipListSchema>[number];
export type SkipList = ReadonlyMap<string, ReadonlyMap<string, string>>;

const suiteNames = new Set(["describe", "suite"]);
const testNames = new Set(["it", "test"]);
const modifierNames = new Set(["runIf", "skipIf", "each", "for"]);

export function readSkipEntries(root: string): SkipEntry[] {
  return skipListSchema.parse(JSON.parse(readFileSync(join(root, "scripts/test/platform-skips.json"), "utf8")));
}

export function readSkipList(root: string): SkipList {
  const list = new Map<string, Map<string, string>>();
  for (const { file, title, platform } of readSkipEntries(root)) {
    let titles = list.get(file);
    if (!titles) list.set(file, titles = new Map<typeof title, typeof platform>());
    if (titles.has(title)) throw new Error(`Duplicate platform skip: ${file}: ${title}`);
    titles.set(title, platform);
  }
  return list;
}

type Declaration = { suite: boolean; each: boolean };

function declarationOf(call: ts.CallExpression): Declaration | undefined {
  let callee: ts.Expression = call.expression;
  if (ts.isPropertyAccessExpression(callee) && modifierNames.has(callee.name.text)) return undefined;
  let each = false;
  if (ts.isCallExpression(callee)) {
    const modifier = callee.expression;
    if (!ts.isPropertyAccessExpression(modifier) || !modifierNames.has(modifier.name.text)) return undefined;
    each = modifier.name.text === "each" || modifier.name.text === "for";
    callee = modifier.expression;
  }
  while (ts.isPropertyAccessExpression(callee)) callee = callee.expression;
  if (!ts.isIdentifier(callee)) return undefined;
  if (suiteNames.has(callee.text)) return { suite: true, each };
  return testNames.has(callee.text) ? { suite: false, each } : undefined;
}

function escaped(text: string, each: boolean): string {
  const literal = text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return each ? literal.replace(/%[sdifjoOc#]|\\\$[\w.]+/gu, ".+") : literal;
}

function titlePattern(title: ts.Expression | undefined, each: boolean): string {
  if (title && ts.isStringLiteralLike(title)) return escaped(title.text, each);
  if (title && ts.isTemplateExpression(title)) {
    return escaped(title.head.text, each) + title.templateSpans.map(span => `.+${escaped(span.literal.text, each)}`).join("");
  }
  return ".+";
}

function suitePrefix(node: ts.Node): string {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (!ts.isCallExpression(parent)) continue;
    const declaration = declarationOf(parent);
    if (declaration?.suite) return `${suitePrefix(parent)}${titlePattern(parent.arguments[0], declaration.each)} > `;
  }
  return "";
}

function collectedTitles(file: string, source: string): RegExp[] {
  const patterns: RegExp[] = [];
  function visit(node: ts.Node): void {
    const declaration = ts.isCallExpression(node) ? declarationOf(node) : undefined;
    if (ts.isCallExpression(node) && declaration && !declaration.suite) {
      patterns.push(new RegExp(`^${suitePrefix(node)}${titlePattern(node.arguments[0], declaration.each)}$`, "u"));
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
  return patterns;
}

export function unmatchedSkips(entries: readonly SkipEntry[], read: (file: string) => string | undefined): string[] {
  const titles = new Map<string, RegExp[] | undefined>();
  return entries.flatMap(({ file, title }) => {
    if (!titles.has(file)) {
      const source = read(file);
      titles.set(file, source === undefined ? undefined : collectedTitles(file, source));
    }
    const patterns = titles.get(file);
    if (!patterns) return [`${file}: file not found`];
    return patterns.some(pattern => pattern.test(title)) ? [] : [`${file}: ${title}: matches no test`];
  });
}
