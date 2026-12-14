import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { describe, it } from "vitest";
import { CATALOG_HTTP_STATUS } from "../../../src/backend/transports/http/routes/failure-http.js";
import type { CatalogedError } from "../../../src/models/failures/cataloged-error.js";
import { createGuardProgram } from "../../support/helpers/caching-compiler-host.js";
import { auditCountAllowlist, gitVisibleFiles, REPO_ROOT, type CountAllowlist } from "../support/helpers/guard-files.js";

const BASELINE_PATH = "tests/architecture/tooling/helpers/cataloged-errors-baseline.json";
const MAPPERS = {
  "src/backend/transports/http/routes/failure-status.ts": ["AggregateError", "CanonicalCredentialError", "CredentialMaintenanceHold",
    "Error", "MalformedCommandJsonError", "PreflightAdmissionRefusal", "PreflightObservationChangedError",
    "PreflightObservationChangedError", "RerunRefusedError", "z.ZodError"],
  "src/backend/transports/http/routes/service-failure.ts": ["DiagnosticBundleBytesMissingError", "DiagnosticBundleCorruptError",
    "ProjectionDegradedError", "ProtectedSubjectDisplayRefusedError", "RequestIdentityRefusedError", "SectionUnavailableError",
    "StartStepOmissionRefusedError", "TargetNotFoundError"],
} as const satisfies Record<string, readonly string[]>;

const plants = [
  { name: "literal", text: 'class XError extends Error { readonly code = "DASHBOARD_READ_FAILED"; }' },
  { name: "accessor", text: 'class XError extends Error { get code(): "DASHBOARD_READ_FAILED" { return "DASHBOARD_READ_FAILED"; } }' },
  { name: "quoted", text: 'class XError extends Error { readonly "code" = "DASHBOARD_READ_FAILED"; }' },
  { name: "computed", text: 'class XError extends Error { readonly ["code"] = "DASHBOARD_READ_FAILED"; }' },
  { name: "widened", text: 'class XError extends Error { code: string = "DASHBOARD_READ_FAILED"; }' },
  { name: "widened getter", text: 'class XError extends Error { get code(): string { return "DASHBOARD_READ_FAILED"; } }' },
  { name: "constructor", text: `class XError extends Error {
    readonly code: string;
    constructor() { super(); this.code = "DASHBOARD_READ_FAILED"; }
  }` },
  ...[
    ["inherited assignment", 'this.code = "noncatalog"'],
    ["element assignment", 'this["code"] = "other"'],
    ["non-null receiver", 'this!.code = "DASHBOARD_READ_FAILED"'],
    ["object assignment", '({ code: this.code } = { code: "DASHBOARD_READ_FAILED" })'],
    ["nested default", '({ values: [(this as ParentType)!.code = "fallback"] } = { values: [] })'],
    ["array assignment", '[((<ParentType>this) satisfies ParentType)["code"]] = ["other"]'],
    ["loop assignment", 'for (this.code of ["other"]) {}'],
  ].map(([name, write]) => ({ name, text: `type ParentType = Error & { code: string };
    declare const Parent: new () => ParentType;
    class XError extends Parent { constructor() { super(); ${write}; } }` })),
  { name: "structural", text: 'class XError { name = "X"; message = "failure"; code = 1; }' },
  { name: "noncatalog", text: 'class XError extends Error { readonly code = "target-not-found"; }' },
  { name: "computed alias", text: 'const key = "code"; class XError extends Error { [key] = "DASHBOARD_READ_FAILED"; }' },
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

function unwrap(expression: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)
    || ts.isTypeAssertionExpression(expression) || ts.isNonNullExpression(expression)) return unwrap(expression.expression);
  return expression;
}

const BaselineSchema = z.record(z.string().min(1), z.strictObject({
  count: z.number().int().positive(),
  reason: z.string().trim().min(1),
}));

const plantPath = (name: string) => resolve(REPO_ROOT, `src/planted-${name}.ts`);

function buildScan() {
  const files = gitVisibleFiles(["src"]).filter(path => /\.tsx?$/u.test(path));
  const virtual = new Map(plants.map(({ name, text }) => [plantPath(name), text]));
  virtual.set(plantPath("unrelated"), `class Other { code = "DASHBOARD_READ_FAILED"; }
    class StaticOnly extends Error { static code = "DASHBOARD_READ_FAILED"; }
    declare const Parent: new () => Error & { code: string };
    class Inherited extends Parent {
      constructor() { super(); void this.code; const { code } = this; const [copy] = [this!.code]; }
    }`);
  virtual.set(plantPath("catalogued"), `import { CatalogedError as Base } from "./models/failures/cataloged-error.js";
    class Middle extends Base {}
    class XError extends Middle { override readonly code = "DASHBOARD_READ_FAILED"; }`);
  const program = createGuardProgram([...files.map(file => resolve(REPO_ROOT, file)), ...virtual.keys()], {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force, jsx: ts.JsxEmit.ReactJSX, strict: true, skipLibCheck: true,
  }, virtual);
  const checker = program.getTypeChecker();
  const error = checker.resolveName("Error", undefined, ts.SymbolFlags.Type, false);
  assert.ok(error, "Missing global Error type");
  return { files, program, checker, errorType: checker.getDeclaredTypeOfSymbol(error) };
}

let scan: ReturnType<typeof buildScan> | undefined;
function context() {
  return scan ??= buildScan();
}

function writesCode(left: ts.Expression, checker: ts.TypeChecker): boolean {
  const target = unwrap(left);
  if (ts.isObjectLiteralExpression(target)) {
    return target.properties.some(property => {
      if (ts.isPropertyAssignment(property)) return writesCode(property.initializer, checker);
      return ts.isSpreadAssignment(property) && writesCode(property.expression, checker);
    });
  }
  if (ts.isArrayLiteralExpression(target)) return target.elements.some(element => writesCode(element, checker));
  if (ts.isSpreadElement(target)) return writesCode(target.expression, checker);
  if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) return writesCode(target.left, checker);
  return isCodeAccess(target, checker);
}

function isCodeAccess(target: ts.Expression, checker: ts.TypeChecker): boolean {
  if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) return false;
  if (unwrap(target.expression).kind !== ts.SyntaxKind.ThisKeyword) return false;
  if (ts.isPropertyAccessExpression(target)) return target.name.text === "code";
  const key = checker.getTypeAtLocation(unwrap(target.argumentExpression));
  return key.isStringLiteral() && key.value === "code";
}

function ownsCode(node: ts.ClassLikeDeclaration, instance: ts.Type, checker: ts.TypeChecker): boolean {
  const code = checker.getPropertyOfType(instance, "code");
  if (code?.declarations?.some(declaration =>
    (ts.isParameter(declaration) ? declaration.parent.parent : declaration.parent) === node)) return true;

  function assigned(child: ts.Node): boolean {
    if (ts.isClassLike(child) || (ts.isFunctionLike(child) && !ts.isArrowFunction(child))) return false;
    if (ts.isBinaryExpression(child) && child.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && child.operatorToken.kind <= ts.SyntaxKind.LastAssignment && writesCode(child.left, checker)) return true;
    if ((ts.isForOfStatement(child) || ts.isForInStatement(child)) && !ts.isVariableDeclarationList(child.initializer)
      && writesCode(child.initializer, checker)) return true;
    return ts.forEachChild(child, assigned) ?? false;
  }
  return node.members.some(member => ts.isConstructorDeclaration(member) && member.body !== undefined && assigned(member.body));
}

function catalogued(type: ts.Type, program: ts.Program): boolean {
  const symbol = type.getSymbol();
  for (const declaration of symbol?.declarations ?? []) {
    const source = declaration.getSourceFile();
    if (ts.isClassDeclaration(declaration) && (declaration.name?.text === "CatalogedError" || declaration.name?.text === "CatalogedAggregateError")
      && source === program.getSourceFile(resolve(REPO_ROOT, "src/models/failures/cataloged-error.ts"))) return true;
  }
  return type.getBaseTypes()?.some(base => catalogued(base, program)) ?? false;
}

function codedPlainErrors(path: string): string[] {
  const { program, checker, errorType } = context();
  const source = program.getSourceFile(path);
  assert.ok(source, path);
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isClassLike(node)) {
      const type = checker.getTypeAtLocation(node);
      const instance = type.getConstructSignatures()[0]?.getReturnType() ?? type;
      if (ownsCode(node, instance, checker) && checker.isTypeAssignableTo(instance, errorType) && !catalogued(instance, program)) {
        names.push(node.name?.text ?? "<anonymous>");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

function instanceofTargets(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const targets: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) targets.push(node.right.getText());
    ts.forEachChild(node, visit);
  };
  visit(source);
  return targets.sort();
}

function auditPlainErrors(found: ReadonlyMap<string, number>, baseline: CountAllowlist): string[] {
  return auditCountAllowlist(found, baseline, {
    unallowlisted: (file, count) => `${file}: ${count} Error class(es) declare their own code; extend CatalogedError so failureStatus maps them through the catalog HTTP table.`,
    changed: (file, expected, actual) => `${file}: ${actual} Error class(es) with their own code, baseline pins ${expected}; extend CatalogedError and lower the baseline.`,
    stale: (file, expected) => `${file}: baseline pins ${expected} Error class(es) with their own code but none remain; remove the CatalogedError baseline entry.`,
  });
}

function auditBranches(path: string, text: string, allowed: readonly string[]): string[] {
  const remaining = [...allowed];
  return instanceofTargets(path, text).filter(target => {
    const index = remaining.indexOf(target);
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  })
    .map(target => `${path}: new instanceof ${target} branch; extend CatalogedError and declare its disposition instead.`);
}

function scanSource(): Map<string, number> {
  const found = new Map<string, number>();
  for (const file of context().files) {
    const count = codedPlainErrors(resolve(REPO_ROOT, file)).length;
    if (count > 0) found.set(file, count);
  }
  return found;
}

describe("catalogued errors", () => {
  it("keeps every Error with its own code on CatalogedError or in the exact baseline", () => {
    const baseline = BaselineSchema.parse(JSON.parse(readFileSync(BASELINE_PATH, "utf8")));
    assert.deepEqual(auditPlainErrors(scanSource(), baseline), []);
  });

  it.each(plants)("refuses the planted coded class $name", ({ name }) => {
    assert.deepEqual(codedPlainErrors(plantPath(name)), ["XError"]);
    const [message] = auditPlainErrors(new Map([["src/planted.ts", 1]]), {});
    assert.match(String(message), /CatalogedError/u);
  });

  it("ignores non-errors, static codes and inherited reads", () => {
    assert.deepEqual(codedPlainErrors(plantPath("unrelated")), []);
  });

  it("accepts indirect subclasses of the catalogued base", () => {
    assert.deepEqual(codedPlainErrors(plantPath("catalogued")), []);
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

  it.each(Object.entries(MAPPERS))("rejects an extra occurrence of an approved branch in %s", (path, allowed) => {
    const target = allowed[1];
    const text = readFileSync(path, "utf8");
    const extra = `export const duplicate = (error: unknown) => error instanceof ${target};`;
    const findings = auditBranches(path, `${text}\n${extra}`, allowed);
    assert.equal(findings.length, 1);
    assert.ok(findings[0].includes(`instanceof ${target}`));
    assert.match(findings[0], /CatalogedError/u);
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
