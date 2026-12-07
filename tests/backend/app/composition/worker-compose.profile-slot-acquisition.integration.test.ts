import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { composeSelectedProfileStorage } from "../../../../src/backend/app/composition/profile-runtime.js";
import { composeWorkerRuntime, type WorkerComposeInput } from "../../../../src/backend/app/composition/worker-compose.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { readLocalDebugLog } from "../../../../src/backend/storage/events/local-debug-log.js";
import { RuntimeCustodyUncertainError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthoritySchemaVersionError } from "../../../../src/backend/storage/sqlite/authority-errors.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/models/config/authority-schema-versions.js";
import { HOST_PRIMARY_DISPLAY_ENV } from "../../../../src/models/config/host-display.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { admitFixtureSlot } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

function failureMessages(error: unknown): string[] {
  if (error instanceof AggregateError) {
    const causes: readonly unknown[] = error.errors;
    return causes.flatMap(failureMessages);
  }
  return error instanceof Error ? [error.message] : [];
}

it.each([
  { failure: "open", name: "releases the profile admission when the real authority open refuses a newer schema" },
  { failure: "generation", name: "closes authority before releasing admission for a stale launch generation" },
  { failure: "slot", name: "closes authority before releasing admission for a mismatched launched slot" },
  { failure: "close", name: "reports uncertain custody and retains admission when authority cannot close" },
] as const)("$name", async ({ failure }) => {
  const profile = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  const workflow = "person-lookup";
  const futureVersion = CURRENT_AUTHORITY_SCHEMA_VERSION + 1;
  let issued: RuntimeAdmission | undefined;
  let opened: AuthorityDatabase | undefined;
  const events: string[] = [];

  try {
    copyFileSync("package.json", join(profile.workspace, "package.json"));
    const initialized = composeSelectedProfileStorage({
      machineAdmission: profile.machine, admission: profile.admission, clock,
      credentials: boundProfileCredentials(profile.admission), hostFacts: { primaryDisplay: null },
    });
    const slot = initialized.database.withAuthorityTransaction(repositories => {
      const now = clock.now().toISOString();
      const first = admitFixtureSlot(repositories, workflow, 1, now);
      admitFixtureSlot(repositories, workflow, 2, now);
      return first;
    });
    await initialized.account.close();
    initialized.database.close();

    const { activeProfileId, sessionGeneration } = profile.machine.readProfileRegistry();
    assert.ok(activeProfileId);
    assert.ok(sessionGeneration > 0);
    const open = AuthorityDatabase.open.bind(AuthorityDatabase);
    vi.spyOn(AuthorityDatabase, "open").mockImplementation((admission, options, ...rest) => {
      assert.equal(admission.profileBinding.profileId, activeProfileId);
      assert.equal(admission === profile.admission, false);
      issued = admission;
      events.push("authority open attempted");
      if (failure === "open") {
        using raw = new DatabaseSync(profile.path);
        raw.exec(`PRAGMA user_version = ${futureVersion}`);
      }
      opened = open(admission, options, ...rest);
      events.push("authority opened");
      return opened;
    });

    const running = composeWorkerRuntime({
      lifetimeLock: profile.lifetime, admission: profile.machine, isolation: rebuildRuntimeIsolation,
      repoRoot: profile.workspace, clock, env: {},
      args: [workflow, "--pool-index", failure === "slot" || failure === "close" ? "2" : "1",
        "--worker-id", slot.workerId, "--ordinal", String(slot.ordinal), "--launch-command-id", randomUUID(),
        "--profile-id", activeProfileId, "--session-generation", String(failure === "generation" ? sessionGeneration - 1 : sessionGeneration)],
      closeDatabase: database => {
        events.push("authority close attempted");
        if (failure === "close") database.withAuthorityTransaction(() => database.close());
        else database.close();
        assert.ok(issued);
        issued.assertLive();
        events.push("authority closed");
      },
      createSessionFactory: () => { throw new Error("profile and slot refusal must precede browser setup"); },
    });

    if (failure === "open") {
      await assert.rejects(running, (error: unknown) => {
        if (!(error instanceof AuthoritySchemaVersionError)) throw error;
        assert.equal(error.schemaVersion, futureVersion);
        return true;
      });
      assert.deepEqual(events, ["authority open attempted"]);
    } else if (failure === "close") {
      await assert.rejects(running, (error: unknown) => {
        if (!(error instanceof RuntimeCustodyUncertainError)) throw error;
        assert.equal(error.code, "RUNTIME_CUSTODY_UNCERTAIN");
        const messages = failureMessages(error);
        assert.ok(messages.includes("worker-slot-unavailable"));
        assert.ok(messages.includes("cannot close authority database during a transaction"));
        return true;
      });
      assert.deepEqual(events, ["authority open attempted", "authority opened", "authority close attempted"]);
    } else {
      await assert.rejects(running, {
        message: failure === "generation" ? "worker-launch-profile-changed" : "worker-slot-unavailable",
      });
      assert.deepEqual(events, ["authority open attempted", "authority opened", "authority close attempted", "authority closed"]);
    }

    assert.ok(issued);
    if (failure === "close") {
      assert.ok(opened);
      issued.assertLive();
      assert.equal(opened.getMeta().profileId, activeProfileId);
    } else {
      const released = issued;
      assert.throws(() => released.assertLive(), /missing or released admission/u);
      if (failure !== "open") {
        assert.ok(opened);
        const closed = opened;
        assert.throws(() => closed.getMeta(), /authority database is closed/u);
      }
    }
    profile.machine.assertLive();
    profile.lifetime.assertHeld();
  } finally {
    vi.restoreAllMocks();
    opened?.close();
    issued?.release();
    await profile.close();
  }
});

it("refuses a stale profile selection before reading build metadata", async () => {
  const profile = await createBoundProfileFixture({ pending: "onboarding" });
  try {
    await assert.rejects(composeWorkerRuntime({
      lifetimeLock: profile.lifetime, admission: profile.machine, isolation: rebuildRuntimeIsolation,
      repoRoot: profile.workspace, clock: manualClock(new Date("2026-10-21T12:00:00.000Z")), env: {},
      args: ["person-lookup", "--pool-index", "1"],
      createSessionFactory: () => { throw new Error("a stale profile must refuse before browser setup"); },
    }), { message: "profile-session-stale" });
    profile.machine.assertLive();
    profile.lifetime.assertHeld();
  } finally {
    await profile.close();
  }
});

it("records the startup database fault when the injected opener cannot be read", async () => {
  const profile = await createBoundProfileFixture();
  try {
    copyFileSync("package.json", join(profile.workspace, "package.json"));
    await assert.rejects(composeWorkerRuntime({
      lifetimeLock: profile.lifetime, admission: profile.machine, isolation: rebuildRuntimeIsolation,
      repoRoot: profile.workspace, clock: manualClock(new Date("2026-10-21T12:00:00.000Z")), env: {},
      args: ["person-lookup", "--pool-index", "1"],
      get openDatabase(): never { throw new Error("injected-opener-unreadable"); },
      createSessionFactory: () => { throw new Error("an unreadable opener must refuse before browser setup"); },
    }), { message: "injected-opener-unreadable" });
    const log = readLocalDebugLog(dirname(profile.path));
    assert.equal(log.state, "present");
    assert.ok(JSON.stringify(log.records).includes("DATABASE_WRITER_UNAVAILABLE"));
    profile.machine.assertLive();
    profile.lifetime.assertHeld();
  } finally {
    await profile.close();
  }
});

const STARTUP_READS: ReadonlySet<PropertyKey> = new Set(["clock", "ids", "repoRoot", "write", "log", "heartbeatIntervalMs", "openDatabase", HOST_PRIMARY_DISPLAY_ENV]);

function recording<T extends object>(target: T, reads: PropertyKey[]): T {
  return new Proxy(target, {
    get: (object, property) => {
      if (STARTUP_READS.has(property)) reads.push(property);
      return Reflect.get(object, property);
    },
  });
}

it.each([
  { stop: "stale", name: "reads no startup option before a stale selection refuses", message: "profile-session-stale", expected: [] },
  { stop: "build", name: "reads only clock, ids and repoRoot before missing build metadata refuses",
    message: /package\.json/u, expected: ["clock", "ids", "repoRoot"] },
  { stop: "open", name: "reads startup options in base order up to the injected authority opener", message: "injected-opener-refused",
    expected: ["clock", "ids", "repoRoot", "write", "log", "heartbeatIntervalMs", HOST_PRIMARY_DISPLAY_ENV, "openDatabase"] },
] as const)("$name", async ({ stop, message, expected }) => {
  const profile = await createBoundProfileFixture(stop === "stale" ? { pending: "onboarding" } : {});
  const reads: PropertyKey[] = [];
  try {
    if (stop === "open") copyFileSync("package.json", join(profile.workspace, "package.json"));
    const options: WorkerComposeInput = {
      lifetimeLock: profile.lifetime, admission: profile.machine, isolation: rebuildRuntimeIsolation,
      repoRoot: profile.workspace, clock: manualClock(new Date("2026-10-21T12:00:00.000Z")), env: recording({}, reads),
      args: ["person-lookup", "--pool-index", "1"],
      openDatabase: () => { throw new Error("injected-opener-refused"); },
      createSessionFactory: () => { throw new Error("startup refusal must precede browser setup"); },
    };
    await assert.rejects(composeWorkerRuntime(recording(options, reads)), { message });
    const first = reads.indexOf("clock");
    assert.deepEqual(first === -1 ? [] : reads.slice(first), expected);
    profile.machine.assertLive();
    profile.lifetime.assertHeld();
  } finally {
    await profile.close();
  }
});
