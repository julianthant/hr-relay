import assert from "node:assert/strict";
import type { ForkOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, vi } from "vitest";
import { createProfileSettingsProcesses } from "../../../../../src/backend/app/composition/dashboard/profile-settings-processes.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { SETTINGS_SCHEMA_HASH, deriveSettingsPatchFingerprint } from "../../../../../src/models/config/settings.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { settingsSetOperations } from "../../../../support/fixtures/settings-operation-fixtures.js";
import { releaseAdmissionFixtures } from "../../../../support/helpers/admission-fixture.js";
import { createDashboardPortTestWorld } from "../../../../support/helpers/backend/dashboard-port-world.js";
import { EditableSettingsWireSchema } from "../../../../../src/models/dashboard/settings-editor.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";

vi.mock("node:child_process", async original => {
  const childProcess = await original<typeof import("node:child_process")>();
  const { credentialKeychainTestEnvironment } = await import("../../../../support/helpers/credential-keychain-fake.js");
  const delayedStartup = `data:text/javascript,${encodeURIComponent(`
    const send = process.send.bind(process);
    process.send = (message, ...args) => {
      if (message?.kind !== "ready") return send(message, ...args);
      setTimeout(() => send(message, ...args), 10_100);
      return true;
    };
  `)}`;
  return { ...childProcess, fork(module: string | URL, args: readonly string[] = [], options: ForkOptions = {}) {
    if (args[3] !== "editor" && args[3] !== "ordinary-command") return childProcess.fork(module, args, options);
    return childProcess.fork(module, args, {
      ...options, env: credentialKeychainTestEnvironment(options.env ?? {}),
      execArgv: args[3] === "ordinary-command" ? [...options.execArgv ?? [], "--import", delayedStartup] : options.execArgv,
    });
  } };
});

describe("BFF spine flow (start plan -> kernel -> spans -> projection)", () => {

  it("serves the resolver-owned editor inventory and reads the persisted settings revision back", async () => {
    const h = await harness();
    const body = await json(await h.app.request("/api/v1/settings/editable"));
    assert.equal(Object.hasOwn(body, "catalog"), false);
    const initial = EditableSettingsWireSchema.parse(body);
    assert.equal(initial.revision, 1);
    assert.deepEqual(initial.sections.map((section) => section.id), ["general", "display", "performance", "paths", "routes", "annual-dates", "providers"]);
    const initialWidth = initial.sections.flatMap((section) => section.leaves).find((leaf) => leaf.path === "display.screenWidth");
    assert.equal(initialWidth?.source, "default");

    const patch = {
      "display.screenWidth": { set: 1980 },
      "display.screenHeight": { set: 1080 },
    } as const;
    const applied = await h.app.request("/api/v1/commands", {
      method: "POST",
      headers: OPERATOR_JSON_HEADERS,
      body: JSON.stringify({
        commandId: "00000000-0000-4000-8000-000000000096",
        requestedAt: h.clock.now().toISOString(),
        requestedBy: "local-operator",
        source: "settings-surface",
        family: "settings",
        type: "apply-settings",
        target: { expectedRevision: initial.revision },
        payload: {
          settingsSchemaHash: initial.settingsSchemaHash,
          patchFingerprint: deriveSettingsPatchFingerprint(patch),
          patch,
        },
      }),
    });
    assert.equal(applied.status, 200);
    const readback = EditableSettingsWireSchema.parse(await json(await h.app.request("/api/v1/settings/editable")));
    assert.equal(readback.revision, 2);
    const persistedWidth = readback.sections.flatMap((section) => section.leaves).find((leaf) => leaf.path === "display.screenWidth");
    assert.equal(persistedWidth?.source, "settings");
    assert.equal(persistedWidth?.effectiveValue, 1980);
    assert.equal(persistedWidth?.settingsValue, 1980);
  });


});

import { OPERATOR_JSON_HEADERS, disposeHttpRouteHarness, harness, json } from "../../../../support/helpers/backend/http-route-harness.js";
afterEach(disposeHttpRouteHarness);

const portWorld = createDashboardPortTestWorld(() => {}, releaseAdmissionFixtures);
afterEach(portWorld.cleanup);

it("applies a settings revision and reads it back through the composed runtime's read lane", async () => {
  const profile = await portWorld.createProfileFixture(manualClock(new Date()));
  const runtime = await portWorld.composeDashboardRuntime({ lifetimeLock: profile.lifetime, ...profile.dashboardInput,
    frontendPortOverride: 0, backendPortOverride: 0, isolation: rebuildRuntimeIsolation, env: {}, repoRoot: profile.workspace });
  try {
    const client = createDashboardClient({ baseUrl: `http://127.0.0.1:${String(runtime.port)}` });
    const before = await client.editableSettings();
    assert.equal(before.revision, 1);
    assert.deepEqual(await client.editableSettings(), before);
    const patch = settingsSetOperations({ display: { screenWidth: 1980, screenHeight: 1080 } });
    const applied = await client.applySettings({ commandId: "64646464-6464-4464-8464-646464646464", requestedAt: new Date().toISOString(),
      requestedBy: "local-operator", source: "settings-surface", family: "settings", type: "apply-settings", target: { expectedRevision: 1 },
      payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } });
    assert.equal(applied.state, "applied");
    const readback = await client.editableSettings();
    assert.equal(readback.revision, 2);
    assert.equal(readback.runtimeStatus.state, "current");
    assert.equal(readback.sections.flatMap(section => section.leaves).find(leaf => leaf.path === "display.screenWidth")?.settingsValue, 1980);
  } finally { await runtime.stop(); }
});

it("applies an ordinary Settings save during dashboard reads when the command worker boots slowly, then stops cleanly", async () => {
  const clock = manualClock(new Date());
  const profile = await portWorld.createProfileFixture(clock);
  const runtime = await portWorld.composeDashboardRuntime({ lifetimeLock: profile.lifetime, ...profile.dashboardInput,
    isolation: rebuildRuntimeIsolation, env: {}, repoRoot: profile.workspace, profileSettingsProcesses: createProfileSettingsProcesses });
  const origin = `http://127.0.0.1:${String(runtime.port)}`;
  const client = createDashboardClient({ baseUrl: origin });
  let stopFailure: unknown;
  try {
    const before = await client.editableSettings();
    const patch = settingsSetOperations({ display: { screenWidth: 1980, screenHeight: 1080 } });
    const commandId = randomUUID();
    const [response, concurrentRead] = await Promise.all([
      fetch(`${origin}/api/v1/commands`, { method: "POST", headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ commandId, requestedAt: clock.now().toISOString(),
          requestedBy: "local-operator", source: "settings-surface", family: "settings", type: "apply-settings",
          target: { expectedRevision: before.revision }, payload: { settingsSchemaHash: before.settingsSchemaHash,
            patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } }) }),
      client.editableSettings(),
    ]);
    assert.equal(concurrentRead.revision, before.revision);
    assert.equal(response.status, 200);
    const result = await json(response);
    assert.equal(result.state, "applied");
    assert.equal(result.commandId, commandId);
    assert.equal(result.settingsRevision, before.revision + 1);
    const readback = await client.editableSettings();
    assert.equal(readback.revision, before.revision + 1);
    assert.equal(readback.sections.flatMap(section => section.leaves).find(leaf => leaf.path === "display.screenWidth")?.settingsValue, 1980);
  } finally { await runtime.stop().catch((error: unknown) => { stopFailure = error; }); }
  assert.equal(stopFailure, undefined);
});

it("names a contended Settings save and preserves the revision for an exact retry", async () => {
  const h = await harness();
  const before = EditableSettingsWireSchema.parse(await json(await h.app.request("/api/v1/settings/editable")));
  const patch = settingsSetOperations({ display: { screenWidth: 1980, screenHeight: 1080 } });
  const commandId = randomUUID();
  const save = () => h.app.request("/api/v1/commands", {
    method: "POST",
    headers: OPERATOR_JSON_HEADERS,
    body: JSON.stringify({ commandId, requestedAt: h.clock.now().toISOString(),
      requestedBy: "local-operator", source: "settings-surface", family: "settings", type: "apply-settings",
      target: { expectedRevision: before.revision },
      payload: { settingsSchemaHash: before.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } }),
  });

  const writer = new DatabaseSync(join(h.stateRoot, "state.db"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    const refused = await save();
    assert.equal(refused.status, 422);
    assert.deepEqual(await json(refused), {
      state: "rejected", commandId, code: "DATABASE_WRITER_UNAVAILABLE", message: ERROR_CATALOG.DATABASE_WRITER_UNAVAILABLE.text,
    });
    const readback = EditableSettingsWireSchema.parse(await json(await h.app.request("/api/v1/settings/editable")));
    assert.deepEqual(readback, before);
  } finally { writer.close(); }

  const applied = await save();
  assert.equal(applied.status, 200, JSON.stringify(await json(applied)));
  const readback = EditableSettingsWireSchema.parse(await json(await h.app.request("/api/v1/settings/editable")));
  assert.equal(readback.revision, before.revision + 1);
  assert.equal(readback.sections.flatMap(section => section.leaves).find(leaf => leaf.path === "display.screenWidth")?.settingsValue, 1980);
});
