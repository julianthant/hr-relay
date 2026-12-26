import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LAYERING_RATCHET } from "./helpers/ratchet-imports.js";
import { auditRebuildRatchetArm } from "./helpers/ratchet-arms.js";

export function writeFixture(root: string, path: string, content: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

export function runtimeCycles(): void {
  const root=join(tmpdir(),`hrauto-runtime-cycles-${process.pid}-${Date.now()}`);
  const target=join(root,"src/domain");mkdirSync(target,{recursive:true});
  try {
    for(const declaration of ['type B = import("./b.js").B;', 'type B = typeof import("./b.js");',
      'import type {B} from "./b.js";', 'import {type B} from "./b.js";', 'export type {B} from "./b.js";', 'export {type B} from "./b.js";']) {
      writeFileSync(join(target,"a.ts"),declaration+' export const A=1;');
      writeFileSync(join(target,"b.ts"),'import {A} from "./a.js"; export const B=A;');
      assert.deepEqual(auditRebuildRatchetArm("import-cycles",root).violations,[]);
    }
    for(const declaration of ['const load = () => import("./b.js");', 'async function load() { return import(`./b.js`); }',
      'import {B} from "./b.js";', 'import "./b.js";', 'export {B} from "./b.js";', 'export * from "./b.js";']) {
      writeFileSync(join(target,"a.ts"),declaration+' export const A=1;');
      assert.ok(auditRebuildRatchetArm("import-cycles",root).violations.length>0);
    }
  } finally {rmSync(root,{recursive:true,force:true});}
}

export function unclassifiedRoots(): void {
  const root = join(tmpdir(), `hrauto-unclassified-layers-${process.pid}-${Date.now()}`);
  try {
    writeFixture(root, "src/unclassified/value.ts", "export const value = true;\n");
    writeFixture(root, "src/unclassified.ts", "export const value = true;\n");
    assert.deepEqual([...auditRebuildRatchetArm("control-layering", root, []).violations].sort(), [
      "unclassified.ts: unclassified source root",
      "unclassified/value.ts: unclassified source root",
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export function backendLayers(): void {
  const root=join(tmpdir(),`hrauto-backend-layers-${process.pid}-${Date.now()}`);
  try {
    writeFixture(root,"src/backend/app/boot.ts","export const boot = true;\n");
    writeFixture(root,"src/backend/runtime/engine.ts","export const engine = true;\n");
    writeFixture(root,"src/backend/storage/repository.ts","export const repository = true;\n");
    writeFixture(root,"src/backend/workbooks/library.ts","export const library = true;\n");
    writeFixture(root,"src/backend/systems/browser-shared/adapter.ts","export const adapter = true;\n");
    writeFixture(root,"src/backend/app/worker/compose.ts","export const compose = true;\n");
    writeFixture(root,"src/models/value.ts","export const value = true;\n");
    writeFixture(root,"src/rules/pure.ts","export const pure = true;\n");
    writeFixture(root,"src/workflow-kit/task.ts","export const task = true;\n");
    writeFixture(root,"src/workflows/workflow.ts","export const workflow = true;\n");
    writeFixture(root,"src/dashboard/view.tsx","export const view = true;\n");
    writeFixture(root,"src/cli.ts","export const cli = true;\n");
    assert.deepEqual(auditRebuildRatchetArm("control-layering",root,[]).violations,[]);
    writeFixture(root,"src/backend/storage/repository.ts",'import { boot } from "../app/boot.js"; export const repository = boot;\n');
    writeFixture(root,"src/backend/systems/browser-shared/adapter.ts",'import { engine } from "../../runtime/engine.js"; export const adapter = engine;\n');
    writeFixture(root,"src/backend/runtime/engine.ts",'import type { compose } from "../app/worker/compose.js"; export type Engine = typeof compose;\n');
    writeFixture(root,"src/backend/workbooks/library.ts",'import { engine } from "../runtime/engine.js"; import { compose } from "../app/worker/compose.js"; export const library = [engine, compose];\n');
    writeFixture(root,"src/models/value.ts",'import type { engine } from "../backend/runtime/engine.js"; export type Value = typeof engine;\n');
    writeFixture(root,"src/rules/pure.ts",'import { boot } from "../backend/app/boot.js"; export const pure = boot;\n');
    writeFixture(root,"src/workflow-kit/task.ts",'import type { engine } from "../backend/runtime/engine.js"; export type Task = typeof engine;\n');
    writeFixture(root,"src/backend/accounts/account-service.ts",'import { boot } from "../app/boot.js"; import { engine } from "../runtime/engine.js"; export const service = { boot, engine };\n');
    writeFixture(root,"src/backend/misc/helper.ts","export const helper = true;\n");
    const issues=auditRebuildRatchetArm("control-layering",root,[]).violations.join("\n");
    assert.match(issues,/backend\/storage\/repository\.ts: layer inversion imports backend\/app\/boot\.ts/u);
    assert.match(issues,/backend\/systems\/browser-shared\/adapter\.ts: layer inversion imports backend\/runtime\/engine\.ts/u);
    assert.match(issues,/backend\/runtime\/engine\.ts: layer inversion imports backend\/app\/worker\/compose\.ts/u);
    assert.match(issues,/backend\/workbooks\/library\.ts: layer inversion imports backend\/runtime\/engine\.ts/u);
    assert.match(issues,/backend\/workbooks\/library\.ts: layer inversion imports backend\/app\/worker\/compose\.ts/u);
    assert.match(issues,/models\/value\.ts: layer inversion imports backend\/runtime\/engine\.ts/u);
    assert.match(issues,/rules\/pure\.ts: layer inversion imports backend\/app\/boot\.ts/u);
    assert.match(issues,/workflow-kit\/task\.ts: layer inversion imports backend\/runtime\/engine\.ts/u);
    assert.match(issues,/backend\/accounts\/account-service\.ts: layer inversion imports backend\/app\/boot\.ts/u);
    assert.match(issues,/backend\/accounts\/account-service\.ts: layer inversion imports backend\/runtime\/engine\.ts/u);
    assert.match(issues,/backend\/misc\/helper\.ts: unclassified backend responsibility/u);
  } finally {rmSync(root,{recursive:true,force:true});}
}

export function exactPairs(): void {
  const root = join(tmpdir(), `hrauto-layering-ratchet-${process.pid}-${Date.now()}`);
  const source = "models/value.ts";
  const target = "workflow-kit/task.ts";
  const ratchet = [[source, target]] as const;
  const importTask = 'import type { Task } from "../workflow-kit/task.js"; export type Value = Task;\n';
  try {
    writeFixture(root, `src/${source}`, importTask);
    writeFixture(root, `src/${target}`, "export type Task = string;\n");
    assert.deepEqual(auditRebuildRatchetArm("control-layering", root, ratchet).violations, []);
    assert.deepEqual(auditRebuildRatchetArm("control-layering", root, []).violations, [
      "models/value.ts: layer inversion imports workflow-kit/task.ts",
    ]);
    writeFixture(root, "src/models/other.ts", importTask);
    assert.deepEqual(auditRebuildRatchetArm("control-layering", root, ratchet).violations, [
      "models/other.ts: layer inversion imports workflow-kit/task.ts",
    ]);
    rmSync(join(root, "src/models/other.ts"));
    writeFixture(root, "src/workflow-kit/other.ts", "export type Task = string;\n");
    writeFixture(root, `src/${source}`, importTask.replace("task.js", "other.js"));
    assert.deepEqual(auditRebuildRatchetArm("control-layering", root, ratchet).violations, [
      "models/value.ts: layer inversion imports workflow-kit/other.ts",
      "stale layering ratchet: models/value.ts -> workflow-kit/task.ts",
    ]);
    writeFixture(root, `src/${source}`, "export type Value = string;\n");
    assert.deepEqual(auditRebuildRatchetArm("control-layering", root, ratchet).violations, [
      "stale layering ratchet: models/value.ts -> workflow-kit/task.ts",
    ]);
    rmSync(join(root, `src/${source}`));
    assert.deepEqual(auditRebuildRatchetArm("control-layering", root, ratchet).violations, [
      "stale layering ratchet: models/value.ts -> workflow-kit/task.ts",
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export function forbiddenDirections(): void {
  const root = join(tmpdir(), `hrauto-layering-direction-${process.pid}-${Date.now()}`);
  try {
    writeFixture(root, "src/backend/app/boot.ts", "export const boot = true;\n");
    writeFixture(root, "src/backend/storage/repository.ts", "export const repository = true;\n");
    writeFixture(root, "src/dashboard/view.tsx", "export const view = true;\n");
    writeFixture(root, "src/workflows/alpha/steps/read/step.ts", "export const step = true;\n");
    writeFixture(root, "src/workflows/alpha/tasks/drive.ts", 'import { repository } from "../../../backend/storage/repository.js"; export const drive = repository;\n');
    assert.deepEqual(auditRebuildRatchetArm("control-layering", root, []).violations, []);
    writeFixture(root, "src/workflows/alpha/steps/read/step.ts", 'import { boot } from "../../../../backend/app/boot.js"; export const step = boot;\n');
    writeFixture(root, "src/workflows/alpha/workflow.ts", 'import type { repository } from "../../backend/storage/repository.js"; export type Workflow = typeof repository;\n');
    writeFixture(root, "src/dashboard/view.tsx", 'import { boot } from "../backend/app/boot.js"; export const view = boot;\n');
    writeFixture(root, "src/backend/app/boot.ts", 'import { view } from "../../dashboard/view.js"; export const boot = view;\n');
    writeFixture(root, "src/dashboard/lazy.tsx", 'export const lazy = () => import("../backend/storage/repository.js");\n');
    writeFixture(root, "src/dashboard/typed.tsx", 'export type Typed = typeof import("../backend/storage/repository.js").repository;\n');
    assert.deepEqual([...auditRebuildRatchetArm("control-layering", root, [["workflows/alpha/steps/read/step.ts", "backend/app/boot.ts"]]).violations].sort(), [
      "backend/app/boot.ts: forbidden direction imports dashboard/view.tsx",
      "dashboard/lazy.tsx: forbidden direction imports backend/storage/repository.ts",
      "dashboard/typed.tsx: forbidden direction imports backend/storage/repository.ts",
      "dashboard/view.tsx: forbidden direction imports backend/app/boot.ts",
      "stale layering ratchet: workflows/alpha/steps/read/step.ts -> backend/app/boot.ts",
      "workflows/alpha/steps/read/step.ts: forbidden direction imports backend/app/boot.ts",
      "workflows/alpha/workflow.ts: forbidden direction imports backend/storage/repository.ts",
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export function approvedDelegations(): void {
  assert.deepEqual(LAYERING_RATCHET, [
    ["models/dashboard/bootstrap.ts", "workflow-kit/validation/module-role.ts"],
    ["models/dashboard/explorer-workflow.ts", "workflow-kit/validation/module-role.ts"],
    ["workflows/emergency-contact/workflow.ts", "workflows/emergency-contact-member/workflow.ts"],
    ["workflows/emergency-contact-member/steps/onbase-filing/step.ts", "workflows/onbase/steps/import-document/step.ts"],
    ["workflows/onboarding/steps/i9-search/step.ts", "workflows/i9-lookup/workflow.ts"],
  ]);
}

export function workflowDelegations(): void {
  const root = join(tmpdir(), `hrauto-workflow-delegation-${process.pid}-${Date.now()}`);
  const delegation = [["workflows/parent/workflow.ts", "workflows/child/workflow.ts"]] as const;
  try {
    writeFixture(root, "src/workflows/child/workflow.ts", "export const child = true;\n");
    writeFixture(root, "src/workflows/registry.ts", 'import { child } from "./child/workflow.js"; export const registry = [child];\n');
    writeFixture(root, "src/workflows/parent/workflow.ts", 'import { child } from "../child/workflow.js"; export const parent = child;\n');
    writeFixture(root, "src/workflows/parent/steps/run/step.ts", 'import { parent } from "../../workflow.js"; export const step = parent;\n');
    assert.deepEqual(auditRebuildRatchetArm("control-layering", root, delegation).violations, []);
    assert.deepEqual(auditRebuildRatchetArm("control-layering", root, []).violations, [
      "workflows/parent/workflow.ts: cross-workflow import workflows/child/workflow.ts",
    ]);
    writeFixture(root, "src/workflows/parent/steps/run/step.ts", 'import type { child } from "../../../child/workflow.js"; export type Step = typeof child;\n');
    assert.deepEqual(auditRebuildRatchetArm("control-layering", root, delegation).violations, [
      "workflows/parent/steps/run/step.ts: cross-workflow import workflows/child/workflow.ts",
    ]);
    writeFixture(root, "src/workflows/parent/steps/run/step.ts", "export const step = true;\n");
    writeFixture(root, "src/workflows/parent/workflow.ts", "export const parent = true;\n");
    assert.deepEqual(auditRebuildRatchetArm("control-layering", root, delegation).violations, [
      "stale layering ratchet: workflows/parent/workflow.ts -> workflows/child/workflow.ts",
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export function dependencyTargets(): void {
  for (const target of ["workflows/workflow.ts", "dashboard/view.tsx", "cli.ts"]) {
    const root = join(tmpdir(), `hrauto-layer-target-${process.pid}-${Date.now()}`);
    try {
      writeFixture(root, `src/${target}`, "export type Value = string;\n");
      writeFixture(root, "src/models/value.ts", "export type Value = string;\n");
      assert.deepEqual(auditRebuildRatchetArm("control-layering", root, []).violations, []);
      writeFixture(root, "src/models/value.ts", `export type { Value } from "../${target.replace(/\.tsx?$/u, ".js")}";\n`);
      assert.deepEqual(auditRebuildRatchetArm("control-layering", root, []).violations, [
        `models/value.ts: layer inversion imports ${target}`,
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
}
