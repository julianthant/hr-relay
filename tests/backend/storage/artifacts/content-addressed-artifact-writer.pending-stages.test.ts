import { default as assert } from "node:assert/strict";
import { lstatSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as identity from "../../../../src/backend/storage/file-identity.js";
import { afterEach, it, vi } from "vitest";
import { createContentAddressedArtifactWriter, pendingDiagnosticArtifacts } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

const interleave = vi.hoisted(() => ({
  root: "",
  afterList: undefined as (() => void) | undefined,
  beforePathStatus: undefined as ((path: string) => void) | undefined,
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...actual,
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
