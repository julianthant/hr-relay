import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { z } from "zod";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";
import { BOUNDARY_SCHEMA_FIXTURES } from "./boundary-schema-fixtures.js";
import { assertDiscoveredBoundarySchemasAreStrict, strictnessViolations } from "./boundary-schema-scan.js";
import { EXPORTED_OPERATIONAL_INTERFACE_ALLOWLIST } from "./boundary-operational-interfaces.js";

type Segment = string | number;
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function objectPaths(value: unknown, path: readonly Segment[] = []): readonly (readonly Segment[])[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => objectPaths(item, [...path, index]));
  if (!isObject(value)) return [];
  return [path, ...Object.entries(value).flatMap(([key, child]) => objectPaths(child, [...path, key]))];
}
function addUnknown(value: unknown, target: readonly Segment[], depth = 0): unknown {
  if (depth === target.length) return { ...(value as Record<string, unknown>), unexpectedBoundaryKey: true };
  const segment = target[depth];
  if (typeof segment === "number") return (value as unknown[]).map((child, index) => index === segment ? addUnknown(child, target, depth + 1) : child);
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) =>
    key === segment ? [key, addUnknown(child, target, depth + 1)] : [key, child]
  ));
}
function pathText(path: readonly Segment[]): string {
  return path.map(String).join(".");
}

const ZOD_INTROSPECTION_IMPLEMENTATIONS = new Set([
  "src/models/validation/canonical-input-schema.ts",
  "src/models/validation/contract-boundary.ts",
  "src/models/validation/proof-shape.ts",
  "src/models/validation/schema-path.ts",
]);

const REVIEWED_SYNTAX_SITES = new Map<string, readonly string[]>([
  ["src/backend/transports/http/routes/search-schema.ts", ["Record<string, unknown>", "Record<string, unknown>", "key as keyof typeof raw"]],
  ["src/backend/transports/http/routes/failure-status.ts", ["Record<string, unknown>"]],
  ["src/backend/transports/http/routes/preflight-reads.ts", ["JSON.parse(raw) as unknown"]], ["src/backend/transports/http/routes/settings-preflight.ts", ["JSON.parse(text) as unknown"]],
  ["src/backend/transports/http/routes/storage.ts", [
    'ClearRunHistoryResultSchema.parse(deps.runHistory?.clear(request) ?? { state: "refused", commandId: request.commandId, reason: "unavailable" })',
    'ClearRunHistoryResultSchema.parse(deps.runHistory?.check(request) ?? { state: "refused", commandId: request.commandId, reason: "unavailable" })',
  ]],
  ["src/models/dashboard/activity.ts", ["key as keyof typeof reportIdentity"]],
  ["src/models/dashboard/assistant/attachments.ts", [
    "Object.keys(ASSISTANT_ATTACHMENT_TYPES) as [AssistantAttachmentMediaType, ...AssistantAttachmentMediaType[]]",
  ]],
  ["src/models/dashboard/assistant/vocabulary.ts", ["Object.keys(ASSISTANT_FAILURES) as [AssistantFailureCode, ...AssistantFailureCode[]]"]],
  ["src/models/dashboard/notification-row.ts", [
    "NotificationTriggerEventSchema.options.map(option => option.shape.kind.value) as [string, ...string[]]",
  ]],
  ["src/models/dashboard/assistant/messages.ts", [
    'z.object({ type: z.literal("output_text"), text: z.string().min(1).max(8000) })',
    'z.object({ type: z.literal("summary_text"), text: z.string().max(32_000) })',
    'z.object({ type: z.literal("message"), id: z.string().min(1).max(256).optional(), role: z.literal("assistant"),'
      + ' status: z.literal("completed"), content: z.array(z.object({ type: z.literal("output_text"), text: z.string().min(1).max(8000) }).passthrough()).min(1).max(8), })',
    'z.object({ type: z.literal("reasoning"), id: z.string().min(1).max(256), status: z.literal("completed").optional(),'
      + ' summary: z.array(z.object({ type: z.literal("summary_text"), text: z.string().max(32_000) }).passthrough()).max(32), })',
  ].flatMap(object => [object, `${object}.passthrough()`])],
  ["src/models/events/data-observation-origin.ts", [
    "DataObservationOriginSchema.parse(stored ?? { runId: identity.runId, attempt: identity.attempt, spanPath: identity.spanPath,"
      + " nodeId: identity.nodeId, taskId: identity.taskId, field: point.field, path: [...path], })",
  ]],
  ["src/models/events/debug-report.ts", [
    'z.object({ state: z.enum(["error", "failed", "refused", "rejected", "conflict", "unknown", "uncertain", "unavailable"]), code: z.string().optional() })',
    'z.object({ state: z.literal("signed-out"), remoteRevocation: z.literal("unconfirmed") })',
  ]],
  ["src/models/failures/error-catalog.ts", [
    "Object.keys(ERROR_CATALOG) as [ErrorCatalogCode, ...ErrorCatalogCode[]]",
    "Object.freeze({ code, parameters: entry.parameters.parse(parameters) }) as ErrorCatalogFailure<Code>",
    "Object.freeze({ code, text: ERROR_CATALOG[code].text, parameters }) as ErrorCatalogMessage",
    "{ code, parameters } as ErrorCatalogFailure",
  ]],
  ["src/models/failures/error-origins.ts", [
    "code as OriginCode", "origin as (error: Error) => ErrorOriginSelection", "constructor as ErrorConstructor", "cause.errors as readonly unknown[]",
  ]],
  ["src/models/workflow/step-omission.ts", [
    "check as z.core.$ZodCheckMinLengthDef", "check as z.core.$ZodCheckMaxLengthDef", "check as z.core.$ZodCheckLengthEqualsDef",
    "check as z.core.$ZodCheckStringFormatDef", "check as z.core.$ZodCheckNumberFormatDef", "check as z.core.$ZodCheckGreaterThanDef",
    "check as z.core.$ZodCheckMinLengthDef",
  ]],
  ["src/models/workflows/person-lookup/input.ts", [
    'Object.fromEntries(Object.entries(shape).map(([key, field]) => [key, field.unwrap()])) as { [Key in keyof Shape]: ReturnType<Shape[Key]["unwrap"]> }',
  ]],
]);

export function boundarySourceViolations(path: string, content: string): readonly string[] {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];
  const reviewed = [...REVIEWED_SYNTAX_SITES.get(path) ?? []];
  function report(node: ts.Node, message: string): void {
    const index = reviewed.length === 0 ? -1 : reviewed.indexOf(node.getText(source).replaceAll(/\s+/gu, " "));
    if (index === -1) violations.push(`${path}: ${message}`);
    else reviewed.splice(index, 1);
  }
  function inspectInterfaceAndAny(node: ts.Node): void {
    if (ts.isInterfaceDeclaration(node) && node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) {
      const identity = `${path}:${node.name.text}`;
      if (!EXPORTED_OPERATIONAL_INTERFACE_ALLOWLIST.has(identity)) violations.push(`${identity}: exported boundary interface has no schema`);
    }
    if (node.kind === ts.SyntaxKind.AnyKeyword) violations.push(`${path}: any is forbidden at a boundary`);
  }
  function inspectAlias(node: ts.Node): void {
    if (ts.isTypeAliasDeclaration(node) && node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) {
      const identity = `${path}:${node.name.text}`;
      const type = node.type;
      const schemaDerived = ts.isTypeReferenceNode(type) && ts.isQualifiedName(type.typeName)
        && ts.isIdentifier(type.typeName.left) && type.typeName.left.text === "z"
        && ["infer", "input", "output"].includes(type.typeName.right.text);
      if (!schemaDerived && !EXPORTED_OPERATIONAL_INTERFACE_ALLOWLIST.has(identity)
        && !(path === "src/rules/validation/canonical-json.ts" && node.name.text === "JsonValue")) {
        violations.push(`${identity}: exported boundary type is not schema-derived`);
      }
    }
  }
  function inspectRecord(node: ts.Node): void {
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && node.typeName.text === "Record"
      && node.typeArguments?.length === 2) {
      const value = node.typeArguments[1];
      const proofShapeIntrospection = path === "src/models/validation/proof-shape.ts"
        && node.typeArguments[0]?.kind === ts.SyntaxKind.StringKeyword
        && value.kind === ts.SyntaxKind.UnknownKeyword;
      if (!proofShapeIntrospection && (value.kind === ts.SyntaxKind.UnknownKeyword
        || ts.isTypeReferenceNode(value) && ts.isIdentifier(value.typeName) && value.typeName.text === "JsonValue")) {
        report(node, "decision-bearing open Record is forbidden at a boundary");
      }
    }
  }
  function inspectAssertion(node: ts.Node): void {
    const constAssertion = ts.isAsExpression(node) && ts.isTypeReferenceNode(node.type)
      && ts.isIdentifier(node.type.typeName) && node.type.typeName.text === "const";
    if (!ZOD_INTROSPECTION_IMPLEMENTATIONS.has(path)
      && ((ts.isAsExpression(node) && !constAssertion) || ts.isTypeAssertionExpression(node))) {
      report(node, "unchecked type assertion at a boundary");
    }
  }
  function inspectCall(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const call = node.expression;
      if (ts.isIdentifier(call.expression) && call.expression.text === "z" && call.name.text === "object") {
        report(node, "z.object is open; use z.strictObject");
      }
      if (["passthrough", "strip"].includes(call.name.text)) report(node, `${call.name.text} opens or silently strips a boundary`);
      if (call.name.text === "parse" && node.arguments[0] && ts.isBinaryExpression(node.arguments[0])
        && node.arguments[0].operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        && ts.isObjectLiteralExpression(node.arguments[0].right)) {
        report(node, "parse cannot default malformed boundary input to an empty object");
      }
    }
  }
  function visit(node: ts.Node): void {
    inspectInterfaceAndAny(node);
    inspectAlias(node);
    inspectRecord(node);
    inspectAssertion(node);
    inspectCall(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return violations;
}

const BOUNDARY_SOURCE_SCOPES = [
  "src/models",
  "src/rules/commands",
  "src/rules/identity",
  "src/rules/time",
  "src/rules/validation",
  "src/rules/write-safety",
  "src/workflow-kit/validation",
  "src/backend/app/composition/runtime-composition.ts",
  "src/backend/app/config",
  ":(glob)src/backend/storage/sqlite/*-contracts.ts",
  "src/backend/transports/http/routes",
];

function readBoundarySource(path: string): string {
  return readFileSync(join(REPO_ROOT, path), "utf8");
}

function scanBoundarySources(readSource = readBoundarySource): string[] {
  return BOUNDARY_SOURCE_SCOPES.flatMap(scope => {
    const files = gitVisibleFiles([scope]).filter(path => path.endsWith(".ts") && !path.endsWith(".d.ts"));
    assert.ok(files.length > 0, `No boundary source files found for ${scope}`);
    return files.flatMap(path => boundarySourceViolations(path, readSource(path)));
  });
}

describe("strict boundary schemas", () => {
  it("keeps discovered boundary schemas recursively strict", assertDiscoveredBoundarySchemasAreStrict);

  it("keeps boundary fixture names unique", () => {
    assert.equal(new Set(BOUNDARY_SCHEMA_FIXTURES.map(({ name }) => name)).size, BOUNDARY_SCHEMA_FIXTURES.length);
  });

  for (const entry of BOUNDARY_SCHEMA_FIXTURES) for (const [index, fixture] of entry.fixtures.entries()) {
    it(`parses and checks unknown keys: ${entry.name} fixture ${index}`, () => {
      const parsed = entry.schema.parse(fixture);
      const paths = objectPaths(parsed).filter(path => {
        const text = pathText(path);
        return !entry.openFixturePaths?.some(open => text === open || text.startsWith(`${open}.`));
      });
      for (const path of paths) {
        const text = pathText(path);
        assert.equal(entry.schema.safeParse(addUnknown(parsed, path)).success, false,
          `${entry.name} accepted unknown key at ${text || "$"}`);
      }
    });
  }

  it("walks every object arm nested under arrays, unions, lazies, and wrappers", () => {
    const nested = z.lazy(() => z.strictObject({
      entries: z.array(z.union([
        z.strictObject({ kind: z.literal("left"), value: z.strictObject({ label: z.string() }) }),
        z.strictObject({ kind: z.literal("right"), value: z.strictObject({ count: z.number() }) }),
      ])).optional(),
    }));
    assert.deepEqual(strictnessViolations(nested), []);
    assert.deepEqual(strictnessViolations(z.lazy(() => z.union([
      z.strictObject({ safe: z.string() }), z.object({ unsafe: z.string() }),
    ]))), ["$<lazy>|1"]);
    const fixtures = [
      { entries: [{ kind: "left", value: { label: "x" } }] },
      { entries: [{ kind: "right", value: { count: 1 } }] },
    ];
    for (const fixture of fixtures) for (const path of objectPaths(fixture)) {
      assert.equal(nested.safeParse(addUnknown(fixture, path)).success, false);
    }
  });

  it("rejects unschematized interfaces, open schemas, any, assertions, and catch/default parsing", () => {
    const fixture = [
      "export interface DurableThing { value: any }",
      "export const Schema = z.object({ value: z.string() }).passthrough();",
      "export const value = input as DurableThing;",
      "export const parsed = Schema.parse(input ?? {});",
    ].join("\n");
    assert.equal(boundarySourceViolations("src/models/new-boundary.ts", fixture).length >= 5, true);
  });

  it("keeps relocated validation classifications exact to their reviewed files and types", () => {
    const path = "src/models/validation/new-boundary.ts";
    const source = [
      "export interface TimelineRepository { read(): unknown }",
      "export interface ContractSchemaLeaf { value: string }",
      "export type ProofShapeField = { value: string };",
      "export type ProofShape = { value: string };",
      "export interface RerunMappingView { value: string }",
      "export interface ResolvedSchemaPath { value: string }",
      "export type SchemaPathFailure = { value: string };",
      "export const inspected = raw as Record<string, unknown>;",
      "export const anything: any = inspected;",
      "export const open = z.object({ value: z.string() });",
      "export const parsed = open.parse(input ?? {});",
    ].join("\n");
    const violations = boundarySourceViolations(path, source);
    for (const name of ["TimelineRepository", "ContractSchemaLeaf", "ProofShapeField", "ProofShape",
      "RerunMappingView", "ResolvedSchemaPath", "SchemaPathFailure"]) {
      assert.ok(violations.some((violation) => violation.includes(`${path}:${name}:`)), name);
    }
    for (const rule of ["unchecked type assertion", "decision-bearing open Record", "any is forbidden",
      "z.object is open", "parse cannot default malformed boundary input"]) {
      assert.ok(violations.some((violation) => violation.includes(rule)), rule);
    }
    assert.ok(boundarySourceViolations("src/models/validation/proof-shape.ts",
      "export const dynamic = input as Record<string, JsonValue>;")
      .some((violation) => violation.includes("decision-bearing open Record")));
  });

  it("keeps current boundary sources free of unreviewed escape hatches", () => {
    assert.deepEqual(scanBoundarySources(), []);
  });

  it("discovers and rejects escape hatches planted in durable and wire boundaries", () => {
    const durable = "src/models/run/record.ts";
    const wire = "src/models/dashboard/bootstrap.ts";
    const sqlite = "src/backend/storage/sqlite/run-store-contracts.ts";
    const route = "src/backend/transports/http/routes/search-schema.ts";
    const planted = new Map([
      [durable, "const planted = RunRecordSchema.parse(input ?? {});"],
      [wire, "const planted = input as DashboardBootstrap;"],
      [sqlite, "export interface PlantedBoundary { value: string }"],
      [route, "const planted: Record<string, unknown> = {};"],
    ]);
    const violations = scanBoundarySources(path => `${readBoundarySource(path)}\n${planted.get(path) ?? ""}`);
    assert.deepEqual(violations.sort(), [
      `${sqlite}:PlantedBoundary: exported boundary interface has no schema`,
      `${route}: decision-bearing open Record is forbidden at a boundary`,
      `${wire}: unchecked type assertion at a boundary`,
      `${durable}: parse cannot default malformed boundary input to an empty object`,
    ]);
  });
});
