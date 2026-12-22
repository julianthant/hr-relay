import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createProfileRegistry } from "../../../src/backend/profiles/registry.js";
import { createDuoCredentialStore } from "../../../src/backend/storage/configuration/duo-credential-store.js";
import { DuoReenrolOperationSchema } from "../../../src/models/profiles/profile.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { persistRegistry, seedHistoricalProfile } from "../../support/helpers/backend/historical-profile.js";
import type { createProfileSessionWorld } from "../../support/helpers/backend/profile-session-world.js";

type World = Awaited<ReturnType<typeof createProfileSessionWorld>>;
type Fields = Parameters<World["signUp"]>[1];

export function workflowDuo(machine: World, profileId: string) {
  const owner = machine.machine.profiles.admitProfile(profileId);
  try {
    const store = createDuoCredentialStore(owner, systemClock);
    return { identity: store.identity(), ready: store.credentials().map(row => row.credentialId), rows: store.read().credentials };
  } finally { owner.release(); }
}

export async function leftoverAfterBoot(machine: World, fields: Fields) {
  const session = machine.open();
  const alex = await machine.signUp(session, fields);
  const before = workflowDuo(machine, alex.profileId);
  const opened = session.beginDuoReenrol(alex.token);
  await session.startDuoReenrol(alex.token, opened.operationId, "key");
  createProfileRegistry(machine.machine).advanceSession(null);
  const restarted = machine.open();
  await restarted.recoverOnboarding();
  const operationFile = join(machine.machineRoot, "machine", "operations", `${opened.operationId}.json`);
  const operation = DuoReenrolOperationSchema.parse(JSON.parse(readFileSync(operationFile, "utf8")));
  return { restarted, alex, before, operationId: opened.operationId, operationFile, operation };
}

export async function exerciseForeignDraft(machine: World, fields: Fields, operationId: string, operationFile: string) {
  const admission = machine.machine;
  const ownerOnly = admission.readProfileRegistry();
  const leftover = readFileSync(operationFile);
  const peer = await seedHistoricalProfile(admission, fields, "ready");
  createProfileRegistry(admission).advanceSession(null);
  const both = admission.readProfileRegistry();
  persistRegistry(admission, { ...both, profiles: both.profiles.filter(row => row.profileId === peer.profileId) });
  const session = machine.open();
  const sam = session.openInstallationPerson({ at: fields.createdAt });
  assert.ok(sam.state === "active" && sam.profileId === peer.profileId);
  const samCredentials = machine.credentialBytes(sam.profileId);
  const samDuoFile = join(machine.machineRoot, "machine", "duo-credentials", `${sam.profileId}.json`);
  const samDuoBytes = readFileSync(samDuoFile);
  const samDuo = workflowDuo(machine, sam.profileId);
  assert.equal(session.prepareCurrentStorage(sam.token).state, "available");
  assert.throws(() => session.readDuoReenrol(sam.token, operationId), { code: "PROFILE_SESSION_STALE" });
  await assert.rejects(session.cancelDuoReenrol(sam.token, operationId), { code: "PROFILE_SESSION_STALE" });
  assert.deepEqual(machine.credentialBytes(sam.profileId), samCredentials);
  assert.deepEqual(readFileSync(samDuoFile), samDuoBytes);
  assert.deepEqual(workflowDuo(machine, sam.profileId), samDuo);
  const logout = await machine.logOut(session, sam.token, "2026-09-06T12:45:00.000Z");
  assert.ok(logout.state === "signed-out" && "operationId" in logout);
  assert.deepEqual(session.settlement.resumeLogout(logout.operationId), { state: "signed-out" });
  assert.deepEqual(readFileSync(operationFile), leftover);

  const peerOnly = admission.readProfileRegistry();
  const ambiguous = { ...peerOnly, profiles: [...ownerOnly.profiles, ...peerOnly.profiles] };
  persistRegistry(admission, ambiguous);
  const boot = machine.open();
  assert.deepEqual(boot.openInstallationPerson({ at: "2026-09-06T12:50:00.000Z" }), {
    state: "refused", code: "PROFILE_MULTIPLE_PEOPLE", message: "2 people are set up in this installation. Relay opens for only one.",
  });
  assert.deepEqual(admission.readProfileRegistry(), ambiguous);
  assert.deepEqual(readFileSync(operationFile), leftover);
  persistRegistry(admission, { ...ambiguous, profiles: ownerOnly.profiles });
}
