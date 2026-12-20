import { createHash } from "node:crypto";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { dataOriginViewsOf } from "../../../../src/backend/app/composition/dashboard/run-detail-descriptors.js";
import { detailDescriptors } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { STEP_PROOF_MODULES } from "../../../../src/backend/app/registries/step-proof-modules.js";
import { TASK_STORES } from "../../../../src/backend/app/registries/task-registry.js";
import {
  descriptorSetHash, PUBLIC_WORKFLOW_DESCRIPTORS, publicWorkflowDescriptor, READABLE_WORKFLOW_IDS, readableWorkflowDescriptor, stepProofDescriptorOf,
} from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { DESCRIPTORS, descriptorSetHash as registryDescriptorSetHash, READABLE_WORKFLOW_MODULES, SERVER_REGISTRY } from "../../../../src/backend/app/registries/workflow-registry.js";

const storeSystems = new Map(TASK_STORES.flatMap(store => store.kind === "browser"
  ? Object.values(store.tasks).map(({ contract }) => [String(contract.id), String(store.driver.system)] as const) : []));
const modules = [...READABLE_WORKFLOW_MODULES, ...STEP_PROOF_MODULES];

it("gives every data origin the system of the store that implements its task, including step proofs", () => {
  const origins = modules.flatMap(module => dataOriginViewsOf(module));
  expect(STEP_PROOF_MODULES.length).toBeGreaterThan(0);
  expect(origins.length).toBeGreaterThan(0);
  expect(origins.map(({ taskId, system }) => [taskId, system])).toEqual(origins.map(({ taskId }) => [taskId, storeSystems.get(taskId)]));
  expect(new Set(origins.map(({ system }) => system))).toContain(undefined);
  expect(origins.filter(origin => "system" in origin && origin.system === undefined)).toEqual([]);
});

it("resolves the same descriptors as the registered modules", () => {
  for (const { descriptor } of READABLE_WORKFLOW_MODULES) {
    expect(readableWorkflowDescriptor(descriptor.id)).toBe(descriptor);
    expect(detailDescriptors.resolve(descriptor.id)).toBe(descriptor);
    expect(publicWorkflowDescriptor(descriptor.id)).toBe(SERVER_REGISTRY[descriptor.id]?.descriptor);
  }
  for (const { descriptor } of STEP_PROOF_MODULES) {
    expect(stepProofDescriptorOf(descriptor.id)).toBe(descriptor);
    expect(detailDescriptors.resolve(descriptor.id)).toBe(descriptor);
    expect(readableWorkflowDescriptor(descriptor.id)).toBeUndefined();
  }
  expect(READABLE_WORKFLOW_IDS).toEqual(READABLE_WORKFLOW_MODULES.map(({ descriptor }) => descriptor.id));
  expect(PUBLIC_WORKFLOW_DESCRIPTORS).toEqual(DESCRIPTORS);
  expect(stepProofDescriptorOf("missing-workflow")).toBeUndefined();
  expect(detailDescriptors.resolve("missing-workflow")).toBeUndefined();
});

it("hashes a descriptor set independently of its order and shares one implementation", () => {
  const expected = createHash("sha256").update("hrauto:descriptor-set:v1\0aa\nbb\ncc").digest("hex");
  expect(descriptorSetHash(["cc", "aa", "bb"])).toBe(expected);
  expect(registryDescriptorSetHash).toBe(descriptorSetHash);
});

async function staticImports(entry: string) {
  const { metafile } = await build({ entryPoints: [entry], bundle: true, write: false, metafile: true, platform: "node", format: "esm",
    packages: "external", outdir: "unused", logLevel: "silent" });
  const reached = new Set([entry]), packages = new Set<string>();
  for (const file of reached) {
    for (const { path, kind, external } of metafile.inputs[file]?.imports ?? []) {
      if (kind === "dynamic-import") continue;
      if (external === true) packages.add(path);
      else reached.add(path);
    }
  }
  return { files: [...reached], packages: [...packages] };
}

const lanes = {
  "src/backend/app/composition/dashboard/run-detail.ts": {
    systems: [
      "crm/driver/registry-data", "crm/driver/registry-schema", "crm/driver/ui-registry",
      "kuali/driver/action-list-ui-registry", "kuali/driver/rrss-finalization-ui-registry", "kuali/driver/rrss-identity-ui-registry",
      "kuali/driver/rrss-read-ui-registry", "kuali/driver/rrss-registry-evidence", "kuali/driver/ui-registry",
      "new-kronos/driver/registry-schema", "new-kronos/driver/timecard-elements", "new-kronos/driver/ui-registry",
      "ucpath/driver/person-org-ui-registry", "ucpath/driver/smart-hr-receipt-ui-registry", "ucpath/driver/smart-hr-search-ui-registry",
      "ucpath/driver/smart-hr-template-ui-registry", "ucpath/driver/smart-hr-verification", "ucpath/driver/ui-person-org-detail",
      "ucpath/driver/ui-registry", "ucpath/driver/ui-registry-schema", "ucpath/termination-verdict", "ui-task-links",
    ],
    runtime: ["build-id", "source-digest", "workers/worker-messages", "writes/write-input-rebuild", "writes/write-resolution-binding"],
  },
  "src/backend/app/composition/dashboard/notification-model.ts": { systems: [], runtime: ["build-id", "source-digest"] },
  "src/backend/storage/sqlite/read-model/model-lane.ts": { systems: [], runtime: [] },
};

async function expectLight(entry: keyof typeof lanes) {
  const allowed = lanes[entry];
  const { files, packages } = await staticImports(entry);
  const under = (folder: string) => files.filter(file => file.startsWith(folder)).map(file => file.slice(folder.length, -".ts".length)).sort();
  expect(files.length).toBeGreaterThan(100);
  expect(under("src/backend/systems/")).toEqual(allowed.systems);
  expect(under("src/backend/runtime/")).toEqual(allowed.runtime);
  expect(files.filter(file => /\/(?:task-registry|task-store-loaders|session-provider|interpreter|duo-[^/]+-gate|write-recovery)\.ts$/u.test(file)
    && file.startsWith("src/backend/"))).toEqual([]);
  expect(packages.filter(name => name.startsWith("playwright"))).toEqual([]);
  return { files, packages, under };
}

it("loads only passive declarations and pure rules into the model lane through the run view", async () => {
  await expectLight("src/backend/app/composition/dashboard/run-detail.ts");
});

it("keeps the HTTP server, Queue composition and assistant replies out of the run view's cold import", async () => {
  const { files, packages, under } = await expectLight("src/backend/app/composition/dashboard/run-detail.ts");
  expect(under("src/backend/transports/")).toEqual([]);
  expect(under("src/backend/assistant/")).toEqual(["usage-counts"]);
  expect(files.filter(file => ["queue", "queue-process-facts", "queue-summaries", "runtime-contracts"]
    .some(name => file === `src/backend/app/composition/dashboard/${name}.ts`))).toEqual([]);
  expect(packages.filter(name => name.startsWith("@hono/") || name.startsWith("node:http"))).toEqual([]);
});

it("keeps the notification view and the lane itself free of system code", async () => {
  await expectLight("src/backend/app/composition/dashboard/notification-model.ts");
  await expectLight("src/backend/storage/sqlite/read-model/model-lane.ts");
});
