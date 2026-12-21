import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { moduleReferences } from "../../../scripts/build/workflow-source.js";
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import { resolveImport } from "../tooling/module-imports.js";

const dashboard = "src/backend/app/composition/dashboard";
const contextComposition = `${dashboard}/data.ts`;
const contextQuery = "src/backend/runs/queries/data.ts";
const rerunQuery = `${dashboard}/rerun-values-query.ts`;
const rerunReader = "src/backend/runs/start/rerun-values.ts";
const forbidden = [
  rerunQuery,
  rerunReader,
  "src/backend/runs/start/rerun-value-source.ts",
  "src/backend/runs/start/rerun-source.ts",
  "src/backend/runs/start/rerun.ts",
  "src/backend/runs/start/standalone-ocr-rerun.ts",
  "src/backend/runs/lifecycle/standalone-ocr-page-replay.ts",
  `${dashboard}/dashboard-commands.ts`,
];

function valueClosure(entry: string, fixtures: ReadonlyMap<string, string> = new Map()): ReadonlySet<string> {
  const sources = { has: (path: string) => fixtures.has(path) || statSync(join(REPO_ROOT, path), { throwIfNoEntry: false })?.isFile() === true };
  const closure = new Set<string>();
  const pending = [entry];
  for (const path of pending) {
    if (closure.has(path)) continue;
    closure.add(path);
    const text = fixtures.get(path) ?? readFileSync(join(REPO_ROOT, path), "utf8");
    for (const { specifier, typeOnly } of moduleReferences(path, text).references) {
      if (typeOnly || (!specifier.startsWith(".") && !specifier.startsWith("@/"))) continue;
      const target = resolveImport(path, specifier, sources);
      assert.ok(target, `${path} cannot resolve ${specifier}`);
      pending.push(target);
    }
  }
  return closure;
}

function forbiddenReach(closure: ReadonlySet<string>): string[] {
  return forbidden.filter(path => closure.has(path));
}

it("keeps the Rerun source reader out of archived Context value imports", () => {
  const context = valueClosure(contextComposition);
  assert.deepEqual(forbiddenReach(context), []);
  assert.ok(context.has(contextQuery));

  const bridge = `${dashboard}/rerun-bridge.ts`;
  const planted = new Map([
    [contextComposition, 'import { readRerunValues } from "./rerun-bridge.js"; export const read = readRerunValues;'],
    [bridge, 'export { readRerunValues } from "../../../runs/start/rerun-values.js";'],
    [rerunReader, "export const readRerunValues = () => null;"],
  ]);
  assert.deepEqual(forbiddenReach(valueClosure(contextComposition, planted)), [rerunReader]);
  planted.set(bridge, 'export type { readRerunValues } from "../../../runs/start/rerun-values.js";');
  planted.set(contextComposition, [
    'import "./rerun-bridge.js";',
    'import type { readRerunValues } from "../../../runs/start/rerun-values.js";',
    "export type Read = typeof readRerunValues;",
  ].join("\n"));
  assert.deepEqual(forbiddenReach(valueClosure(contextComposition, planted)), []);

  const source = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");
  assert.match(source(`${dashboard}/dashboard-services.ts`), /composeRerunValuesQuery\(runDetailDeps,\s*ctx\.verifyOcrRerunPdf\)/u);
  assert.match(source(`${dashboard}/seeded-section-reads.ts`), /composeRerunValuesQuery\(input\.runDetail\)/u);
  assert.match(source("src/backend/transports/http/routes/dashboard-features.ts"), /deps\.data\s*\?\?\s*composeDataQueries\(deps\.runDetail,\s*composeRerunValuesQuery\(deps\.runDetail\)\)/u);
});
