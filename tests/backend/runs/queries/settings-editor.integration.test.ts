import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { buildLaunchSettings } from "../../../../src/backend/runs/queries/settings-editor.js";
import { createCanonicalCredentials } from "../../../../src/backend/storage/configuration/canonical-credential-store.js";
import { createCredentialStore, observeCredentialPresence } from "../../../../src/backend/storage/configuration/credential-store.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsApplyInputSchema } from "../../../../src/models/config/protected-settings.js";
import { initialSettingsFileRecord, settingsRuntimeIdentity } from "../../../../src/models/config/settings.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

it.each([
  { damage: "missing", code: "CREDENTIAL_UNAVAILABLE" },
  { damage: "damaged", code: "CREDENTIAL_UNAVAILABLE" },
  { damage: "conversion-held", code: "CREDENTIAL_CONVERSION_REQUIRED" },
] as const)("serves unknown presence to the launcher for a $damage protected record", async ({ damage, code }) => {
  const f = await createBoundProfileFixture();
  try {
    const store = createCredentialStore({ admission: f.admission, stateRoot: f.stateRoot });
    const saved = store.apply(ProtectedSettingsApplyInputSchema.parse({ commandId: randomUUID(), commandFingerprint: "d".repeat(64),
      expectedRevision: store.read().revision, protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, writeId: randomUUID(),
      updatedAt: "2026-10-21T12:00:00.000Z", entries: { ucpathUserId: { set: "synthetic-launch-user" } } }));
    assert.equal(saved.state, "applied");
    const clock = manualClock(new Date("2026-10-21T12:00:00.000Z")), environment = { HRAUTO_HOST_PRIMARY_DISPLAY: "1920x1080" };
    const record = initialSettingsFileRecord(), config = resolveConfigWithProvenance({}, hostConfigFacts(environment), clock);
    const launch = () => buildLaunchSettings({
      settings: { read: () => ({ record, activePreferences: config.preferences,
        runtimeStatus: { state: "current", identity: settingsRuntimeIdentity(record, config.fingerprint) } }) },
      protectedSettings: { read: () => { throw new Error("unexpected protected settings read"); } },
      readProtectedPresence: () => observeCredentialPresence(store, f.admission), environment, clock,
    });
    const before = launch();
    assert.equal(before.protectedSettings.state, "available");
    assert.equal(before.protectedSettings.entries.find(entry => entry.name === "ucpathUserId")?.present, true);
    assert.equal(JSON.stringify(before).includes("synthetic-launch-user"), false);

    const path = join(f.stateRoot, "credentials", "protected.json"), current = readFileSync(path);
    if (damage === "missing") unlinkSync(path);
    else if (damage === "damaged") writeFileSync(path, current.subarray(1), { mode: 0o600 });
    else createCanonicalCredentials(f.admission).replaceRecord("protected", store.read().revision, { schemaVersion: 4 });
    assert.throws(() => store.read(), { code });
    const after = launch();
    assert.equal(after.runtimeStatus.state, "current");
    assert.deepEqual(after.protectedSettings, { state: "unknown" });
    writeFileSync(path, current, { mode: 0o600 });
    assert.deepEqual(launch(), before);
  } finally { await f.close(); }
});
