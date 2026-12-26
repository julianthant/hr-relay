import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { SERVER_REGISTRY } from "../../../src/backend/app/registries/workflow-registry.js";
import { TargetNotFoundError } from "../../../src/backend/runs/commands/refusals.js";
import { createStartPlanService } from "../../../src/backend/runs/commands/start-plan-service.js";
import { planStart } from "../../../src/backend/runs/start/plan.js";
import { StartStepOmissionRefusedError } from "../../../src/backend/runs/start/step-selection.js";
import { readAttachmentTask } from "../../../src/backend/systems/servicenow/tasks/read-attachment.js";
import { inquiryExample } from "../../../src/models/systems/servicenow/inquiry.js";
import { OCR_INPUT_EXAMPLE } from "../../../src/models/workflows/ocr/input.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { TaskError } from "../../../src/workflow-kit/errors.js";
import { taskFailer } from "../../../src/workflow-kit/task.js";
import { OATH_APPROVAL } from "../../support/fixtures/oath-signature.js";
import { CONFIG_SNAPSHOT, NOW } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory } from "../../support/fixtures/phase1f-run-fixtures.js";

const submission = { ...inquiryExample, readingId: OCR_INPUT_EXAMPLE.readingId, roster: null, reading: { kind: "subscription" } };
const start = { workflowId: "oath-upload", submissions: [submission], dryRun: true };

function startFixture() {
  const withAuthorityTransaction = vi.fn(() => { throw new Error("Unexpected authority transaction"); });
  const listByItem = vi.fn(() => []);
  const deps = {
    authority: { withAuthorityTransaction },
    authorityRead: { authority: { runs: { listByItem, admission: () => ({ state: "open" as const }) } } },
    descriptors: { resolve: (workflowId: string) => SERVER_REGISTRY[workflowId]?.descriptor },
    clock: manualClock(new Date(NOW)), ids: sequentialIdFactory(), planTtlMs: 600_000,
    configFingerprint: CONFIG_SNAPSHOT.fingerprint, configSnapshotId: CONFIG_SNAPSHOT.configSnapshotId, plannedBy: "local-operator",
  };
  return { deps, service: createStartPlanService(deps), listByItem, withAuthorityTransaction };
}

it("refuses a direct Start targeting an upload-only workflow before persisting a plan", () => {
  const { service, withAuthorityTransaction, listByItem } = startFixture();
  assert.throws(() => service.plan({ ...start, workflowId: "oath-upload-only" }),
    error => error instanceof TargetNotFoundError && error.message === "workflow oath-upload-only is not registered; nothing to plan");
  expect(withAuthorityTransaction).not.toHaveBeenCalled();
  expect(listByItem).not.toHaveBeenCalled();
});

it("refuses an inquiry-only step request that explicitly omits the required signer work", () => {
  const { service, withAuthorityTransaction, listByItem } = startFixture();
  assert.throws(() => service.plan({ ...start, selectedStepKeys: ["inquiry"], stepOmissions: [{ step: "members", facts: {} }] }),
    error => error instanceof StartStepOmissionRefusedError && error.code === "step-not-omittable"
      && error.message === "oath-upload start step members declares no omission; it must run");
  expect(withAuthorityTransaction).not.toHaveBeenCalled();
  expect(listByItem).not.toHaveBeenCalled();
});

it.each([
  ["uploadMode", "upload-only"],
  ["approval", { ...OATH_APPROVAL, digest: "f".repeat(64) }],
  ["sourceRunId", OATH_APPROVAL.sourceRunId],
] as const)("refuses a direct Oath Upload submission carrying %s", (field, value) => {
  const { deps, listByItem } = startFixture();
  const descriptor = deps.descriptors.resolve(start.workflowId);
  assert.ok(descriptor);
  expect(descriptor.input.safeParse(submission).success).toBe(true);
  const plan = planStart({ ...deps, authority: deps.authorityRead }, {
    ...start, descriptor, submissions: [{ ...submission, [field]: value }],
    priority: "interactive", shape: "single", configFingerprint: deps.configFingerprint,
    configSnapshotId: deps.configSnapshotId, plannedBy: deps.plannedBy,
  });
  expect(plan.planned).toEqual([]);
  expect(plan.refused).toMatchObject([{ entry: 1, code: "input-invalid" }]);
  expect(plan.refused[0]?.message).toContain(field);
  expect(listByItem).not.toHaveBeenCalled();
});

it("checks the reviewed PDF bytes before binding the attachment and performs no filing", async () => {
  const original = Buffer.from("%PDF-1.7\nSynthetic A");
  const changed = Buffer.from("%PDF-1.7\nSynthetic B");
  const target = { ...inquiryExample, document: { ...inquiryExample.document, bytes: original.length,
    sha256: createHash("sha256").update(original).digest("hex") } };
  const input = readAttachmentTask.contract.input.parse({ ...target, preview: true });
  const bindAttachment = vi.fn();
  const recordData = vi.fn();
  const forbidden = vi.fn(() => { throw new Error("Unexpected filing operation"); });
  const driver = { system: "servicenow" as const, bindAttachment, stage: forbidden, lookup: forbidden, submit: forbidden };
  const open = vi.fn(() => Promise.resolve(Readable.from([changed])));
  const invoke = () => readAttachmentTask.impl.run({ input, ctx: {
    driver, signal: new AbortController().signal, log: { debug() {}, info() {}, warn() {} },
    recordData, captureScreenshot: async () => undefined, fail: taskFailer(readAttachmentTask.contract),
    artifacts: { open, put: forbidden },
  } });

  assert.equal(changed.length, original.length);
  await assert.rejects(invoke, error => error instanceof TaskError && error.code === "OATH_INQUIRY_UNPROVED"
    && error.message.includes("The PDF bytes do not match the reviewed document."));
  expect(bindAttachment).not.toHaveBeenCalled();
  expect(recordData).not.toHaveBeenCalled();

  open.mockResolvedValueOnce(Readable.from([original]));
  await expect(invoke()).resolves.toEqual(target);
  expect(open.mock.calls).toEqual([[input.document], [input.document]]);
  expect(bindAttachment.mock.calls).toEqual([[target, original]]);
  expect(forbidden).not.toHaveBeenCalled();
});
