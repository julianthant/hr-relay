import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { createNativeBrowserProbe } from "../../../src/backend/runtime/browser/native-browser.js";
import { createProfileBrowserClosure } from "../../../src/backend/storage/browser-root-closure.js";
import { BrowserRootUnavailableError, createBrowserRoots, type BrowserRootLaunchInput } from "../../../src/backend/storage/browser-roots.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { testAdmittedWorker } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture, withOfflineMaintenance } from "../../support/helpers/admission-fixture.js";
import { createBrowserSessionFactoryFixtures } from "../../support/helpers/browser/session-factory-fixtures.js";

const clock = manualClock(new Date("2026-12-09T12:00:00.000Z"));
const scheduler = { schedule: () => ({ cancel() {} }) };
const browser = createBrowserSessionFactoryFixtures(clock, randomUUID(), scheduler);
const timing = { launchTimeoutMs: 100, closeProofMs: 100 };

async function closedRoot() {
  const bound = await createBoundProfileFixture();
  const database = AuthorityDatabase.open(bound.admission, { path: bound.path, busyTimeoutMs: 250, migrationOwner: "browser-root-closure-tests" },
    clock, undefined, undefined, undefined, boundProfileCredentials(bound.admission));
  const worker = testAdmittedWorker(database, clock, { path: bound.path, workflow: "person-lookup", poolIndex: 1, browserSystems: ["crm"] });
  const profileRoot = join(bound.stateRoot, "browsers"), profileDirectory = join(profileRoot, "w1", "crm");
  const input: BrowserRootLaunchInput = { profileId: bound.admission.profileBinding.profileId, profileRoot, profileDirectory,
    credentialFingerprint: "c".repeat(64), owner: { kind: "worker", database, workerId: worker.workerId } };
  const probeWith = (launcher = browser.fakeLauncher().launcher) => createNativeBrowserProbe({ clock, scheduler, ...timing, signal: new AbortController().signal, launcher });
  await createBrowserRoots(bound.admission).probe(input, probeWith());
  database.close();
  const native = browser.fakeLauncher();
  const closure = createProfileBrowserClosure(({ signal }) => createNativeBrowserProbe({ clock, scheduler, ...timing, signal, launcher: native.launcher }));
  const probeClosed = () => closure.probeClosed([{ profileRoot, profileDirectory, cleanupCompleted: false }], timing, clock, new AbortController().signal, bound.machine);
  return { bound, native, probeClosed, probeWith, profileDirectory, registry: join(bound.machine.stateRoot, "machine", "browser-roots.json") };
}

it("reuses a closure proved earlier in the same lifetime and leaves the registry bytes unchanged", async () => {
  const root = await closedRoot();
  try {
    await withOfflineMaintenance(root.bound.machine, async () => {
      await root.probeClosed();
      assert.equal(root.native.launches().length, 1);
      const before = readFileSync(root.registry);
      await root.probeClosed();
      assert.equal(root.native.launches().length, 1);
      assert.deepEqual(readFileSync(root.registry), before);
    });
  } finally { await root.bound.close(); }
});

it.each([
  ["another registry writer moved the revision", async (root: Awaited<ReturnType<typeof closedRoot>>) => {
    await createBrowserRoots(root.bound.machine).withUnused(root.profileDirectory, root.probeWith(), async () => undefined);
  }],
  ["the browser directory was replaced", async (root: Awaited<ReturnType<typeof closedRoot>>) => {
    renameSync(root.profileDirectory, `${root.profileDirectory}.prior`);
    mkdirSync(root.profileDirectory, { mode: 0o700 });
    rmSync(`${root.profileDirectory}.prior`, { recursive: true });
  }],
])("probes the browser again when %s", async (_change, change) => {
  const root = await closedRoot();
  try {
    await withOfflineMaintenance(root.bound.machine, async () => {
      await root.probeClosed();
      await change(root);
      await root.probeClosed();
      assert.equal(root.native.launches().length, 2);
    });
  } finally { await root.bound.close(); }
});

it("refuses a root replaced by a symbolic link after its closure was proved", async () => {
  const root = await closedRoot();
  try {
    await withOfflineMaintenance(root.bound.machine, async () => {
      await root.probeClosed();
      const moved = `${root.profileDirectory}.moved`;
      renameSync(root.profileDirectory, moved);
      symlinkSync(moved, root.profileDirectory);
      try { await assert.rejects(root.probeClosed(), BrowserRootUnavailableError); }
      finally { rmSync(root.profileDirectory); renameSync(moved, root.profileDirectory); }
      assert.equal(root.native.launches().length, 1);
    });
  } finally { await root.bound.close(); }
});
