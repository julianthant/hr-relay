import { webcrypto } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function checkpointedStore() {
  const profile = await createBoundProfileFixture();
  cleanups.push(() => profile.close());
  const options = { path: profile.path, busyTimeoutMs: 250, migrationOwner: "observed-open" };
  const credentials = boundProfileCredentials(profile.admission);
  const openSync = () => AuthorityDatabase.open(profile.admission, options, undefined, undefined, undefined, undefined, credentials);
  const openObserved = () => AuthorityDatabase.openObserved(profile.admission, options, undefined, undefined, undefined, undefined, credentials);
  const seeded = openSync();
  try {
    seeded.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    seeded.authority.runs.enqueue(runRecordOf({ seed: 1, workflow: "person-lookup" }));
  } finally { seeded.close(); }
  openSync().close();
  const edit = (sql: string) => {
    const raw = new DatabaseSync(profile.path);
    try { raw.exec(sql); } finally { raw.close(); }
  };
  return { openObserved, edit };
}

async function observedOpenScans(open: () => Promise<AuthorityDatabase>): Promise<boolean> {
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    const database = await open();
    database.close();
    return prepare.mock.calls.some(([sql]) => sql === "SELECT * FROM runs ORDER BY id");
  } finally { prepare.mockRestore(); }
}

it("reuses the closing checkpoint through the observed open and turns the event loop while it proves the image", async () => {
  const store = await checkpointedStore();
  let timerFired = false;
  setTimeout(() => { timerFired = true; }, 0);
  const opening = store.openObserved();
  expect(timerFired).toBe(false);
  expect(await observedOpenScans(() => opening)).toBe(false);
  expect(timerFired).toBe(true);
});

it("reuses the inspection across an unchanged observed open, synchronous close and observed reopen", async () => {
  const store = await checkpointedStore();
  expect(await observedOpenScans(store.openObserved)).toBe(false);
  expect(await observedOpenScans(store.openObserved)).toBe(false);
});

it("fully inspects through the observed open when the startup file changed after the checkpoint", async () => {
  const store = await checkpointedStore();
  store.edit("UPDATE runs SET id=id");
  expect(await observedOpenScans(store.openObserved)).toBe(true);
});

it("fully inspects through the observed open when the image digest does not match the checkpoint", async () => {
  const store = await checkpointedStore();
  vi.spyOn(webcrypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
  expect(await observedOpenScans(store.openObserved)).toBe(true);
});

it("refuses a corrupt store through the observed open and closes its handle", async () => {
  const store = await checkpointedStore();
  store.edit("UPDATE runs SET envelope_json=json_set(envelope_json,'$.unrecognizedFixtureField',1)");
  const close = vi.spyOn(DatabaseSync.prototype, "close");
  await expect(store.openObserved()).rejects.toThrow(/failed to open authority database/u);
  expect(close).toHaveBeenCalled();
  close.mockRestore();
  await expect(store.openObserved()).rejects.toThrow(/failed to open authority database/u);
});
