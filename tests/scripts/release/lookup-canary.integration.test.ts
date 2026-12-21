import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { checkPersonLookupCanaryUnderReleaseLock } from "../../../scripts/release/lookup-canary.js";
import * as isolation from "../../../src/backend/app/config/runtime-isolation.js";
import * as testData from "../../../src/backend/app/test-data/compose.js";
import { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { PERSON_LOOKUP_CANARY } from "../../../src/models/config/test-data.js";
import { advanceProfileRegistryDocument, ProfileRegistryRowSchema } from "../../../src/models/profiles/profile.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { cliFixture, configFixture } from "../../backend/app/registries/registry-data-fixture.js";
import { persistRegistry } from "../../support/helpers/backend/historical-profile.js";
import { runtimeLifetimeLock } from "../../support/helpers/backend/runtime-lifetime.js";

afterEach(() => {
  vi.restoreAllMocks();
  configFixture.removeScratchRoots();
  cliFixture.removeCliRoots();
});

function readyWorkspace() {
  return ProfileRegistryRowSchema.parse({
    profileId: randomUUID(),
    registration: { workspace: true, operationId: randomUUID(), commandId: randomUUID(), writeId: randomUUID(), credentialRevision: 1 },
    lifecycle: "ready", credentialState: "saved", duoState: "not-set-up", createdAt: cliFixture.NOW,
  });
}

it("awaits stopped admission under the release lock before composing with the release checkout", async () => {
  const workspace = configFixture.scratch("relay-canary-workspace-"), checkout = cliFixture.checkout();
  vi.spyOn(isolation, "applicationDataWorkspace").mockReturnValue(workspace);
  const lifetime = await runtimeLifetimeLock();
  acquireEntrypointAdmission(workspace, "exclusive", lifetime).release();
  const stopped = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime);
  const outcome: Awaited<ReturnType<typeof testData.composeTestDataCommand>> = { exitCode: 0, output: "synthetic check" };
  const compose = vi.spyOn(testData, "composeTestDataCommand").mockImplementation(
    async (...call: Parameters<typeof testData.composeTestDataCommand>): ReturnType<typeof testData.composeTestDataCommand> => {
      const [admission, , args, options] = call;
      lifetime.assertHeld();
      expect(admission.lifetime).toBe(lifetime);
      expect(() => admission.checks.assertExclusive()).toThrow(/exclusive offline admission required/u);
      expect(admission.readProfileRegistry().profiles).toEqual([]);
      expect(() => stopped.assertLive()).toThrow(/released admission/u);
      expect(args).toEqual(["check", "--json", "--subject", PERSON_LOOKUP_CANARY.testSubject, "--workflow", PERSON_LOOKUP_CANARY.workflowId]);
      expect(options.repoRoot).toBe(checkout);
      return outcome;
    });
  const maintenance = vi.spyOn(RuntimeAdmission.issue, "acquireStoppedMachineControlMaintenance").mockResolvedValue(stopped);
  try {
    await expect(checkPersonLookupCanaryUnderReleaseLock(lifetime, checkout)).resolves.toEqual(outcome);
    expect(maintenance.mock.calls).toEqual([[workspace, lifetime, { convertPredecessor: true }]]);
    expect(compose).toHaveBeenCalledOnce();
    lifetime.assertHeld();
  } finally { stopped.release(); }
});

it.each([
  { name: "two ready owners", profiles: () => [readyWorkspace(), readyWorkspace()], reason: "ownership is ambiguous" },
  { name: "a wiped owner", profiles: () => [{ ...readyWorkspace(), credentialState: "wiped" as const }], reason: "owner is unavailable" },
  { name: "a cancelling owner", profiles: () => [{ ...readyWorkspace(), lifecycle: "cancelling" as const }], reason: "owner is unavailable" },
  { name: "an unfinished registration", pending: true, reason: "unfinished profile operation" },
  { name: "an empty registry with prior history", reason: "owner is unavailable" },
])("refuses $name before composing the release canary check", async ({ profiles, pending, reason }) => {
  const workspace = configFixture.scratch("relay-canary-workspace-"), checkout = cliFixture.checkout();
  vi.spyOn(isolation, "applicationDataWorkspace").mockReturnValue(workspace);
  const compose = vi.spyOn(testData, "composeTestDataCommand").mockResolvedValue({ exitCode: 0, output: "unexpected synthetic check" });
  const lifetime = await runtimeLifetimeLock();
  const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
  try {
    const prior = machine.readProfileRegistry();
    if (pending) machine.machine.beginProfileSignUp({
      firstName: "Synthetic", lastName: "Owner", createdAt: IsoInstantSchema.parse(cliFixture.NOW), commandFingerprint: "a".repeat(64),
    });
    else if (profiles !== undefined) persistRegistry(machine, { ...prior, profiles: profiles() });
    else machine.machine.publishProfileRegistry(prior, advanceProfileRegistryDocument(prior, {}));
  } finally { machine.release(); }

  await expect(checkPersonLookupCanaryUnderReleaseLock(lifetime, checkout)).rejects.toThrow(reason);
  expect(compose).not.toHaveBeenCalled();
  acquireEntrypointAdmission(workspace, "exclusive", lifetime).release();
});
