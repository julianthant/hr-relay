import { default as assert } from "node:assert/strict";
import { appendFileSync, linkSync, lstatSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as identity from "../../../../src/backend/storage/file-identity.js";
import { afterEach, it, vi } from "vitest";
import { createContentAddressedArtifactWriter, pendingDiagnosticArtifacts, reclaimDiagnosticStages } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { upgradeStorage } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { OcrPageInputSchema } from "../../../../src/models/workflows/ocr/source-manifest.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import type { JsonValue } from "../../../../src/rules/validation/canonical-json.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-run-seeds.js";
import { donePage, sourceFixture } from "../../../support/fixtures/ocr/source-pages.js";
import { boundProfileCredentials, withOfflineMaintenance, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
const interleave = vi.hoisted(() => ({
  root: "",
  sync: undefined as ((fd: number) => void) | undefined,
  first: "",
  afterList: undefined as (() => void) | undefined,
  beforePathStatus: undefined as ((path: string) => void) | undefined,
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...actual,
    fsyncSync: (fd: number) => {
      interleave.sync?.(fd);
      actual.fsyncSync(fd);
    },
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      const names: unknown = Reflect.apply(actual.readdirSync, actual, args);
      if (String(args[0]) === interleave.root) { const hook = interleave.afterList; interleave.afterList = undefined; hook?.(); }
      if (String(args[0]) === interleave.root && interleave.first && Array.isArray(names)) {
        names.sort((a, b) => Number(b === interleave.first) - Number(a === interleave.first));
      }
      return names;
    },
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      interleave.beforePathStatus?.(String(args[0]));
      return Reflect.apply(actual.lstatSync, actual, args);
    } };
});

afterEach(() => {
  interleave.root = "";
  interleave.first = "";
  interleave.sync = undefined;
  interleave.afterList = undefined;
  interleave.beforePathStatus = undefined;
});

it("preserves the last referenced screenshot until its publication is restored and then reclaims eligible stages", async () => {
  const profile = await createBoundProfileFixture();
  const { admission } = profile;
  try {
    const writer = createContentAddressedArtifactWriter({ admission });
    const metadata = { mediaType: "image/png" };
    const stage = await writer.stageDiagnostic(Buffer.from("retained screenshot"), metadata, "ordinary");
    const ref = stage.publish();
    stage.release();
    const published = join(admission.artifactRoot, `${ref.sha256}.artifact`);
    const stored = readFileSync(published);
    unlinkSync(published);
    const name = readdirSync(admission.artifactRoot).find(entry => entry.endsWith(".diagnostic.tmp"));
    assert.ok(name);
    const remaining = join(admission.artifactRoot, name);
    const reclaim = () => reclaimDiagnosticStages(admission, candidate => candidate.sha256 === ref.sha256);
    const orphan = await writer.stageDiagnostic(Buffer.from("unused screenshot"), metadata, "ordinary");
    orphan.release();
    assert.equal(reclaim(), 1);
    assert.deepEqual(pendingDiagnosticArtifacts(admission), [ref]);
    assert.deepEqual(readFileSync(remaining), stored);
    linkSync(remaining, published);
    const directory = identity.fileStatus(admission.artifactRoot);
    const file = identity.fileStatus(published);
    let synced = false;
    interleave.sync = fd => {
      const status = identity.descriptorStatus(fd);
      if (status.dev === file.dev && status.ino === file.ino) synced = true;
      if (status.dev === directory.dev && status.ino === directory.ino) {
        assert.equal(synced, true);
        throw new Error("directory sync failed");
      }
    };
    try {
      assert.throws(reclaim, /directory sync failed/u);
      assert.deepEqual(readFileSync(remaining), stored);
    } finally {
      interleave.sync = undefined;
    }
    assert.equal(reclaim(), 1);
    assert.deepEqual(pendingDiagnosticArtifacts(admission), []);
    assert.deepEqual(readFileSync(published), stored);
  } finally {
    await profile.close();
  }
});
it.each([
  ["ID only", "first"], ["ID only", "last"], ["nested", "first"], ["nested", "last"],
  ["ID and sha256", "first"], ["ID and sha256", "last"],
] as const)("checks a pinned sibling (%s) with the shared winner stored %s", checkPinnedSibling);
it("removes both leftover stages when only the shared winner is named", () => checkPinnedSibling("unnamed", "first"));

async function checkPinnedSibling(kind: string, order: string) {
  const profile = await createBoundProfileFixture();
  const { admission, path } = profile;
  const clock = manualClock(new Date("2026-11-01T12:00:00.000Z"));
  try {
    const writer = createContentAddressedArtifactWriter({ admission });
    const bytes = Buffer.from("identical screenshots");
    const original = await writer.stageDiagnostic(bytes, { mediaType: "image/png" }, "pinned");
    const ref = original.publish();
    original.release();
    const final = join(admission.artifactRoot, `${ref.sha256}.artifact`);
    const stored = readFileSync(final);
    const stage = readdirSync(admission.artifactRoot).find(entry => entry.endsWith(".diagnostic.tmp"));
    assert.ok(stage);
    unlinkSync(final);
    const replacement = await writer.stageDiagnostic(bytes, { mediaType: "image/png" }, "ordinary");
    const winner = replacement.publish();
    replacement.release();
    assert.notEqual(winner.id, ref.id);
    const action = { artifactId: ref.id };
    const rows: JsonValue[] = [winner];
    if (kind === "ID only") rows.push(action);
    if (kind === "nested") rows.push({ preparationJson: JSON.stringify({ actions: [action] }) });
    if (kind === "ID and sha256") rows.push({ ...action, sha256: ref.sha256 });
    if (order === "last") rows.reverse();
    const database = AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "stage-reclaim" }, { clock, credentials: boundProfileCredentials(admission) });
    try {
      database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
      for (const [index, raw] of rows.entries()) {
        const run = runRecordOf({ seed: index + 1 });
        assert.equal(database.authority.runs.enqueue({ ...run, input: { ...run.input, raw } }).state, "inserted");
      }
    } finally { database.close(); }
    const result = await withOfflineMaintenance(admission, operation => upgradeStorage(profileBrowserClosure, admission,
      { stateRoot: admission.stateRoot, processLockRoot: join(profile.workspace, rebuildRuntimeIsolation.processLockRoot), plan: false }, { clock, restore: operation }));
    assert.deepEqual(new Set(pendingDiagnosticArtifacts(admission)), new Set(kind === "unnamed" ? [] : [ref, winner]));
    if (kind === "unnamed") assert.deepEqual(result.diagnostics, { reclaimedStages: 2, retainedStages: 0, capacityWarning: false });
    else {
      assert.deepEqual(result.diagnostics, { reclaimedStages: 0, retainedStages: 2, capacityWarning: true });
      assert.deepEqual(readFileSync(join(admission.artifactRoot, stage)), stored);
    }
  } finally { await profile.close(); }
}
it.each([
  ["ordinary", "original"], ["ordinary", "replacement"], ["pinned", "original"], ["pinned", "replacement"],
] as const)("protects the %s authority stage with the %s listed first until its exact publication returns", async (retention, first) => {
  const profile = await createBoundProfileFixture();
  const { admission } = profile;
  const clock = manualClock(new Date("2026-01-01T12:00:00.000Z"));
  try {
    const writer = createContentAddressedArtifactWriter({ admission });
    const bytes = Buffer.from("synthetic contact page 1");
    const original = await writer.stageDiagnostic(bytes, { mediaType: "image/png" }, retention);
    const ref = original.publish();
    original.release();
    const database = AuthorityDatabase.open(admission, { path: profile.path, busyTimeoutMs: 250, migrationOwner: "stage-reclaim" }, { clock, credentials: boundProfileCredentials(admission) });
    try {
      database.authority.ocrExtractions.insert(donePage(OcrPageInputSchema.parse({ ...sourceFixture(1).inputs[0], image: ref })).output);
    } finally { database.close(); }
    const root = admission.artifactRoot;
    const path = join(root, `${ref.sha256}.artifact`);
    const stored = readFileSync(path);
    const name = readdirSync(root).find(entry => entry.endsWith(".diagnostic.tmp"));
    assert.ok(name);
    unlinkSync(path);
    const replacement = await writer.stageDiagnostic(bytes, { mediaType: "image/png" }, "ordinary");
    assert.notEqual(replacement.publish().id, ref.id);
    replacement.release();
    const other = readdirSync(root).find(entry => entry !== name && entry.endsWith(".diagnostic.tmp"));
    assert.ok(other);
    interleave.root = root;
    interleave.first = first === "original" ? name : other;
    const orphan = await writer.stageDiagnostic(Buffer.from("abandoned"), { mediaType: "image/png" }, "ordinary");
    orphan.release();
    const reclaim = () => withOfflineMaintenance(admission, operation => upgradeStorage(profileBrowserClosure, admission,
      { stateRoot: admission.stateRoot, processLockRoot: join(profile.workspace, rebuildRuntimeIsolation.processLockRoot), plan: false }, { clock, restore: operation }));
    assert.deepEqual((await reclaim()).diagnostics, { reclaimedStages: 1, retainedStages: 2, capacityWarning: true });
    assert.deepEqual(readFileSync(join(root, name)), stored);
    assert.deepEqual(new Set(pendingDiagnosticArtifacts(admission)), new Set([ref, replacement.ref]));
    unlinkSync(path);
    writeFileSync(path, stored);
    assert.deepEqual((await reclaim()).diagnostics, { reclaimedStages: 2, retainedStages: 0, capacityWarning: false });
    assert.deepEqual(readFileSync(path), stored);
  } finally { await profile.close(); }
});

it.each(["inventory", "directory sync"])("rechecks a referenced publication that disappears during %s", async step => {
  const profile = await createBoundProfileFixture();
  const { admission } = profile;
  try {
    const writer = createContentAddressedArtifactWriter({ admission });
    const stage = await writer.stageDiagnostic(Buffer.from("lost during inventory"), { mediaType: "image/png" }, "ordinary");
    const ref = stage.publish();
    stage.release();
    const path = join(admission.artifactRoot, `${ref.sha256}.artifact`);
    const directory = identity.fileStatus(admission.artifactRoot);
    interleave.sync = fd => {
      const status = identity.descriptorStatus(fd);
      if (step === "directory sync" && status.dev === directory.dev && status.ino === directory.ino) unlinkSync(path);
    };
    assert.throws(() => reclaimDiagnosticStages(admission, () => {
      if (step === "inventory") unlinkSync(path);
      return true;
    }), { code: "ENOENT" });
    assert.deepEqual(pendingDiagnosticArtifacts(admission), [ref]);
  } finally {
    interleave.sync = undefined;
    await profile.close();
  }
});

it("omits a stage another capture disposes between listing and opening it", async () => {
  const profile = await createBoundProfileFixture();
  try {
    const writer = createContentAddressedArtifactWriter({ admission: profile.admission });
    const settled = await writer.stageDiagnostic(Buffer.from("settled elsewhere"), { mediaType: "application/json" }, "ordinary");
    const pending = await writer.stageDiagnostic(Buffer.from("still pending"), { mediaType: "application/json" }, "ordinary");
    settled.publish();
    interleave.root = profile.admission.artifactRoot;
    interleave.afterList = () => settled.dispose();
    assert.deepEqual(pendingDiagnosticArtifacts(profile.admission), [pending.ref]);
    assert.equal(interleave.afterList, undefined);
  } finally { await profile.close(); }
});

it("omits a stage another capture disposes after its bytes are read", async () => {
  const profile = await createBoundProfileFixture();
  try {
    const writer = createContentAddressedArtifactWriter({ admission: profile.admission });
    const settled = await writer.stageDiagnostic(Buffer.from("settled after read"), { mediaType: "application/json" }, "ordinary");
    const pending = await writer.stageDiagnostic(Buffer.from("pending after read"), { mediaType: "application/json" }, "ordinary");
    settled.publish();
    interleave.beforePathStatus = path => {
      if (!path.endsWith(".diagnostic.tmp") || !path.includes(settled.ref.sha256)) return;
      interleave.beforePathStatus = undefined;
      settled.dispose();
    };
    assert.deepEqual(pendingDiagnosticArtifacts(profile.admission), [pending.ref]);
    assert.equal(interleave.beforePathStatus, undefined);
  } finally { await profile.close(); }
});

async function checkPublication(change: "stage disposal" | "changed bytes" | "symlink" | "new inode") {
  const profile = await createBoundProfileFixture();
  const { admission } = profile;
  const descriptorStatus = identity.descriptorStatus;
  try {
    const writer = createContentAddressedArtifactWriter({ admission });
    const stage = () => writer.stageDiagnostic(Buffer.from("shared capture"), { mediaType: "application/json" }, "ordinary");
    const winner = await stage(), contender = await stage();
    const ref = winner.publish();
    const name = `${ref.sha256}.artifact`, path = join(admission.artifactRoot, name);
    const initial = lstatSync(path, { bigint: true });
    assert.equal(initial.nlink, 2n);
    let observations = 0;
    vi.spyOn(identity, "descriptorStatus").mockImplementation(fd => {
      const status = descriptorStatus(fd);
      if (BigInt(status.ino) !== initial.ino || BigInt(status.dev) !== initial.dev) return status;
      observations++;
      if (observations === 1) {
        if ("ctimeNs" in status) status.ctimeNs = -1n;
        else status.ctimeMs = -1;
      }
      if (observations !== 2) return status;
      winner.dispose();
      assert.equal(lstatSync(path, { bigint: true }).nlink, 1n);
      if (change === "changed bytes") writeFileSync(path, Buffer.alloc(Number(initial.size)));
      if (change === "symlink" || change === "new inode") {
        renameSync(path, `${path}.original`);
        if (change === "symlink") symlinkSync(`${path}.original`, path);
        else writeFileSync(path, readFileSync(`${path}.original`));
      }
      return descriptorStatus(fd);
    });
    if (change === "stage disposal") {
      assert.deepEqual(contender.publish(), ref);
      contender.dispose();
      assert.deepEqual(readdirSync(admission.artifactRoot), [name]);
    } else {
      assert.throws(() => contender.publish(), /diagnostic-stage-custody-changed/u);
      assert.equal(contender.published, false);
    }
    assert.ok(observations >= 2);
  } finally {
    vi.restoreAllMocks();
    await profile.close();
  }
}

it("shares the diagnostic winner when its stage is disposed during publication", async () => {
  await checkPublication("stage disposal");
});

it.each(["changed bytes", "symlink", "new inode"] as const)(
  "refuses a shared diagnostic winner with %s during publication", async change => {
    await checkPublication(change);
  },
);

type PendingChange = "none" | "replacement" | "growth" | "owner" | "mode" | "content" | "strict" | "one link" | "two links" | "recreated";

function releaseTemp(path: string, temp: string, change: PendingChange, readStatus: () => ReturnType<typeof identity.descriptorStatus>) {
  if (change !== "one link") unlinkSync(temp);
  if (change === "one link" || change === "two links" || change === "recreated") {
    const bytes = readFileSync(path);
    unlinkSync(path);
    if (change === "recreated") writeFileSync(path, bytes);
    const gone = readStatus();
    assert.equal(Number(gone.nlink), 0);
    return gone;
  }
  if (change === "replacement") {
    renameSync(path, temp);
    writeFileSync(path, readFileSync(temp));
  }
  if (change === "growth") appendFileSync(path, "x");
  const after = readStatus();
  assert.equal(Number(after.nlink), 1);
  if (change === "owner") after.uid = Number(after.uid) + 1;
  if (change === "mode") after.mode = Number(after.mode) ^ 0o020;
  if (change === "content") writeFileSync(path, Buffer.alloc(Number(after.size)));
  return after;
}

async function checkPendingRelease(change: PendingChange) {
  const profile = await createBoundProfileFixture();
  const { admission } = profile;
  const descriptorStatus = identity.descriptorStatus;
  try {
    const writer = createContentAddressedArtifactWriter({ admission });
    const stage = (text: string) => writer.stageDiagnostic(Buffer.from(text), { mediaType: "application/json" }, "ordinary");
    const first = await stage("first capture");
    const second = await stage("second capture");
    const name = readdirSync(admission.artifactRoot).find(entry => entry.startsWith(first.ref.sha256));
    assert.ok(name);
    const path = join(admission.artifactRoot, name);
    const temp = join(admission.artifactRoot, "preparing.tmp");
    if (change !== "one link") linkSync(path, temp);
    const initial = identity.fileStatus(path);
    let observations = 0;
    vi.spyOn(identity, "descriptorStatus").mockImplementation(fd => {
      const status = descriptorStatus(fd);
      if (status.dev !== initial.dev || status.ino !== initial.ino) return status;
      observations++;
      if (observations === 1) {
        assert.equal(Number(status.nlink), change === "one link" ? 1 : 2);
        if ("ctimeNs" in status) status.ctimeNs = -1n;
        else status.ctimeMs = -1;
      }
      if (observations !== 2) return status;
      return releaseTemp(path, temp, change, () => descriptorStatus(fd));
    });
    if (change === "none") {
      assert.deepEqual(new Set(pendingDiagnosticArtifacts(admission)), new Set([first.ref, second.ref]));
      assert.deepEqual(first.publish(), first.ref);
      assert.deepEqual(second.publish(), second.ref);
      first.dispose();
      second.dispose();
    } else if (change === "strict") {
      assert.throws(() => first.publish(), /diagnostic-stage-custody-changed/u);
      assert.equal(first.published, false);
    } else if (change === "one link" || change === "two links") {
      assert.deepEqual(pendingDiagnosticArtifacts(admission), [second.ref]);
    } else {
      assert.throws(() => pendingDiagnosticArtifacts(admission), /diagnostic-stage-custody-changed/u);
    }
    assert.ok(observations >= 2);
  } finally {
    vi.restoreAllMocks();
    await profile.close();
  }
}

it("keeps both captures when a temporary link disappears during the pending read", async () => {
  await checkPendingRelease("none");
});

it("refuses temporary link removal while publishing its own stage", async () => {
  await checkPendingRelease("strict");
});

it.each(["one link", "two links"] as const)("omits a pending stage that goes from %s to zero during the read", async change => {
  await checkPendingRelease(change);
});

it("refuses a replacement after the pending stage loses its last link", async () => {
  await checkPendingRelease("recreated");
});

it.each(["replacement", "growth", "owner", "mode", "content"] as const)(
  "refuses a pending stage with a concurrent %s change", async change => {
    await checkPendingRelease(change);
  },
);
