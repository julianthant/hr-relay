import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { it } from "vitest";
import { z } from "zod";
import { ActivityReportSelectionSchema, ActivityReportWireSchema } from "../../../src/models/dashboard/activity.js";
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import { REDACTION_SURFACES, scannedSurfaceModules, type RedactionSurface } from "./helpers/redaction-surface-audit.js";

type SchemaChild = readonly [suffix: string, schema: z.core.$ZodType];
type SchemaLocation = Readonly<{ surface: string; path: string }>;

function schemaChildren(schema: z.core.$ZodType): readonly SchemaChild[] {
  if (schema instanceof z.core.$ZodObject) {
    const { catchall, shape } = schema._zod.def;
    const children: SchemaChild[] = Object.entries(shape).map(([key, child]) => [
      /^[A-Za-z_$][\w$]*$/u.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`, child,
    ]);
    if (catchall !== undefined && !(catchall instanceof z.core.$ZodNever)) children.push([".*", catchall]);
    return children;
  }
  if (schema instanceof z.core.$ZodUnion) return schema._zod.def.options.map((child, index) => [`|${index}`, child]);
  if (schema instanceof z.core.$ZodArray) return [["[]", schema._zod.def.element]];
  if (schema instanceof z.core.$ZodTuple) {
    const { items, rest } = schema._zod.def;
    const children: SchemaChild[] = items.map((child, index) => [`[${index}]`, child]);
    if (rest) children.push(["[...]", rest]);
    return children;
  }
  if (schema instanceof z.core.$ZodRecord) return [["{key}", schema._zod.def.keyType], [".*", schema._zod.def.valueType]];
  if (schema instanceof z.core.$ZodIntersection) return [["&0", schema._zod.def.left], ["&1", schema._zod.def.right]];
  return wrappedChildren(schema);
}

function wrappedChildren(schema: z.core.$ZodType): readonly SchemaChild[] {
  if (schema instanceof z.core.$ZodLazy) return [["", schema._zod.def.getter()]];
  if (schema instanceof z.core.$ZodPipe) return [["", schema._zod.def.out]];
  if (schema instanceof z.core.$ZodOptional || schema instanceof z.core.$ZodNullable
    || schema instanceof z.core.$ZodDefault || schema instanceof z.core.$ZodPrefault
    || schema instanceof z.core.$ZodReadonly || schema instanceof z.core.$ZodNonOptional
    || schema instanceof z.core.$ZodCatch || schema instanceof z.core.$ZodExactOptional) {
    return [["", schema._zod.def.innerType]];
  }
  return [];
}

function indexSurfaceSchemas(
  schema: z.core.$ZodType,
  { surface, path }: SchemaLocation,
  seen: Set<z.core.$ZodType>,
  locations: Map<z.core.$ZodType, SchemaLocation>,
): void {
  if (seen.has(schema)) return;
  seen.add(schema);
  if (!locations.has(schema)) locations.set(schema, { surface, path });
  for (const [suffix, child] of schemaChildren(schema)) {
    indexSurfaceSchemas(child, { surface, path: path + suffix }, seen, locations);
  }
}

function wireExportCoverage(
  modules: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  surfaces: readonly RedactionSurface[],
): ReadonlyMap<string, SchemaLocation | undefined> {
  const locations = new Map<z.core.$ZodType, SchemaLocation>();
  for (const { id, schema } of surfaces) locations.set(schema, { surface: id, path: "$" });
  for (const { id, schema } of surfaces) indexSurfaceSchemas(schema, { surface: id, path: "$" }, new Set(), locations);

  const activity = surfaces.find(({ id, schema }) => id === "wire/activity-report" && schema === ActivityReportSelectionSchema);
  const { volume, ...reportFields } = ActivityReportWireSchema.shape;
  const selectedFields: Readonly<Record<string, z.core.$ZodType>> = ActivityReportSelectionSchema.shape;
  if (activity !== undefined && ActivityReportWireSchema._zod.def.catchall instanceof z.core.$ZodNever
    && ActivityReportSelectionSchema._zod.def.catchall instanceof z.core.$ZodNever
    && volume.unwrap() === selectedFields.volume
    && Object.entries(reportFields).every(([key, field]) => field === selectedFields[key])) {
    if (!locations.has(ActivityReportWireSchema)) locations.set(ActivityReportWireSchema, { surface: activity.id, path: "$" });
  }

  const coverage = new Map<string, SchemaLocation | undefined>();
  for (const [module, exports] of modules) {
    for (const [name, value] of Object.entries(exports)) {
      if (name.endsWith("WireSchema") && value instanceof z.core.$ZodType) {
        coverage.set(`${module} ${name}`, locations.get(value));
      }
    }
  }
  return coverage;
}

const modulePath = "src/models/dashboard/coverage-fixture.ts";
const EmbeddedWireSchema = z.strictObject({ summary: z.string() });
const surface: RedactionSurface = {
  id: "wire/fixture",
  module: modulePath,
  egress: "operator-loopback",
  schema: z.strictObject({ payload: z.array(EmbeddedWireSchema).optional() }),
};

it("reports an unrelated wire export even when a registered surface has the same field name", () => {
  const UnrelatedWireSchema = z.strictObject({ summary: z.string() });
  const UnrelatedScalarWireSchema = z.string();
  const coverage = wireExportCoverage(new Map([[modulePath, { UnrelatedWireSchema, UnrelatedScalarWireSchema }]]), [surface]);
  assert.deepEqual([...coverage], [
    [`${modulePath} UnrelatedWireSchema`, undefined],
    [`${modulePath} UnrelatedScalarWireSchema`, undefined],
  ]);
});

it("binds an embedded wire export to its registered surface and exact path", () => {
  const coverage = wireExportCoverage(new Map([[modulePath, { EmbeddedWireSchema }]]), [surface]);
  assert.deepEqual([...coverage], [[`${modulePath} EmbeddedWireSchema`, { surface: "wire/fixture", path: "$.payload[]" }]]);
});

it("covers the actual wire exports of every reviewed surface module", async () => {
  const modules = new Map<string, Readonly<Record<string, unknown>>>();
  for (const module of scannedSurfaceModules()) {
    const namespace: unknown = await import(pathToFileURL(join(REPO_ROOT, module)).href);
    assert.ok(namespace !== null && typeof namespace === "object", `${module}: expected a module namespace`);
    const entries: [string, unknown][] = Object.entries(namespace);
    modules.set(module, Object.fromEntries(entries));
  }

  const coverage = wireExportCoverage(modules, REDACTION_SURFACES);
  assert.ok(coverage.has("src/models/dashboard/settings-editor.ts EditableSettingsLeafWireSchema"));
  const uncovered = [...coverage].filter(([, location]) => location === undefined).map(([name]) => name);
  assert.deepEqual(uncovered, [], `exported wire schemas without registered coverage:\n  ${uncovered.join("\n  ")}`);
  assert.deepEqual(coverage.get("src/models/dashboard/activity.ts ActivityReportWireSchema"), {
    surface: "wire/activity-report", path: "$",
  });
});
