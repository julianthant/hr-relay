import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { createNativeBrowserProbe } from "../../../src/backend/runtime/browser/native-browser.js";
import { createProfileBrowserClosure } from "../../../src/backend/storage/browser-root-closure.js";
import { BrowserRootsSchema } from "../../../src/backend/storage/browser-root-contract.js";
import { createBrowserRoots, type BrowserRootLaunchInput } from "../../../src/backend/storage/browser-roots.js";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure } from "../../../src/backend/storage/source-closure.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { testAdmittedWorker } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture, withOfflineMaintenance } from "../../support/helpers/admission-fixture.js";
import { createBrowserSessionFactoryFixtures } from "../../support/helpers/browser/session-factory-fixtures.js";

const clock = manualClock(new Date("2026-12-09T12:00:00.000Z"));
const scheduler = { schedule: () => ({ cancel() {} }) };
const browser = createBrowserSessionFactoryFixtures(clock, randomUUID(), scheduler);
const timing = { launchTimeoutMs: 100, closeProofMs: 100 };
type Launch = Parameters<ReturnType<typeof browser.fakeLauncher>["launcher"]["launch"]>[0];

async function closedRoots(count = 1) {
  const bound = await createBoundProfileFixture();
  const database = AuthorityDatabase.open(bound.admission, { path: bound.path, busyTimeoutMs: 250, migrationOwner: "browser-root-closure-tests" },
    clock, undefined, undefined, undefined, boundProfileCredentials(bound.admission));
  const profileRoot = join(bound.stateRoot, "browsers");
  const probeWith = (launcher = browser.fakeLauncher().launcher) => createNativeBrowserProbe({ clock, scheduler, ...timing, signal: new AbortController().signal, launcher });
  const directories: string[] = [];
  for (let poolIndex = 1; poolIndex <= count; poolIndex++) {
    const worker = testAdmittedWorker(database, clock, { path: bound.path, workflow: "person-lookup", poolIndex, browserSystems: ["crm"] });
    const profileDirectory = join(profileRoot, `w${String(poolIndex)}`, "crm");
    const input: BrowserRootLaunchInput = { profileId: bound.admission.profileBinding.profileId, profileRoot, profileDirectory,
      credentialFingerprint: "c".repeat(64), owner: { kind: "worker", database, workerId: worker.workerId } };
    await createBrowserRoots(bound.admission).probe(input, probeWith());
    directories.push(profileDirectory);
  }
  database.close();
  const native = browser.fakeLauncher();
  let onLaunch = async (_input: Launch): Promise<void> => undefined;
  const launcher = { launch: async (input: Launch) => { await onLaunch(input); return native.launcher.launch(input); } };
  const closure = createProfileBrowserClosure(({ signal }) => createNativeBrowserProbe({ clock, scheduler, ...timing, signal, launcher }));
  const probeClosed = () => closure.probeClosed({ profiles: directories.map(profileDirectory => ({ profileRoot, profileDirectory, cleanupCompleted: false })),
    timing, clock, signal: new AbortController().signal, owner: bound.machine });
  const registry = join(bound.machine.stateRoot, "machine", "browser-roots.json");
  return { bound, native, probeClosed, probeWith, directories, registry,
    rows: () => BrowserRootsSchema.parse(JSON.parse(readFileSync(registry, "utf8"))).roots,
    beforeLaunch: (hook: (input: Launch) => Promise<void>) => { onLaunch = hook; } };
}
type Roots = Awaited<ReturnType<typeof closedRoots>>;

function replaceWithLink(directory: string): () => void {
  const moved = `${directory}.moved`;
  renameSync(directory, moved); symlinkSync(moved, directory);
  return () => { rmSync(directory); renameSync(moved, directory); };
}

it("probes every root in one batch of three registry writes and reuses the proof later in the same lifetime", async () => {
  const roots = await closedRoots(2);
  try {
    await withOfflineMaintenance(roots.bound.machine, async () => {
      const revision = () => BrowserRootsSchema.parse(JSON.parse(readFileSync(roots.registry, "utf8"))).revision, start = revision();
      await roots.probeClosed();
      assert.equal(roots.native.launches().length, 2);
      assert.equal(revision(), start + 3);
      assert.ok(roots.rows().every(row => row.native === undefined && row.launch.state === "closed"));
      const before = readFileSync(roots.registry);
      await roots.probeClosed();
      assert.equal(roots.native.launches().length, 2);
      assert.deepEqual(readFileSync(roots.registry), before);
    });
  } finally { await roots.bound.close(); }
});

it.each([
  ["another registry writer moved the revision", async (roots: Roots) => {
    await createBrowserRoots(roots.bound.machine).withUnused(roots.directories[0] ?? "", roots.probeWith(), async () => undefined);
  }],
  ["the browser directory was replaced", async (roots: Roots) => {
    const directory = roots.directories[0] ?? "";
    renameSync(directory, `${directory}.prior`); mkdirSync(directory, { mode: 0o700 }); rmSync(`${directory}.prior`, { recursive: true });
  }],
])("probes the browser again when %s", async (_change, change) => {
  const roots = await closedRoots();
  try {
    await withOfflineMaintenance(roots.bound.machine, async () => {
      await roots.probeClosed();
      await change(roots);
      await roots.probeClosed();
      assert.equal(roots.native.launches().length, 2);
    });
  } finally { await roots.bound.close(); }
});

it("refuses a root replaced by a symbolic link after its closure was proved", async () => {
  const roots = await closedRoots();
  try {
    await withOfflineMaintenance(roots.bound.machine, async () => {
      await roots.probeClosed();
      const restore = replaceWithLink(roots.directories[0] ?? "");
      try { await assert.rejects(roots.probeClosed()); }
      finally { restore(); }
      assert.equal(roots.native.launches().length, 1);
    });
  } finally { await roots.bound.close(); }
});

it.each([
  ["a later root is replaced by a symbolic link", 1, "AuthoritySourceClosureUnprovedError", (roots: Roots) => replaceWithLink(roots.directories[1] ?? "")],
  ["another writer changes a later root's row", 1, "AuthoritySourceClosureUnprovedError", (roots: Roots) => {
    const document = BrowserRootsSchema.parse(JSON.parse(readFileSync(roots.registry, "utf8")));
    const changed = document.roots.map((row, index) => index === 1 && row.native !== undefined ? { ...row, native: { ...row.native, launchId: randomUUID() } } : row);
    assert.notDeepEqual(changed, document.roots);
    writeFileSync(`${roots.registry}.swap`, JSON.stringify({ ...document, roots: changed }), { mode: 0o600 });
    renameSync(`${roots.registry}.swap`, roots.registry);
    return () => {};
  }],
  ["the first root's browser probe fails", 0, "NativeBrowserClosureUnprovedError", (): () => void => { throw new Error("fixture browser launch failed"); }],
] as const)("refuses the whole batch, keeps native custody and holds maintenance and the fixture when %s", async (_change, launches, name, change) => {
  const roots = await closedRoots(2);
  let restore: () => void = () => {}, refusal: unknown;
  const heldByRefusal = (error: unknown) => refusal !== undefined
    && (error === refusal || error instanceof AuthoritySourceClosureUnprovedError && error.errors.length === 1 && error.errors[0] === refusal);
  try {
    await assert.rejects(withOfflineMaintenance(roots.bound.machine, async () => {
      roots.beforeLaunch(async () => { roots.beforeLaunch(async () => undefined); restore = change(roots); });
      const outcome: unknown = await roots.probeClosed().then(() => undefined, (error: unknown) => error);
      assert.ok(outcome instanceof Error && outcome.name === name && hasUnprovedSourceClosure(outcome));
      assert.equal(roots.native.launches().length, launches);
      assert.ok(roots.rows().every(row => row.native?.phase === "probing"));
      refusal = outcome;
    }), heldByRefusal);
  } finally {
    restore();
    await assert.rejects(roots.bound.close(), (error: unknown) => refusal !== undefined && error === refusal);
    rmSync(roots.bound.workspace, { recursive: true, force: true });
  }
});
