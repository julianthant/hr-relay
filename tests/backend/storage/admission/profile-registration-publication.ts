import type { z } from "zod";
import type { ProfileStorageFixture } from "./profile-storage-fixture.js";
import { SignUpOperationSchema } from "../../../../src/models/profiles/profile.js";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import fs, { copyFileSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";

type OnboardingDraft = Extract<ReturnType<ProfileStorageFixture["session"]["signUp"]>, { state: "onboarding" }>;

export async function interruptProfilePublication(f: ProfileStorageFixture, draft: OnboardingDraft, operationPath: string) {
  const intentPath = join(f.workspace, ".tracker", "control", "profile-publication.json");
  const publicationBoundary = new Error("fixture actual registration publication boundary");
  const nativeRename = fs.renameSync;
  let publicationBoundaryObserved = false;
  const stopped = vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
    nativeRename(source, target);
    if (String(target) === intentPath && SignUpOperationSchema.parse(JSON.parse(readFileSync(operationPath, "utf8"))).phase === "publishing") {
      publicationBoundaryObserved = true;
      throw publicationBoundary;
    }
  });
  syncBuiltinESMExports();
  try { await assert.rejects(f.session.completeOnboarding(draft.token, draft.operationId), error => error === publicationBoundary); }
  finally {
    stopped.mockRestore();
    syncBuiltinESMExports();
  }
  assert.equal(publicationBoundaryObserved, true);
  return SignUpOperationSchema.parse(JSON.parse(readFileSync(operationPath, "utf8")));
}

export async function assertRegistrationRefusals(f: ProfileStorageFixture, publication: RuntimeAdmission,
  operation: z.infer<typeof SignUpOperationSchema>, operationPath: string) {
  assert.throws(() => Reflect.apply(f.machine.profiles.publishProfileRegistration, f.machine.profiles, [{ ...publication }, operation]), /missing or released admission/u);
  assert.throws(() => f.machine.profiles.publishProfileRegistration(publication, SignUpOperationSchema.parse({ ...operation, writeId: randomUUID() })));
  const protectedPath = join(publication.stateRoot, "credentials", "protected.json");
  const source = readFileSync(protectedPath), operationBefore = readFileSync(operationPath), registryBefore = f.registry.read();
  await assert.rejects(f.machine.profiles.captureStartupRegistrationProofs());
  const maintenance = f.machine.machine.acquireOfflineMaintenance();
  let proofs: Awaited<ReturnType<RuntimeAdmission["profiles"]["captureStartupRegistrationProofs"]>>;
  try { proofs = await f.machine.profiles.captureStartupRegistrationProofs(); }
  finally { maintenance.release(); }
  const proof = proofs.find(candidate => candidate.operationId === operation.operationId);
  assert.ok(proof);
  assert.throws(() => f.machine.profiles.publishProfileRegistration(publication, operation, { ...proof }), /profile-startup-registration-proof-changed/u);
  const heldProtected = join(f.workspace, "held-protected-source");
  renameSync(protectedPath, heldProtected);
  copyFileSync(heldProtected, protectedPath);
  try { assert.throws(() => f.machine.profiles.publishProfileRegistration(publication, operation, proof), /profile-startup-registration-proof-changed/u); }
  finally {
    rmSync(protectedPath);
    renameSync(heldProtected, protectedPath);
  }
  assert.deepEqual(readFileSync(protectedPath), source);
  assert.deepEqual(readFileSync(operationPath), operationBefore);
  assert.deepEqual(f.registry.read(), registryBefore);
}
