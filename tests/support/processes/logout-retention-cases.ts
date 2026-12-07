import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { hasUnprovedSourceClosure } from "../../../src/backend/storage/source-closure.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { composeProfileRuntime } from "../../../src/backend/app/composition/profile-runtime.js";
import { initializeRegisteredPersonStores } from "../../../src/backend/app/composition/startup-person-stores.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { DatabaseSync } from "node:sqlite";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { LogoutOperationSchema } from "../../../src/models/profiles/profile.js";
import { runLogoutSeedCase } from "./logout-retention-seed.js";
import { runLogoutResumeCase } from "./logout-retention-resume.js";
import { runLogoutFaultCase } from "./logout-retention-faults.js";

type LogoutRetentionInput = { scenario: string; workspace: string; profileId: string; crashNonce?: string | undefined; workerEntry: string };

function logoutPaths({ workspace, profileId, crashNonce }: LogoutRetentionInput) {
  const nonce = z.uuid().parse(crashNonce), marker = join(workspace, `.logout-publication-${nonce}.json`);
  const root = join(workspace, rebuildRuntimeIsolation.stateRoot), path = join(root, "profiles", profileId, "state.db");
  const operations = join(root, "machine", "operations");
  const retainedRegistry = () => z.object({ profiles: z.array(z.object({ profileId: z.uuid(), lifecycle: z.string() })) })
    .parse(JSON.parse(fs.readFileSync(join(root, "machine", "profiles.json"), "utf8")));
  const operationPath = () => {
    const names = fs.readdirSync(operations).filter(name => name.endsWith(".json"));
    assert.equal(names.length, 1); assert.ok(names[0]); return join(operations, names[0]);
  };
  const readOperation = () => LogoutOperationSchema.parse(JSON.parse(fs.readFileSync(operationPath(), "utf8")));
  return { nonce, marker, root, path, operations, retainedRegistry, operationPath, readOperation };
}

async function openLogoutContext(input: LogoutRetentionInput, paths: ReturnType<typeof logoutPaths>) {
  const { workspace } = input;
  const controller = await RuntimeLifetimeLock.acquire(0);
  const machine = acquireEntrypointAdmission(workspace, "exclusive", controller);
  const wall = manualClock(new Date("2026-10-21T12:01:00.000Z"));
  const fields = { email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: wall.now().toISOString() };
  return { ...input, ...paths, controller, machine, wall, fields };
}

export type LogoutRetentionContext = Awaited<ReturnType<typeof openLogoutContext>>;
export type LogoutRetentionWorld = LogoutRetentionContext & { predecessor: boolean; protectedPath: string; runtime: ReturnType<typeof composeProfileRuntime> };

async function openLogoutWorld(context: LogoutRetentionContext): Promise<LogoutRetentionWorld> {
  const { scenario, workspace, profileId, nonce, root, operations, readOperation, retainedRegistry, controller, wall } = context;
  let { machine } = context;
  const predecessor = fs.existsSync(join(workspace, `.logout-predecessor-${nonce}.json`));
  const protectedPath = join(root, "profiles", profileId, "credentials", "protected.json");
  if (predecessor && !fs.readdirSync(operations).some(name => name.endsWith(".json"))) {
    machine.release();
    await initializeRegisteredPersonStores(workspace, controller, { primaryDisplay: null }, wall);
    machine = acquireEntrypointAdmission(workspace, "shared", controller);
  }
  if (scenario === "logout-unknown") {
    const source = fs.readFileSync(protectedPath), operation = readOperation();
    machine.release();
    await initializeRegisteredPersonStores(workspace, controller, { primaryDisplay: null }, wall);
    machine = acquireEntrypointAdmission(workspace, "shared", controller);
    assert.equal(readOperation().operationId, operation.operationId);
    assert.equal(retainedRegistry().profiles.find(row => row.profileId === profileId)?.lifecycle, "cancelling");
    assert.deepEqual(fs.readFileSync(protectedPath), source);
  }
  const runtime = composeProfileRuntime({ admission: machine, clock: wall, hostFacts: { primaryDisplay: null } });
  return { ...context, machine, predecessor, protectedPath, runtime };
}

export async function runLogoutRetentionCase(input: LogoutRetentionInput): Promise<void> {
  const { scenario } = input;
  const paths = logoutPaths(input);
  if (scenario === "logout-exit-only") {
    process.once("disconnect", () => { process.exit(91); });
    process.send?.({ scenario, assertionsComplete: true });
    await new Promise<never>(() => { setInterval(() => {}, 1000); });
  }
  const context = await openLogoutContext(input, paths);
  if (scenario.startsWith("logout-seed")) return runLogoutSeedCase(context);
  const world = await openLogoutWorld(context);
  if (scenario === "logout-resume") return runLogoutResumeCase(world);
  if (scenario === "logout-collision") return runLogoutCollisionCase(world);
  if (scenario === "logout-predecessor-windows-refusal") return runLogoutWindowsRefusalCase(world);
  return runLogoutFaultCase(world);
}

async function runLogoutCollisionCase({ scenario, workspace, profileId, nonce, path, fields, readOperation, retainedRegistry, protectedPath, runtime, machine }: LogoutRetentionWorld) {
  const operation = readOperation(), before = fs.readFileSync(protectedPath);
  const marker = z.strictObject({ valueId: z.uuid(), collisionCommandId: z.uuid() }).parse(JSON.parse(fs.readFileSync(join(workspace, `.logout-predecessor-${nonce}.json`), "utf8")));
  const authorized = runtime.storage.session.authorizeLogoutContinuation(fields);
  assert.equal(authorized.state, "authorized"); if (authorized.state !== "authorized") throw new Error("collision-logout-verifier-refused");
  assert.equal(authorized.resume().state, "cancelling");
  const { CommandIdentityConflictError } = await import("../../../src/rules/commands/commands.js");
  const collision = (error: unknown): boolean => error instanceof CommandIdentityConflictError || error instanceof Error
    && (collision(error.cause) || error instanceof AggregateError && error.errors.some(collision));
  await assert.rejects(runtime.logout.awaitClosurePreparation(profileId), collision);
  assert.deepEqual(fs.readFileSync(protectedPath), before);
  assert.equal(readOperation().operationId, operation.operationId); assert.deepEqual(readOperation().source, operation.source);
  assert.equal(retainedRegistry().profiles.find(row => row.profileId === profileId)?.lifecycle, "cancelling");
  const database = new DatabaseSync(path, { readOnly: true });
  try { assert.equal(database.prepare("SELECT COUNT(*) AS count FROM commands WHERE id=?").get(marker.collisionCommandId)?.count, 0); }
  finally { database.close(); }
  assert.throws(() => machine.release(), error => hasUnprovedSourceClosure(error));
  process.send?.({ scenario, assertionsComplete: true }); return;
}

async function runLogoutWindowsRefusalCase({ scenario, workspace, profileId, root, fields, wall, controller, readOperation, predecessor, protectedPath, runtime, machine }: LogoutRetentionWorld) {
  assert.equal(process.platform, "win32"); assert.equal(predecessor, true);
  const source = fs.readFileSync(protectedPath), operation = readOperation();
  const authorized = runtime.storage.session.authorizeLogoutContinuation(fields);
  assert.equal(authorized.state, "authorized"); if (authorized.state !== "authorized") throw new Error("predecessor-logout-verifier-refused");
  assert.equal(authorized.resume().state, "cancelling");
  const custodyUnavailable = (error: unknown): boolean => error instanceof Error
    && (("code" in error && error.code === "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE") || custodyUnavailable(error.cause)
      || error instanceof AggregateError && error.errors.some(custodyUnavailable));
  await runtime.logout.awaitClosurePreparation(profileId);
  assert.equal(runtime.storage.session.resumeLogout(operation.operationId).state, "signed-out");
  await runtime.logout.close(); machine.release();
  await initializeRegisteredPersonStores(workspace, controller, { primaryDisplay: null }, wall);
  machine = acquireEntrypointAdmission(workspace, "shared", controller);
  runtime = composeProfileRuntime({ admission: machine, clock: wall, hostFacts: { primaryDisplay: null } });
  assert.throws(() => runtime.storage.session.signIn(fields), error => error instanceof Error
    && "code" in error && error.code === "PROFILE_STARTUP_CONVERSION_REFUSED" && custodyUnavailable(error.cause));
  assert.deepEqual(fs.readFileSync(protectedPath), source);
  assert.equal(fs.existsSync(join(root, "machine", "erasures", `${profileId}.json`)), false);
  assert.equal(operation.profileId, profileId);
  process.send?.({ scenario, assertionsComplete: true }); return;
}
