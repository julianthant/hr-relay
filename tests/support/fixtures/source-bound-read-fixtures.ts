import { z } from "zod";
import { flow } from "../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import { defineServiceStore, defineTaskStoreRegistry } from "../../../src/workflow-kit/task-registry.js";
import { defineTask } from "../../../src/workflow-kit/task.js";
import { defineTaskContract } from "../../../src/models/task/task-contract.js";
import { EidSchema, ScenarioIdSchema, taskId } from "../../../src/rules/identity/ids.js";
import { defineCanonicalInput } from "../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import type { WriteFixtureWorld } from "./write-sequencer-fixtures.js";

const Input = z.strictObject({ eid: EidSchema, memo: z.string().optional() });
const Output = z.strictObject({ eid: EidSchema });
const scenario = ScenarioIdSchema.parse("ocr/capability-wiring-happy");
export const sourceBoundReadContract = defineTaskContract({ id: taskId("ocr/extract-form-page"), title: "Read submitted memo", effect: "read",
  input: Input, output: Output, errorCodes: ["provider-unavailable"], subject: { kind: "none", reason: "synthetic read-only source proof" },
  scenarios: [scenario], freshness: { defaultMaxAgeMs: Number.POSITIVE_INFINITY, defaultOverride: "forbidden" },
  provenance: { default: "live" }, example: { eid: "10812345" } });
function eligibilityContract() {
  return defineTaskContract({ id: sourceBoundReadContract.id, title: sourceBoundReadContract.title, effect: "read",
  input: Input, output: Output, errorCodes: sourceBoundReadContract.errorCodes, subject: sourceBoundReadContract.subject,
  scenarios: [scenario], freshness: { defaultMaxAgeMs: 30000, defaultOverride: "forbidden" },
  provenance: { default: "live" }, example: sourceBoundReadContract.example });
}
export const eligibilityRead = eligibilityContract();
export const retryingRead = eligibilityContract();
export const sourceBoundReadDescriptor = defineWorkflowDescriptor({ id: "source-read", version: 1,
  contractFingerprint: "a".repeat(64), code: "sr", label: "Source read", icon: "Search", category: "operations",
  canonicalInput: defineCanonicalInput(Input, z.strictObject({ eid: EidSchema, memo: z.string().optional() }), [{ eid: "10812345" }]),
  inputSubject: "eid", surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: {}, details: [], identity: { matchKey: (input) => input.eid }, presentation: { title: (input) => input.eid },
  scenarios: ["source-read/happy"],
  flow: flow(Input).step("read", sourceBoundReadContract, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => input })
    .build({ schema: Output, dependsOn: ["read"], derive: ({ outputs }) => outputs.read }),
});
const failedReadCalls = new WeakMap<WriteFixtureWorld, readonly number[]>();
export function failSourceBoundReadCalls(world: WriteFixtureWorld, calls: readonly number[]): void {
  failedReadCalls.set(world, [...calls]);
}
export function sourceBoundReadStores(world: WriteFixtureWorld, failOnCall?: number | readonly number[], onRead?: () => void,
  contract: typeof sourceBoundReadContract = sourceBoundReadContract) {
  let calls = 0;
  const retry = contract === retryingRead ? { attempts: 2, backoffMs: 17, retryOn: "transient" } as const : undefined;
  const task = defineTask(contract, { sessions: [], ...(retry ? { retry } : {}), async run({ input, ctx }) {
    calls += 1;
    if (retry && calls === 2) ctx.fail("provider-unavailable", "Synthetic temporary read failure", { transient: true });
    if ((typeof failOnCall === "number" ? calls === failOnCall : failOnCall?.includes(calls)) || failedReadCalls.get(world)?.includes(calls)) throw new Error("fixture downstream failure");
    if (contract === eligibilityRead && input.memo === "alias") ctx.recordData({ direction: "read", field: "eid", value: input.eid,
      aliases: [{ path: [], source: { kind: "dependency", nodeId: "confirmed", path: ["eid"] } }] });
    else ctx.recordData({ direction: "read", field: "eid", value: input.eid });
    onRead?.();
    world.onRead?.();
    world.events.push(`read:${input.memo ?? "absent"}`);
    return { eid: input.eid };
  } });
  return defineTaskStoreRegistry([defineServiceStore("ocr", { read: task })], {
    scenarioIds: [scenario], tasks: [{ id: sourceBoundReadContract.id, effect: sourceBoundReadContract.effect }],
  });
}

export const failedSourceReadDescriptor = defineWorkflowDescriptor({ id: sourceBoundReadDescriptor.id, version: 1,
  contractFingerprint: sourceBoundReadDescriptor.contractFingerprint, code: "sr", label: "Source read", icon: "Search", category: "operations",
  canonicalInput: sourceBoundReadDescriptor.canonicalInput, inputSubject: "eid", surface: { shape: "single" }, enqueue: "reject-active",
  actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [], identity: { matchKey: (input) => input.eid },
  presentation: { title: (input) => input.eid }, scenarios: ["source-read/happy"],
  flow: flow(Input).step("read", sourceBoundReadContract, { dependsOn: [], replay: "always-rerun", bind: ({ input }) => input })
    .step("finish", sourceBoundReadContract, { dependsOn: ["read"], replay: "checkpoint", bind: ({ input }) => input })
    .build({ schema: Output, dependsOn: ["finish"], derive: ({ outputs }) => outputs.finish }),
});
