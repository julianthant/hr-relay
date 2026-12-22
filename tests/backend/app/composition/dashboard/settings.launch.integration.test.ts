import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { describe, it } from "vitest";
import { createComposedDashboardReadHost } from "../../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { composeSettings } from "../../../../../src/backend/app/composition/dashboard/settings.js";
import { activeSettingsRuntimeIdentity } from "../../../../../src/backend/runtime/settings/settings-runtime.js";
import { createCanonicalCredentials } from "../../../../../src/backend/storage/configuration/canonical-credential-store.js";
import { createCredentialStore, observeCredentialPresence } from "../../../../../src/backend/storage/configuration/credential-store.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../../src/backend/storage/source-closure.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { registerSettingsRoutes } from "../../../../../src/backend/transports/http/routes/settings.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsApplyInputSchema } from "../../../../../src/models/config/protected-settings.js";
import { EditableSettingsWireSchema, LaunchSettingsWireSchema } from "../../../../../src/models/dashboard/settings-editor.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { seedInitialSettingsRuntimeConfig } from "../../../../support/fixtures/operator-command-fixtures.js";
import { NOW } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { openBoundDatabaseFixture } from "../../../../support/helpers/admission-fixture.js";

type SettingsInput = Parameters<typeof composeSettings>[0];

async function withComposedSettings(lane: boolean, work: (world: Awaited<ReturnType<typeof composedSettings>>) => Promise<void>) {
  const world = await composedSettings(lane);
  try { await work(world); }
  finally { await world.close(); }
}

async function composedSettings(lane: boolean) {
  const clock = manualClock(new Date(NOW));
  const fixture = await openBoundDatabaseFixture("settings-launch", clock);
  const { database, profile: { admission } } = fixture;
  const lanes = createComposedDashboardReadHost({ admission, database, clock });
  seedInitialSettingsRuntimeConfig(database, clock);
  const store = createCredentialStore({ admission, stateRoot: admission.stateRoot });
  const save = (entries: Readonly<Record<string, { set: string } | { clear: true }>>) => {
    const saved = store.apply(ProtectedSettingsApplyInputSchema.parse({ commandId: randomUUID(), commandFingerprint: "d".repeat(64),
      expectedRevision: store.read().revision, protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, writeId: randomUUID(), updatedAt: NOW, entries }));
    assert.equal(saved.state, "applied");
  };
  const open = (overrides: Partial<SettingsInput> = {}) => {
    const settings = composeSettings({ database, clock, environment: {}, hostFacts: { primaryDisplay: null }, active: activeSettingsRuntimeIdentity,
      credentials: store, readProtectedPresence: () => observeCredentialPresence(store, admission),
      ...(lane ? { readLanes: lanes, withReadProof: <T>(read: () => T) => admission.machine.withDashboardReadProof(read) } : {}), ...overrides });
    const app: DashboardApp = new Hono();
    app.onError((error, c) => c.json({ message: error.message }, 500));
    registerSettingsRoutes(app, settings.routes);
    const read = async (path: string) => {
      const response = await app.request(path);
      return { status: response.status, body: await response.text() };
    };
    return { editable: settings.editable, launch: () => read("/api/v1/settings/editable?view=launch"), editor: () => read("/api/v1/settings/editable") };
  };
  return { admission, store, save, open, close: async () => {
    await lanes.close();
    await fixture.close();
  } };
}

const presence = (username: boolean, password: boolean) => ({ state: "available", entries: [
  { name: "ucpathUserId", present: username },
  { name: "ucpathPassword", present: password },
  { name: "sharepointOnboardingRosterUrl", present: false },
] });

describe.each([{ route: "navigation lane", lane: true }, { route: "direct read", lane: false }])("launch Settings through the $route", ({ lane }) => {
  it("serves presence without values and reports a removed sign-in at the next read", () => withComposedSettings(lane, async ({ save, open }) => {
    save({ ucpathUserId: { set: "synthetic-launch-user" }, ucpathPassword: { set: "synthetic-launch-password" } });
    const settings = open();
    const saved = await settings.launch();
    assert.equal(saved.status, 200, saved.body);
    assert.equal(/synthetic-launch|valueId|updatedAt/u.test(saved.body), false);
    const launch = LaunchSettingsWireSchema.parse(JSON.parse(saved.body));
    assert.equal(launch.runtimeStatus.state, "current");
    assert.deepEqual(launch.protectedSettings, presence(true, true));

    save({ ucpathPassword: { clear: true } });
    assert.deepEqual(LaunchSettingsWireSchema.parse(JSON.parse((await settings.launch()).body)).protectedSettings, presence(true, false));
    const editor = await settings.editor();
    assert.equal(editor.status, 200, editor.body);
    EditableSettingsWireSchema.parse(JSON.parse(editor.body));
  }));

  it("serves unknown presence for a protected record held for conversion or failing validation", () => withComposedSettings(lane, async ({ admission, store, save, open }) => {
    save({ ucpathUserId: { set: "synthetic-launch-user" } });
    const settings = open();
    const { revision } = store.read();
    const canonical = createCanonicalCredentials(admission);
    for (const [index, schemaVersion] of [4, 999].entries()) {
      canonical.replaceRecord("protected", revision + index, { schemaVersion });
      const reply = await settings.launch();
      assert.equal(reply.status, 200, reply.body);
      assert.deepEqual(LaunchSettingsWireSchema.parse(JSON.parse(reply.body)).protectedSettings, { state: "unknown" });
    }
  }));

  it.each([
    { failure: "an unproved source closure", message: /authority-source-closure-unproved/u,
      read: () => { throw new AuthoritySourceClosureUnprovedError([new Error("synthetic close failure")]); } },
    { failure: "a credential store of another owner", message: /credential-store-owner-mismatch/u, read: undefined },
  ])("fails the read for $failure", ({ message, read }) => withComposedSettings(lane, async ({ admission, store, open }) => {
    const reply = await open({ readProtectedPresence: read ?? (() => observeCredentialPresence({ ...store }, admission)) }).launch();
    assert.equal(reply.status, 500, reply.body);
    assert.match(reply.body, message);
  }));

  it.each(["served", "unreadable"] as const)("fails the read when the workspace is superseded while presence is %s", outcome => withComposedSettings(lane, async ({ admission, store, open }) => {
    let current = true;
    const canonical = createCanonicalCredentials(admission);
    if (outcome === "unreadable") canonical.replaceRecord("protected", store.read().revision, { schemaVersion: 4 });
    const settings = open({ assertCurrent: () => { if (!current) throw new Error("synthetic-workspace-superseded"); },
      readProtectedPresence: () => {
        current = false;
        return observeCredentialPresence(store, admission);
      } });
    const reply = await settings.launch();
    assert.equal(reply.status, 500, reply.body);
    assert.match(reply.body, /synthetic-workspace-superseded/u);
  }));
});

it("keeps the reused editor document when the launch view is read between two editor reads", () => withComposedSettings(true, async ({ open }) => {
  const settings = open();
  const first = await settings.editable();
  assert.equal((await settings.launch()).status, 200);
  assert.equal(await settings.editable(), first);
}));
