import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach,describe,it } from "vitest";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { executeSettingsCommand } from "../../../../src/backend/runs/commands/settings-command.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { readSettings } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH,ProtectedSettingsNameSchema,ProtectedSettingsApplyInputSchema,type ProtectedSettingsPatch } from "../../../../src/models/config/protected-settings.js";
import { SETTINGS_SCHEMA_HASH,deriveSettingsPatchFingerprint } from "../../../../src/models/config/settings.js";
import { ProtectedSettingsCommandRequestSchema,deriveSettingsCommandFingerprint } from "../../../../src/rules/commands/commands.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { seedInitialSettingsRuntimeConfig } from "../../../support/fixtures/operator-command-fixtures.js";
import { settingsSetOperations } from "../../../support/fixtures/settings-operation-fixtures.js";
import { createSyntheticProfileSession,openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";
import { createCredentialStore } from "../../../support/helpers/synthetic-storage-admission.js";
import { createCredentialStore as createAdmittedCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
  const clock = manualClock(new Date("2026-08-30T12:00:00.000Z"));
  const opened = await openBoundDatabaseFixture("settings-domain-test", clock);
  cleanups.push(async () => await opened.close());
  const { database } = opened;
  seedInitialSettingsRuntimeConfig(database, clock);
  const store = createCredentialStore({ stateRoot: opened.stateRoot });
  const settings = createSettingsApplicationExecutor(value => resolveConfigWithProvenance(value, hostConfigFacts({}), clock), store);
  return { database, profile: opened.profile, store, read: () => readSettings(database.authority),
    execute: (request: unknown) => executeSettingsCommand({ authority: database, clock, ids: { uuid: randomUUID }, settings }, request) };
}
function apply(service: Awaited<ReturnType<typeof fixture>>, expectedRevision: number, value: unknown) {
  const patch = settingsSetOperations(value);
  return service.execute({ commandId: randomUUID(), requestedAt: "2026-08-30T12:00:00.000Z", requestedBy: "local-operator", source: "settings-surface", family: "settings", type: "apply-settings",
    target: { expectedRevision }, payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } });
}

function protectedCommand(expectedRevision: number, entries: ProtectedSettingsPatch) {
  return ProtectedSettingsCommandRequestSchema.parse({
    commandId: randomUUID(), requestedAt: "2026-10-01T12:01:00.000Z", requestedBy: "local-operator", source: "settings-surface", family: "settings", type: "apply-protected-settings",
    target: { expectedRevision }, payload: { protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH, writeId: randomUUID(), entries },
  });
}

describe("native settings domain invariants", () => {
  it("applies UCPath edits through protected Settings and journals each revision", async () => {
    const service = await fixture();
    const before = service.store.read();
    assert.ok(before.entries.ucpathUserId);
    assert.ok(before.entries.ucpathPassword);

    const loginEdits: ProtectedSettingsPatch[] = [
      { ucpathPassword: { set: "replacement-fixture-password" } },
      { ucpathUserId: { clear: true } },
      { ucpathUserId: { set: "replacement@ucsd.edu" }, ucpathPassword: { set: "replacement-fixture-password" } },
      { ucpathPassword: { clear: true }, sharepointOnboardingRosterUrl: { set: "https://roster.example.test/onboarding" } },
    ];
    for (const entries of loginEdits) {
      const revision = service.store.read().revision;
      const command = protectedCommand(revision, entries);
      const result = service.execute(command);
      assert.equal(result.state, "applied");
      const saved = service.store.read();
      assert.equal(saved.revision, revision + 1);
      for (const name of ProtectedSettingsNameSchema.options) {
        const edit = entries[name];
        if (edit !== undefined) assert.equal(saved.entries[name]?.value, "set" in edit ? edit.set : undefined);
      }
      assert.ok(service.database.authority.commands.get(command.commandId));
      assert.ok(service.database.authority.commandAudits.findByCommand(command.commandId));
    }
  });

  it("opens the same workspace without changing university credentials", async () => {
    const { profile, store } = await fixture();
    const { machine } = profile;
    const openSession = () => {
      const session = createSyntheticProfileSession({ admission: machine, machineRoot: machine.stateRoot,
        activity: { hasUnquiescedWork: () => false } });
      cleanups.push(() => session.close());
      return session;
    };
    const session = openSession();
    const before = store.read();
    const active = session.openInstallationPerson({ at: "2026-10-01T12:02:00.000Z" });
    assert.equal(active.state, "active");
    const reopened = openSession().openInstallationPerson({ at: "2026-10-01T12:05:00.000Z" });
    assert.equal(reopened.state, "active");
    assert.equal(reopened.profileId, active.profileId);
    assert.throws(() => store.read(), { code: "CREDENTIAL_UNAVAILABLE" });
    const owner = machine.profiles.admitProfile(reopened.profileId);
    try {
      assert.deepEqual(createAdmittedCredentialStore({ admission: owner, stateRoot: owner.stateRoot }).read(), before);
    } finally { owner.release(); }
  });

  it("still applies protected Settings writes for the SharePoint roster URL", async () => {
    const { store, execute } = await fixture();
    const before = store.read();
    const url = "https://roster.example.test/onboarding";
    const result = execute(protectedCommand(before.revision, { sharepointOnboardingRosterUrl: { set: url } }));
    assert.equal(result.state, "applied");
    const after = store.read();
    assert.equal(after.revision, before.revision + 1);
    assert.equal(after.entries.sharepointOnboardingRosterUrl?.value, url);
    assert.deepEqual(after.entries.ucpathUserId, before.entries.ucpathUserId);
    assert.deepEqual(after.entries.ucpathPassword, before.entries.ucpathPassword);
  });

  it("settles the exact retry of a login write already committed by an older build", async () => {
    const { store, execute } = await fixture();
    const { revision, entries: saved } = store.read();
    assert.ok(saved.ucpathPassword);
    const command = protectedCommand(revision, { ucpathPassword: { set: saved.ucpathPassword.value } });
    const committed = store.apply(ProtectedSettingsApplyInputSchema.parse({ ...command.payload, commandId: command.commandId,
      commandFingerprint: deriveSettingsCommandFingerprint(command), expectedRevision: revision, updatedAt: command.requestedAt }));
    assert.equal(committed.state, "applied");

    const result = execute(command);
    assert.equal(result.state, "applied");
    assert.deepEqual(execute(command), { ...result, state: "already-applied" });
    assert.deepEqual(store.read(), committed.record);
  });

  it("accepts a job-end-date-only annual entry over the baseline", async () => {
    const service = await fixture();

    assert.equal(apply(service, 1, { annualDates: { FY2027: { jobEndDate: "06/30/2027" } } }).state, "applied");
    assert.deepEqual(service.read().settings, { annualDates: { FY2027: { jobEndDate: "06/30/2027" } } });
    assert.equal(service.read().revision, 2);
  });

  it("preserves untouched catalog leaves while replacing one catalog leaf", async () => {
    const service = await fixture();
    const crmDefaults = resolveConfigWithProvenance(
      {}, hostConfigFacts({}), manualClock(new Date("2026-08-30T12:00:00.000Z")),
    ).config.urls.crm.prod;
    const firstRoutes = { ...crmDefaults, ucPathEntrySheet: "https://crm.example.test" };
    assert.equal(apply(service, 1, {
      browser: { headless: false },
      urls: { crm: { prod: firstRoutes } },
    }).state, "applied");

    const second = apply(service, 2, {
      browser: { closeProofMs: 25_000 },
      urls: { crm: { prod: { ...firstRoutes, onboardingSearch: "https://crm-search.example.test" } } },
    });

    assert.equal(second.state, "applied");
    assert.deepEqual(service.read().settings, {
      browser: { headless: false, closeProofMs: 25_000 },
      urls: { crm: { prod: { ...firstRoutes, onboardingSearch: "https://crm-search.example.test" } } },
    });
    assert.equal(service.read().revision, 3);
  });

  it("sets one annual-date leaf after the fiscal year is complete", async () => {
    const service = await fixture();
    assert.equal(apply(service, 1, { annualDates: { FY2027: {
      jobEndDate: "06/30/2027",
      kronosDefaultEndDate: "06/29/2027",
      kronosDefaultStartDate: "07/01/2026",
    } } }).state, "applied");

    const changed = apply(service, 2, {
      "annualDates.FY2027.jobEndDate": { set: "06/28/2027" },
    });

    assert.equal(changed.state, "applied");
    assert.deepEqual(service.read().settings.annualDates?.FY2027, {
      jobEndDate: "06/28/2027",
      kronosDefaultEndDate: "06/29/2027",
      kronosDefaultStartDate: "07/01/2026",
    });
  });

  it("preserves historical fiscal-year entries when setting the current job-end date alone", async () => {
    const service = await fixture();
    const historical = {
      jobEndDate: "06/30/2024",
      kronosDefaultEndDate: "06/29/2024",
      kronosDefaultStartDate: "07/01/2023",
    };
    assert.equal(apply(service, 1, { annualDates: { FY2024: historical } }).state, "applied");
    assert.equal(apply(service, 2, { annualDates: { FY2027: { jobEndDate: "06/30/2027" } } }).state, "applied");
    assert.deepEqual(service.read().settings.annualDates, {
      FY2024: historical,
      FY2027: { jobEndDate: "06/30/2027" },
    });
  });

  it("refuses invalid and incomplete annual dates without changing native authority", async () => {
    const service = await fixture();
    assert.equal(apply(service, 1, { annualDates: { FY2027: { jobEndDate: "06/30/2027", kronosDefaultEndDate: "06/29/2027", kronosDefaultStartDate: "07/01/2026" } } }).state, "applied");
    const before = service.read(); const generation = service.database.getMeta().authorityGeneration;
    assert.throws(() => apply(service, 2, { "annualDates.FY2027.jobEndDate": { set: "not-a-date" } }), /invalid value/u);
    assert.equal(apply(service, 2, { "annualDates.FY2027.jobEndDate": { clear: true } }).state, "rejected");
    assert.deepEqual(service.read(), before); assert.equal(service.database.getMeta().authorityGeneration, generation);
  });
  it("refuses a stale revision without changing native authority", async () => {
    const service = await fixture(); assert.equal(apply(service, 1, { browser: { headless: false } }).state, "applied");
    const before = service.read(); const generation = service.database.getMeta().authorityGeneration;
    const stale = apply(service, 1, { concurrency: { defaultWorkers: 3 } });
    assert.equal(stale.state, "conflict"); if (stale.state === "conflict") assert.equal(stale.currentVersion, 2);
    assert.deepEqual(service.read(), before); assert.equal(service.database.getMeta().authorityGeneration, generation);
  });
});

it("withdraws Full access from a waiting message for good, also when it is edited in another window before Full access is back", async () => {
  const service = await fixture(), now = "2026-08-30T12:00:00.000Z", conversationId = randomUUID(), messageId = randomUUID();
  const save = (enabled: boolean) => assert.equal(apply(service, service.read().revision, { preferences: { assistantFullAccess: enabled } }).state, "applied");
  save(true);
  service.database.withAuthorityTransaction(({ assistantHistory }) => {
    assert.equal(assistantHistory.apply({ operation: "create", conversationId, title: "Chat" }, now).state, "saved");
    assistantHistory.changeQueue({ operation: "enqueue", expectedQueueRevision: 0, request: { conversationId, messageId, expectedRevision: 1,
      message: "Preview the separation", approvalMode: "full-access" } }, now, { slug: "gpt-6.1-sol", effort: "medium" });
  });
  save(false);
  service.database.withAuthorityTransaction(({ assistantHistory }) => {
    assistantHistory.changeQueue({ operation: "edit", conversationId, messageId, expectedQueueRevision: 1, message: "Preview both separations" }, now);
  });
  save(true);
  const head = service.database.withAuthorityTransaction(({ assistantHistory }) => assistantHistory.queueHead(conversationId, now));
  assert.deepEqual([head?.request.message, head?.request.approvalMode], ["Preview both separations", "ask"]);
});
