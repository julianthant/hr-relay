import assert from "node:assert/strict";
import { it } from "vitest";
import { z } from "zod";
import { REDACTION_SURFACES, surfaceLeaves, type RedactionSurface } from "./helpers/redaction-surface-audit.js";

/* ── the modules whose exported wire schemas must be covered ─────────────── */

const WIRE_SCHEMA_MODULES = [
  "../../../src/models/dashboard/actions.js",
  "../../../src/models/dashboard/activity.js",
  "../../../src/models/dashboard/artifacts.js",
  "../../../src/models/dashboard/bootstrap.js",
  "../../../src/models/dashboard/diagnostic-bundle.js",
  "../../../src/models/dashboard/explorer.js",
  "../../../src/models/dashboard/notification-wire.js", "../../../src/models/dashboard/primitives.js",
  "../../../src/models/dashboard/projection.js",
  "../../../src/models/dashboard/run-detail.js",
  "../../../src/models/dashboard/run-history.js",
  "../../../src/models/dashboard/start-plan.js",
  "../../../src/models/dashboard/storage.js",
  "../../../src/models/dashboard/subscription.js",
  "../../../src/models/dashboard/workbooks.js",
  "../../../src/models/intake/wire.js",
  "../../../src/models/trust/failure.js",
] as const;

/** `a.b[].c` is covered by `payload.a.b[].c`; a bare name is covered by `x.name`. */
function pathCoveredBy(candidate: string, owned: readonly string[]): boolean {
  return owned.some((path) => path === candidate || path.endsWith(`.${candidate}`));
}

function uncoveredWireExports(
  modules: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  surfaces: readonly RedactionSurface[],
): readonly string[] {
  const owned = surfaces.flatMap((surface) => surfaceLeaves(surface.schema).map(({ path }) => path));
  const registered = new Set(surfaces.map(({ schema }) => schema));
  const uncovered: string[] = [];
  for (const [module, exports] of modules) {
    for (const [name, value] of Object.entries(exports)) {
      if (!name.endsWith("WireSchema") || !(value instanceof z.ZodType)) continue;
      if (registered.has(value)) continue;
      const paths = surfaceLeaves(value).map(({ path }) => path);
      // Root-only schemas declare no field; their embedding surfaces audit the leaf.
      if (paths.length === 1 && paths[0] === "") continue;
      const missing = paths.filter((path) => !pathCoveredBy(path, owned));
      if (missing.length > 0) {
        uncovered.push(`${module} ${name}: leaves not carried by any registered surface — ${missing.join(", ")}`);
      }
    }
  }
  return uncovered;
}

const modulePath = "src/models/dashboard/coverage-fixture.ts";
const EmbeddedWireSchema = z.strictObject({ summary: z.string() });
const surface: RedactionSurface = {
  id: "wire/fixture",
  module: modulePath,
  egress: "operator-loopback",
  schema: z.strictObject({ payload: EmbeddedWireSchema }),
};

it("reports an unrelated wire export even when a registered surface has the same field name", () => {
  const UnrelatedWireSchema = z.strictObject({ summary: z.string() });
  const violations = uncoveredWireExports(new Map([[modulePath, { UnrelatedWireSchema }]]), [surface]);
  assert.equal(violations.length, 1);
  assert.match(violations[0] ?? "", /UnrelatedWireSchema/u);
});

it("covers a wire export actually embedded by a registered surface", () => {
  assert.deepEqual(uncoveredWireExports(new Map([[modulePath, { EmbeddedWireSchema }]]), [surface]), []);
});

it("covers every exported *WireSchema by a registered surface", async () => {
  const modules = new Map<string, Readonly<Record<string, unknown>>>();
  for (const specifier of WIRE_SCHEMA_MODULES) {
    const namespace: unknown = await import(specifier);
    assert.ok(namespace !== null && typeof namespace === "object", `${specifier}: expected a module namespace`);
    const relativeModule = `src/${specifier.split("/src/")[1] ?? ""}`.replace(/\.js$/, ".ts");
    const entries: [string, unknown][] = Object.entries(namespace);
    modules.set(relativeModule, Object.fromEntries(entries));
  }
  const uncovered = uncoveredWireExports(modules, REDACTION_SURFACES);
  assert.deepEqual(uncovered, [], `an exported wire schema escaped the audit:\n  ${uncovered.join("\n  ")}`);
});
