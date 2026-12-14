import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { z } from "zod";
import { describe, it } from "vitest";
import { CATALOG_HTTP_STATUS } from "../../../src/backend/transports/http/routes/failure-http.js";
import type { CatalogedError } from "../../../src/models/failures/cataloged-error.js";
import { ERROR_CATALOG } from "../../../src/models/failures/error-catalog.js";
import { auditCountAllowlist, gitVisibleFiles, type CountAllowlist } from "../support/helpers/guard-files.js";

const BASELINE_PATH = "tests/architecture/tooling/helpers/cataloged-errors-baseline.json";
const CATALOG_CODES: ReadonlySet<string> = new Set(Object.keys(ERROR_CATALOG));
const PLAIN_BASES = new Set(["Error", "AggregateError"]);
const MAPPERS = {
  "src/backend/transports/http/routes/failure-status.ts": ["AggregateError", "CredentialMaintenanceHold", "MalformedCommandJsonError", "PreflightAdmissionRefusal",
    "PreflightObservationChangedError", "RerunRefusedError", "z.ZodError"],
  "src/backend/transports/http/routes/service-failure.ts": ["DiagnosticBundleBytesMissingError", "DiagnosticBundleCorruptError",
    "ProjectionDegradedError", "ProtectedSubjectDisplayRefusedError", "RequestIdentityRefusedError", "SectionUnavailableError",
    "StartStepOmissionRefusedError", "TargetNotFoundError"],
} as const satisfies Record<string, readonly string[]>;

const plants = [
  { name: "literal", text: 'class XError extends Error { readonly code = "DASHBOARD_READ_FAILED"; }' },
  { name: "catalog", text: `import type { ErrorCatalogCode } from "./models/failures/error-catalog.js";
    class XError extends Error { constructor(readonly code: ErrorCatalogCode) { super(code); } }` },
  { name: "union", text: `type Code = "READ_SUPERSEDED" | "READ_LANE_RESTARTED";
    class XError extends AggregateError { readonly code: Code = "READ_SUPERSEDED"; }` },
  { name: "imported", text: `import type { AssistantFailureCode as Code } from "./models/dashboard/assistant/vocabulary.js";
    class XError extends Error { constructor(readonly code: Code) { super(code); } }` },
  { name: "inferred", text: `import { z } from "zod";
    import { ErrorCatalogCodeSchema } from "./models/failures/error-catalog.js";
    const schema = z.union([ErrorCatalogCodeSchema, z.literal("other")]);
    type Code = z.infer<typeof schema>;
    class XError extends Error { constructor(readonly code?: Code) { super(code); } }` },
  { name: "indirect", text: `import { AuthoritySourceClosureUnprovedError as Base } from "./backend/storage/source-closure.js";
    class XError extends Base { readonly code = "BROWSER_CLOSURE_UNPROVED"; }` },
];

function unwrap(expression: ts.Expression | undefined): ts.Expression | undefined {
  let current = expression;
  while (current && (ts.isAsExpression(current) || ts.isParenthesizedExpression(current) || ts.isSatisfiesExpression(current))) {
    current = current.expression;
  }
  return current;
}

function isCatalogType(node: ts.TypeNode | undefined, aliases: ReadonlyMap<string, ts.TypeNode>, seen: Set<string>): boolean {
  if (node === undefined) return false;
  if (ts.isLiteralTypeNode(node)) return ts.isStringLiteral(node.literal) && CATALOG_CODES.has(node.literal.text);
  if (ts.isUnionTypeNode(node)) return node.types.some(member => isCatalogType(member, aliases, seen));
  if (ts.isParenthesizedTypeNode(node)) return isCatalogType(node.type, aliases, seen);
  if (!ts.isTypeReferenceNode(node)) return false;
  const name = node.typeName.getText();
  if (name === "ErrorCatalogCode") return true;
  if (name === "Extract" || name === "Exclude") return isCatalogType(node.typeArguments?.[0], aliases, seen);
  const alias = aliases.get(name);
  if (alias === undefined || seen.has(name)) return false;
  seen.add(name);
  return isCatalogType(alias, aliases, seen);
}

function declaresCatalogCode(declaration: ts.ClassDeclaration, aliases: ReadonlyMap<string, ts.TypeNode>): boolean {
  const fields = declaration.members.filter(ts.isPropertyDeclaration).filter(member => member.name.getText() === "code");
  const constructor = declaration.members.find(ts.isConstructorDeclaration);
  const parameters = (constructor?.parameters ?? [])
    .filter(parameter => parameter.name.getText() === "code" && (ts.getModifiers(parameter)?.length ?? 0) > 0);
  return fields.some(field => {
    const initializer = unwrap(field.initializer);
    return (initializer !== undefined && ts.isStringLiteralLike(initializer) && CATALOG_CODES.has(initializer.text))
      || isCatalogType(field.type, aliases, new Set());
  }) || parameters.some(parameter => isCatalogType(parameter.type, aliases, new Set()));
}

function catalogCodedPlainErrors(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const aliases = new Map<string, ts.TypeNode>();
  const classes: ts.ClassDeclaration[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isTypeAliasDeclaration(node)) aliases.set(node.name.text, node.type);
    if (ts.isClassDeclaration(node)) classes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return classes.filter(declaration => {
    const base = declaration.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
    return base !== undefined && PLAIN_BASES.has(base.expression.getText()) && declaresCatalogCode(declaration, aliases);
  }).map(declaration => declaration.name?.text ?? "<anonymous>");
}

function instanceofTargets(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const targets = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) targets.add(node.right.getText());
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...targets].sort();
}

function auditPlainErrors(found: ReadonlyMap<string, number>, baseline: CountAllowlist): string[] {
  return auditCountAllowlist(found, baseline, {
    unallowlisted: (file, count) => `${file}: ${count} Error class(es) declare an error-catalog code; extend CatalogedError so failureStatus maps them through the catalog HTTP table.`,
    changed: (file, expected, actual) => `${file}: ${actual} catalog-coded Error class(es), baseline pins ${expected}; extend CatalogedError and lower the baseline.`,
    stale: (file, expected) => `${file}: baseline pins ${expected} catalog-coded Error class(es) but none remain; remove the CatalogedError baseline entry.`,
  });
}

function auditBranches(path: string, text: string, allowed: readonly string[]): string[] {
  return instanceofTargets(path, text).filter(target => !allowed.includes(target))
    .map(target => `${path}: new instanceof ${target} branch; extend CatalogedError and declare its disposition instead.`);
}

function scanSource(): Map<string, number> {
  const found = new Map<string, number>();
  for (const file of gitVisibleFiles(["src"]).filter(path => /\.tsx?$/u.test(path))) {
    const count = catalogCodedPlainErrors(file, readFileSync(file, "utf8")).length;
    if (count > 0) found.set(file, count);
  }
  return found;
}

describe("catalogued errors", () => {
  it("keeps every catalog-coded Error class on CatalogedError or in the exact baseline", () => {
    const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as CountAllowlist;
    assert.deepEqual(auditPlainErrors(scanSource(), baseline), []);
  });

  it.each(plants)("refuses the planted catalog-coded class $name", ({ name }) => {
    assert.deepEqual(plantedErrors(name), ["XError"]);
    const [message] = auditPlainErrors(new Map([["src/planted.ts", 1]]), {});
    assert.match(String(message), /CatalogedError/u);
  });

  it("ignores Error classes whose code is not a catalog code", () => {
    assert.deepEqual(plantedErrors("unrelated"), []);
  });

  it("accepts indirect subclasses of the catalogued base", () => {
    assert.deepEqual(plantedErrors("catalogued"), []);
  });

  it.each([
    { count: "1", reason: "existing" },
    { count: 1, reason: " " },
    { count: 1, reason: "existing", extra: true },
  ])("rejects malformed baseline entry %j", entry => {
    assert.throws(() => BaselineSchema.parse({ "src/planted.ts": entry }), z.ZodError);
  });

  it.each(Object.entries(MAPPERS))("keeps %s to its special-case instanceof branches", (path, allowed) => {
    const text = readFileSync(path, "utf8");
    assert.deepEqual(instanceofTargets(path, text), [...allowed].sort());
    assert.deepEqual(auditBranches(path, text, allowed), []);
    const [message] = auditBranches(path, `${text}\nexport const planted = (error: unknown) => error instanceof PlantedError;\n`, allowed);
    assert.match(String(message), /instanceof PlantedError.*CatalogedError/u);
  });

  it("requires a status for every error disposition", () => {
    assert.deepEqual(CATALOG_HTTP_STATUS, { refused: 409, invalid: 400, "not-found": 404, unavailable: 503, failed: 500 });
    const { failed: removed, ...withoutRow } = CATALOG_HTTP_STATUS;
    // @ts-expect-error A missing disposition must fail typecheck.
    const incomplete: Record<CatalogedError["disposition"], unknown> = withoutRow;
    assert.equal(Object.hasOwn(incomplete, "failed"), false);
    assert.equal(removed, 500);
  });
});
