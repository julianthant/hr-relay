import { default as assert } from "node:assert/strict";
import { appendFileSync, linkSync, lstatSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as identity from "../../../../src/backend/storage/file-identity.js";
import { afterEach, it, vi } from "vitest";
import { createContentAddressedArtifactWriter, pendingDiagnosticArtifacts, reclaimDiagnosticStages } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

const interleave = vi.hoisted(() => ({
  root: "",
  failSync: false,
  afterList: undefined as (() => void) | undefined,
  beforePathStatus: undefined as ((path: string) => void) | undefined,
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...actual,
    fsyncSync: (fd: number) => {
      if (interleave.failSync) throw new Error("directory sync failed");
      actual.fsyncSync(fd);
    },
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      const names: unknown = Reflect.apply(actual.readdirSync, actual, args);
      if (String(args[0]) === interleave.root) { const hook = interleave.afterList; interleave.afterList = undefined; hook?.(); }
      return names;
    },
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      interleave.beforePathStatus?.(String(args[0]));
      return Reflect.apply(actual.lstatSync, actual, args);
    } };
});

afterEach(() => { interleave.root = ""; interleave.afterList = undefined; interleave.beforePathStatus = undefined; });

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
    assert.throws(reclaim, /diagnostic-stage-referenced-publication-missing/u);
    assert.deepEqual(readFileSync(remaining), stored);
    linkSync(remaining, published);
    interleave.failSync = true;
    try {
      assert.throws(reclaim, /directory sync failed/u);
      assert.deepEqual(readFileSync(remaining), stored);
    } finally {
      interleave.failSync = false;
    }
    const orphan = await writer.stageDiagnostic(Buffer.from("unused screenshot"), metadata, "ordinary");
    orphan.release();
    assert.equal(reclaim(), 2);
    assert.deepEqual(pendingDiagnosticArtifacts(admission), []);
    assert.deepEqual(readFileSync(published), stored);
  } finally {
    await profile.close();
  }
});

it("rechecks a referenced publication that disappears during the inventory", async () => {
  const profile = await createBoundProfileFixture();
  const { admission } = profile;
  try {
    const writer = createContentAddressedArtifactWriter({ admission });
    const stage = await writer.stageDiagnostic(Buffer.from("lost during inventory"), { mediaType: "image/png" }, "ordinary");
    const ref = stage.publish();
    stage.release();
    assert.throws(() => reclaimDiagnosticStages(admission, candidate => {
      unlinkSync(join(admission.artifactRoot, `${candidate.sha256}.artifact`));
      return true;
    }), { code: "ENOENT" });
    assert.deepEqual(pendingDiagnosticArtifacts(admission), [ref]);
  } finally {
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
