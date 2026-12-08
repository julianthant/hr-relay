import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

type Declaration = { file: string; scope: string; line: number; values: readonly string[] };
type Exception = { file: string; scope: string; values: readonly string[]; reason: string };

const EXCEPTIONS: readonly Exception[] = [
  { file: "src/models/systems/ucpath/emergency-contacts.ts", scope: "UcpathContactSetSchema.viewAll",
    values: ["already-complete", "expanded"], reason: "Emergency Contact View All reports a different grid from Employment Instances." },
  { file: "src/models/dashboard/run-detail/logs.ts", scope: "NoteWireSchema.level",
    values: ["error", "info", "warning"], reason: "Log record levels are independent of inbox notification severity." },
  { file: "src/models/ui/ucpath-emergency-contact.ts", scope: "UcpathContactPageSnapshotSchema.observation",
    values: ["persisted", "staged"], reason: "The UCPath emergency-contact Save result and page snapshot are protected by #2518." },
];

function scopeOf(node: ts.Node): string {
  const names: string[] = [];
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (ts.isVariableDeclaration(current) || ts.isPropertyAssignment(current) || ts.isFunctionDeclaration(current)) {
      if (current.name) names.unshift(current.name.getText());
    }
  }
  return names.join(".");
}

function literalOptions(argument: ts.Expression | undefined): string[] | undefined {
  let input = argument;
  while (input && (ts.isAsExpression(input) || ts.isSatisfiesExpression(input) || ts.isParenthesizedExpression(input))) {
    input = input.expression;
  }
  if (!input || !ts.isArrayLiteralExpression(input)) return undefined;
  const values = input.elements.filter(ts.isStringLiteralLike);
  if (values.length !== input.elements.length) return undefined;
  return [...new Set(values.map((value) => value.text))].sort();
}

function literalTuples(source: ts.SourceFile): ReadonlyMap<string, string[]> {
  const tuples = new Map<string, string[]>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      const values = literalOptions(declaration.initializer);
      if (ts.isIdentifier(declaration.name) && values?.length) tuples.set(declaration.name.text, values);
    }
  }
  return tuples;
}

function literalSet(node: ts.Node, tuples: ReadonlyMap<string, string[]>): string[] | undefined {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return undefined;
  const { name, expression } = node.expression;
  if (name.text !== "enum" || !ts.isIdentifier(expression) || expression.text !== "z") return undefined;
  const argument = node.arguments[0];
  if (!argument || !ts.isIdentifier(argument)) return literalOptions(argument);
  for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope) || ts.isBlock(scope)) return undefined;
  }
  return tuples.get(argument.text);
}

function declarations(file: string, content: string): Declaration[] {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const tuples = literalTuples(source);
  const found: Declaration[] = [];
  function visit(node: ts.Node): void {
    const values = literalSet(node, tuples);
    if (values?.length) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      found.push({ file, scope: scopeOf(node), line: line + 1, values });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

const setKey = (values: readonly string[]): string => JSON.stringify([...values].sort());
const address = ({ file, scope, values }: Exception | Declaration): string => `${file}#${scope} ${setKey(values)}`;

function duplicateEnums(found: readonly Declaration[], exceptions: readonly Exception[]): string[] {
  const groups = new Map<string, Declaration[]>();
  for (const declaration of found) {
    const key = setKey(declaration.values);
    const group = groups.get(key) ?? [];
    group.push(declaration);
    groups.set(key, group);
  }
  const addresses = new Set(exceptions.map(address));
  const violations = exceptions.flatMap((exception) => {
    const group = groups.get(setKey(exception.values)) ?? [];
    const matches = group.filter((declaration) => address(declaration) === address(exception));
    const otherModule = group.some((declaration) => declaration.file !== exception.file);
    return matches.length === 1 && otherModule && exception.reason.trim()
      ? [] : [`Invalid or stale exception: ${address(exception)}`];
  });
  for (const [key, group] of groups) {
    const active = group.filter((declaration) => !addresses.has(address(declaration)));
    if (new Set(active.map((declaration) => declaration.file)).size < 2) continue;
    const sites = active.map(({ file, line, scope }) => `${file}:${line} (${scope})`);
    violations.push(`${key}: ${sites.join(", ")}. Import the owning enum schema.`);
  }
  return violations.sort();
}

describe("one home per boundary enum", () => {
  it("uses a single schema for a literal enum shared across modules", () => {
    const files = gitVisibleFiles(["src"]).filter((file) => /\.tsx?$/u.test(file));
    assert.ok(files.length > 0);
    const found = files.flatMap((file) => declarations(file, readFileSync(join(REPO_ROOT, file), "utf8")));
    assert.deepEqual(duplicateEnums(found, EXCEPTIONS), []);
  });

  it("finds a redeclaration even when the literals are reordered", () => {
    const found = [
      ...declarations("writer.ts", 'export const State = z.enum(["starting", "exited"]);'),
      ...declarations("reader.ts", "const Read = z.strictObject({ state: z.enum(['exited', 'starting'] as const) });"),
    ];
    assert.match(duplicateEnums(found, []).join("\n"), /writer\.ts:1.*reader\.ts:1/u);
  });

  it("lets a reader reuse the owner and derive an intentional subset", () => {
    const found = [
      ...declarations("writer.ts", 'export const State = z.enum(["starting", "exited"]);'),
      ...declarations("reader.ts", 'import { State } from "./writer.js"; const Read = State.extract(["exited"]);'),
    ];
    assert.deepEqual(duplicateEnums(found, []), []);
  });

  it("finds matching options declared in a module-level constant", () => {
    const found = [
      ...declarations("writer.ts", 'const States = ["starting", "exited"] as const; const State = z.enum(States);'),
      ...declarations("reader.ts", 'const Copy = z.enum(["exited", "starting"]);'),
    ];
    assert.match(duplicateEnums(found, []).join("\n"), /writer\.ts:1.*reader\.ts:1/u);
  });

  it("checks that an exception still matches its exact declaration", () => {
    const found = declarations("reader.ts", 'const Read = z.enum(["started", "exited"]);');
    assert.match(duplicateEnums(found, [{
      file: "reader.ts", scope: "Read", values: ["starting", "exited"], reason: "Independent reader fixture",
    }]).join("\n"), /stale exception: reader\.ts#Read/u);
  });

  it("reports a new claimant even when an independent declaration is exempted", () => {
    const found = [
      ...declarations("owner.ts", 'const State = z.enum(["present", "absent"]);'),
      ...declarations("independent.ts", 'const Independent = z.enum(["present", "absent"]);'),
      ...declarations("duplicate.ts", 'const Duplicate = z.enum(["present", "absent"]);'),
    ];
    const violations = duplicateEnums(found, [{
      file: "independent.ts", scope: "Independent", values: ["present", "absent"], reason: "Independent fixture",
    }]);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /owner\.ts:1.*duplicate\.ts:1/u);
  });
});
