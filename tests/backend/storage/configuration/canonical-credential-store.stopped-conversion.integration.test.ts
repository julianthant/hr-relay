import assert from "node:assert/strict";
import { createCipheriv, createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { it, vi } from "vitest";
import { z } from "zod";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import {
  CanonicalCredentialHeadSchema,
  captureStoppedCanonicalCredentialHead,
  captureStoppedIncompleteCredentials,
  inspectStoppedCanonicalConversion,
  inspectStoppedCanonicalConversionCopy,
  inspectStoppedCurrentCanonicalCredentials,
  prepareStoppedCanonicalCredentials,
  publishStoppedCanonicalCredentials,
  readStoppedProtectedRecord,
  type CanonicalCredentialConversionPlan,
} from "../../../../src/backend/storage/configuration/canonical-credential-store.js";
import * as privateFiles from "../../../../src/backend/storage/configuration/credential-safe-file.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { createHistoricalIncompleteProfileFixture } from "../../../support/fixtures/storage/historical-incomplete-profile-fixture.js";
import { writeStoppedProfileControlPredecessor } from "../../../support/fixtures/storage/stopped-profile-control-predecessor.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { FakeKeyringEntry } from "../../../support/helpers/credential-keychain-fake.js";

// Admit only fixture adapters that stand in for a stopped control inventory grant.
const adaptedAdmissions = vi.hoisted(() => new WeakSet<RuntimeAdmission>());
vi.mock("../../../../src/backend/storage/admission/admission-identity.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/storage/admission/admission-identity.js")>();
  return {
    ...actual,
    requireRuntimeAdmission(value: RuntimeAdmission | undefined, publication?: Parameters<RuntimeAdmission["assertLive"]>[0]) {
      if (value === undefined || !adaptedAdmissions.has(value)) return actual.requireRuntimeAdmission(value, publication);
      value.assertLive(publication);
      return value;
    },
  };
});

const encode = (value: unknown) => Buffer.from(canonicalJsonStringify(value));
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const unavailable = { code: "CREDENTIAL_UNAVAILABLE" };
const unsupported = { code: "CREDENTIAL_CONVERSION_UNSUPPORTED" };
const pending = { code: "CREDENTIAL_OPERATION_PENDING" };
const conversionRequired = { code: "CREDENTIAL_CONVERSION_REQUIRED" };
const records = {
  protected: { revision: 7, value: { synthetic: "preserved" } },
  duo: { revision: 0, value: null },
  chatgpt: { revision: 0, value: null },
};

function credentialPaths(stateRoot: string, profileRoot: string, profileId: string) {
  return {
    head: join(stateRoot, "machine", "credential-keys", profileId + ".json"),
    operation: join(stateRoot, "machine", "credential-operations", profileId + ".json"),
    protected: join(profileRoot, "credentials", "protected.json"),
    duo: join(stateRoot, "machine", "duo-credentials", profileId + ".json"),
    chatgpt: join(profileRoot, "credentials", "chatgpt-account.json"),
  };
}

function contents(paths: ReturnType<typeof credentialPaths>) {
  return Object.values(paths).map(path => existsSync(path) ? readFileSync(path) : undefined);
}

function write(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, encode(value), { mode: 0o600 });
}

function readObject(bytes: Buffer) {
  return z.record(z.string(), z.unknown()).parse(JSON.parse(bytes.toString("utf8")));
}

function activeHead(path: string) {
  const head = CanonicalCredentialHeadSchema.parse(readObject(readFileSync(path)));
  assert.equal(head.state, "active");
  return head;
}

function refused(paths: ReturnType<typeof credentialPaths>, run: () => unknown, error: { code: string } | RegExp) {
  const before = contents(paths);
  assert.throws(run, error);
  assert.deepEqual(contents(paths), before);
}

async function legacyFixture() {
  const f = await createHistoricalIncompleteProfileFixture({ keyFormat: "inline" });
  try {
    writeStoppedProfileControlPredecessor(f, 1);
    const machine = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, f.lifetime);
    try {
      const control = machine.machine.beginStoppedMachineControlUpgrade(machine.machine.maintenanceOperation());
      try {
        const claim = control.profileInventory(f.profileId), admission = RuntimeAdmission.issue.forStoppedControlInventory(claim);
        const source = admission.stopped.readStoppedControlCredentialInventorySource(claim);
        assert.equal(source.credentialFormat, "legacy");
        const paths = credentialPaths(f.stateRoot, f.profileRoot, f.profileId), context = admission.readInstallationContext();
        const nativeKey = new FakeKeyringEntry("Relay", f.nativeKeyAccount);
        const assertHeld = () => f.lifetime.assertHeld();
        let owner = admission;
        return {
          get admission() { return owner; },
          claim, source, paths, nativeKey, assertHeld,
          useSource(observed: ReturnType<RuntimeAdmission["stopped"]["readStoppedControlCredentialInventorySource"]>, current = false) {
            const overrides = {
              assertLive: assertHeld,
              stopped: Object.freeze({ ...admission.stopped, readStoppedControlCredentialInventorySource(request: typeof claim) {
                assertHeld();
                assert.equal(request, claim);
                return observed;
              }, ...(current ? { assertStoppedIncompleteProfileInventory: assertHeld } : {}) }),
              ...(current ? {
                profileBinding: observed.binding,
                stateRoot: observed.stateRoot,
                readInstallationContext: () => context,
                profiles: Object.freeze({ ...admission.profiles, assertStoppedStartupRecoveryDatabase: assertHeld }),
              } : {}),
            } satisfies Partial<RuntimeAdmission>;
            const shell: unknown = Object.create(admission); assert.ok(shell instanceof RuntimeAdmission);
            owner = new Proxy(shell, {
              get(_shell, property): unknown {
                const from = Object.hasOwn(overrides, property) ? overrides : admission;
                const value: unknown = Reflect.get(from, property, from);
                if (from === overrides) return value;
                const bound: unknown = typeof value === "function" ? value.bind(admission) : value;
                return bound;
              },
            });
            adaptedAdmissions.add(owner);
          },
          prepare: (input: Parameters<typeof prepareStoppedCanonicalCredentials>[3] = records) =>
            prepareStoppedCanonicalCredentials(owner, claim, source.conversionOperationId, input, []),
          async close() {
            vi.restoreAllMocks();
            try { admission.release(); control.release(); }
            finally {
              try { machine.release(); }
              finally { await f.close(); }
            }
          },
        };
      } catch (error) { control.release(); throw error; }
    } catch (error) { machine.release(); throw error; }
  } catch (error) { await f.close(); throw error; }
}
type LegacyFixture = Awaited<ReturnType<typeof legacyFixture>>;

function changedPlan(plan: CanonicalCredentialConversionPlan, change: Partial<CanonicalCredentialConversionPlan["operation"]>) {
  const operation = { ...plan.operation, ...change };
  return { operation, digest: digest(encode(operation)) };
}

// The caller normally proves durable plan and backup ownership before entering this seam.
function grantPlan(f: LegacyFixture, plan: CanonicalCredentialConversionPlan) {
  const assertGrant = (id: string, hash: string) => {
    assert.equal(id, f.source.conversionOperationId);
    assert.equal(hash, plan.digest);
  };
  f.useSource({ ...f.source, assertCanonicalConversion: assertGrant, assertCanonicalPublication: assertGrant });
}

function planFrame(plan: CanonicalCredentialConversionPlan) {
  const file = plan.operation.files.find(entry => entry.kind === "protected");
  assert.ok(file);
  return Buffer.from(file.bytes, "base64");
}

it("prepares and inspects a stopped conversion without writes, then publishes and retries the exact plan", async () => {
  const f = await legacyFixture();
  try {
    const before = contents(f.paths), key = f.nativeKey.getPassword();
    assert.ok(key);
    f.nativeKey.deletePassword();
    const plan = f.prepare();
    assert.equal(plan.operation.head.generation, f.source.head.epoch + 1);
    assert.equal(plan.operation.head.key.keyId, f.source.key.keyId);
    assert.equal(plan.operation.priorHead.state, "present");
    assert.deepEqual(contents(f.paths), before);
    assert.equal(f.nativeKey.getPassword(), null);
    grantPlan(f, plan);
    assert.deepEqual(inspectStoppedCanonicalConversion(f.admission, f.claim, plan), records);
    assert.deepEqual(inspectStoppedCanonicalConversionCopy(f.admission, f.claim, plan, "protected", planFrame(plan)), records.protected);
    assert.deepEqual(contents(f.paths), before);
    publishStoppedCanonicalCredentials(f.admission, f.claim, plan);
    assert.deepEqual(readObject(readFileSync(f.paths.head)), plan.operation.head);
    assert.deepEqual(readFileSync(f.paths.protected), planFrame(plan));
    assert.equal(f.nativeKey.getPassword() === key, true);
    assert.equal(existsSync(f.paths.operation), false);
    assert.deepEqual(inspectStoppedCanonicalConversion(f.admission, f.claim, plan), records);
    const published = contents(f.paths);
    publishStoppedCanonicalCredentials(f.admission, f.claim, plan);
    assert.deepEqual(contents(f.paths), published);
  } finally { await f.close(); }
});

it("requires a stopped conversion owner before inspecting a plan or a copy", async () => {
  const f = await legacyFixture();
  try {
    const plan = f.prepare();
    const owner = /profile-control-upgrade-conversion-owner-mismatch/u;
    refused(f.paths, () => inspectStoppedCanonicalConversion(f.admission, f.claim, plan), owner);
    refused(f.paths, () => inspectStoppedCanonicalConversionCopy(f.admission, f.claim, plan, "protected", planFrame(plan)), owner);
    refused(f.paths, () => publishStoppedCanonicalCredentials(f.admission, f.claim, plan), owner);
  } finally { await f.close(); }
});

it.each([
  ["wrong plan digest", (plan: CanonicalCredentialConversionPlan) => ({ ...plan, digest: "f".repeat(64) })],
  ["wrong nested head binding", (plan: CanonicalCredentialConversionPlan) => changedPlan(plan, { head: { ...plan.operation.head, key: { ...plan.operation.head.key, profileId: randomUUID() } } })],
  ["foreign head binding", (plan: CanonicalCredentialConversionPlan) => {
    const profileId = randomUUID(), head = plan.operation.head;
    return changedPlan(plan, { head: { ...head, profileId, key: { ...head.key, profileId } } });
  }],
  ["wrong predecessor key identity", (plan: CanonicalCredentialConversionPlan) => changedPlan(plan, { head: { ...plan.operation.head, key: { ...plan.operation.head.key, keyId: randomUUID() } } })],
  ["wrong predecessor key digest", (plan: CanonicalCredentialConversionPlan) => changedPlan(plan, { head: { ...plan.operation.head, key: { ...plan.operation.head.key, keyDigest: "f".repeat(64) } } })],
  ["invalid head authentication", (plan: CanonicalCredentialConversionPlan) => changedPlan(plan, { head: { ...plan.operation.head, mac: "f".repeat(64) } })],
] as const)("refuses a conversion copy with %s", async (_name, change) => {
  const f = await legacyFixture();
  try {
    const plan = f.prepare(), tampered = change(plan);
    grantPlan(f, tampered);
    refused(f.paths, () => inspectStoppedCanonicalConversionCopy(f.admission, f.claim, tampered, "protected", planFrame(plan)), unavailable);
  } finally { await f.close(); }
});

it.each(["profileId", "generation", "keyId", "kind", "tag"] as const)("refuses a conversion copy with a tampered frame %s", async field => {
  const f = await legacyFixture();
  try {
    const plan = f.prepare(), frame = readObject(planFrame(plan));
    const changed = { profileId: randomUUID(), generation: plan.operation.head.generation + 1, keyId: randomUUID(), kind: "duo", tag: Buffer.alloc(16).toString("base64") };
    grantPlan(f, plan);
    refused(f.paths, () => inspectStoppedCanonicalConversionCopy(f.admission, f.claim, plan, "protected", encode({ ...frame, [field]: changed[field] })),
      field === "tag" ? /authenticate data/u : unavailable);
  } finally { await f.close(); }
});

it("refuses malformed, digest-mismatched and foreign conversion plans before reading records", async () => {
  const f = await legacyFixture();
  try {
    const plan = f.prepare(), foreign = randomUUID();
    const malformed = { ...plan, operation: { ...plan.operation, files: [] } };
    const before = contents(f.paths);
    assert.throws(() => inspectStoppedCanonicalConversion(f.admission, f.claim, malformed), z.ZodError);
    for (const candidate of [{ ...plan, digest: "f".repeat(64) }, changedPlan(plan, { profileId: foreign,
      head: { ...plan.operation.head, profileId: foreign, key: { ...plan.operation.head.key, profileId: foreign } } })]) {
      grantPlan(f, candidate);
      refused(f.paths, () => inspectStoppedCanonicalConversion(f.admission, f.claim, candidate), unavailable);
    }
    assert.deepEqual(contents(f.paths), before);
  } finally { await f.close(); }
});

it("refuses a conversion plan that repeats Protected and omits Duo", async () => {
  const f = await legacyFixture();
  try {
    const plan = f.prepare();
    const protectedFile = plan.operation.files.find(file => file.kind === "protected");
    const chatgptFile = plan.operation.files.find(file => file.kind === "chatgpt");
    assert.ok(protectedFile);
    assert.ok(chatgptFile);
    const missingDuo = changedPlan(plan, { files: [protectedFile, protectedFile, chatgptFile] });
    grantPlan(f, missingDuo);
    refused(f.paths, () => inspectStoppedCanonicalConversion(f.admission, f.claim, missingDuo), unavailable);
  } finally { await f.close(); }
});

it.each([
  ["missing head", (f: LegacyFixture) => unlinkSync(f.paths.head)],
  ["replacement head inode", (f: LegacyFixture) => {
    renameSync(f.paths.head, f.paths.head + ".before");
    write(f.paths.head, readObject(readFileSync(f.paths.head + ".before")));
  }],
  ["unsupported head shape", (f: LegacyFixture) => write(f.paths.head, { schemaVersion: 99 })],
  ["foreign head binding", (f: LegacyFixture) => write(f.paths.head, { ...readObject(readFileSync(f.paths.head)), profileId: randomUUID() })],
  ["foreign head key ID", (f: LegacyFixture) => write(f.paths.head, { ...readObject(readFileSync(f.paths.head)), keyId: randomUUID() })],
  ["noncanonical key bytes", (f: LegacyFixture) => write(f.paths.head, { ...readObject(readFileSync(f.paths.head)), key: "YQ==" })],
  ["unwitnessed key bytes", (f: LegacyFixture) => write(f.paths.head, { ...readObject(readFileSync(f.paths.head)), key: Buffer.alloc(32, 1).toString("base64") })],
  ["missing head directory", (f: LegacyFixture) => renameSync(dirname(f.paths.head), dirname(f.paths.head) + ".before")],
  ["missing protected frame directory", (f: LegacyFixture) => renameSync(dirname(f.paths.protected), dirname(f.paths.protected) + ".before")],
] as const)("refuses to prepare a conversion with %s", async (_name, change) => {
  const f = await legacyFixture();
  try {
    // Keep the admitted witness while changing its physical source.
    f.useSource({ ...f.source, revalidateSource: f.assertHeld });
    change(f);
    refused(f.paths, f.prepare, unsupported);
  } finally { await f.close(); }
});

it("refuses to prepare while a credential operation is pending", async () => {
  const f = await legacyFixture();
  try {
    f.useSource({ ...f.source, revalidateSource: f.assertHeld });
    write(f.paths.operation, { synthetic: "pending" });
    refused(f.paths, f.prepare, pending);
  } finally { await f.close(); }
});

const duoCredential = {
  state: "pending",
  credentialId: "synthetic-key",
  privateKeyPkcs8: "AQID",
  publicKeySpki: "AQID",
  createdAt: "2026-12-01T12:01:00.000Z",
  scope: {
    armId: randomUUID(), accountId: randomUUID(), contextId: "a".repeat(32), tabId: 1,
    origin: "https://example.com", rpId: "example.com",
    armedAt: "2026-12-01T12:00:00.000Z", expiresAt: "2026-12-01T12:10:00.000Z",
  },
};

it("refuses to prepare a Duo credential without a proved counter", async () => {
  const f = await legacyFixture();
  try {
    refused(f.paths, () => f.prepare({ ...records, duo: { revision: 1, value: { credentials: [duoCredential] } } }),
      { code: "CREDENTIAL_CONVERSION_COUNTER_UNPROVED" });
  } finally { await f.close(); }
});

it.each([
  ["an empty frame with a positive revision", { revision: 1, value: null }],
  ["a populated frame with revision zero", { revision: 0, value: records.protected.value }],
] as const)("refuses to prepare %s", async (_name, protectedRecord) => {
  const f = await legacyFixture();
  try {
    refused(f.paths, () => f.prepare({ ...records, protected: protectedRecord }), unavailable);
  } finally { await f.close(); }
});

it("refuses to prepare or publish a legacy plan for a current canonical inventory", async () => {
  const f = await legacyFixture();
  try {
    const plan = f.prepare();
    f.useSource({ ...f.source, credentialFormat: "canonical" });
    refused(f.paths, f.prepare, unsupported);
    refused(f.paths, () => publishStoppedCanonicalCredentials(f.admission, f.claim, plan), unsupported);
  } finally { await f.close(); }
});

it("refuses to inspect a legacy inventory as current canonical credentials", async () => {
  const f = await legacyFixture();
  try {
    refused(f.paths, () => inspectStoppedCurrentCanonicalCredentials(f.admission, f.claim), unsupported);
  } finally { await f.close(); }
});

it("refuses publication of a modified plan digest, binding, key, generation, or prior head state", async () => {
  const f = await legacyFixture();
  try {
    const plan = f.prepare(), head = plan.operation.head, profileId = randomUUID();
    for (const tampered of [
      { ...plan, digest: "f".repeat(64) },
      changedPlan(plan, { profileId, head: { ...head, profileId, key: { ...head.key, profileId } } }),
      changedPlan(plan, { head: { ...head, key: { ...head.key, keyId: randomUUID() } } }),
      changedPlan(plan, { head: { ...head, generation: head.generation + 1 } }),
      changedPlan(plan, { priorHead: { state: "absent" } }),
    ]) refused(f.paths, () => publishStoppedCanonicalCredentials(f.admission, f.claim, tampered), unsupported);
  } finally { await f.close(); }
});

it.each(["missing predecessor head", "changed predecessor head", "mismatched native metadata", "different saved intent"] as const)(
  "refuses publication on %s and preserves its source",
  async change => {
    const f = await legacyFixture();
    try {
      let plan = f.prepare();
      if (change === "missing predecessor head") unlinkSync(f.paths.head);
      if (change === "changed predecessor head") write(f.paths.head, { ...readObject(readFileSync(f.paths.head)), keyId: randomUUID() });
      if (change === "mismatched native metadata") plan = changedPlan(plan, { head: { ...plan.operation.head,
        key: { ...plan.operation.head.key, keyDigest: "f".repeat(64) } } });
      if (change === "different saved intent") write(f.paths.operation, { synthetic: "different intent" });
      grantPlan(f, plan);
      refused(f.paths, () => publishStoppedCanonicalCredentials(f.admission, f.claim, plan), unavailable);
    } finally { await f.close(); }
  },
);

it("holds a saved publication when its prepared native key is missing", async () => {
  const f = await legacyFixture();
  try {
    const plan = f.prepare();
    write(f.paths.operation, plan.operation);
    f.nativeKey.deletePassword();
    grantPlan(f, plan);
    refused(f.paths, () => publishStoppedCanonicalCredentials(f.admission, f.claim, plan), { code: "CREDENTIAL_CREATE_KEY_MISSING" });
  } finally { await f.close(); }
});

it("refuses publication when the credential directory disappears inside the writer lock", async () => {
  const f = await legacyFixture();
  try {
    const plan = f.prepare(), check = privateFiles.noSymlinkAncestry, directory = dirname(f.paths.head);
    grantPlan(f, plan);
    const missing = vi.spyOn(privateFiles, "noSymlinkAncestry").mockImplementation((path, ancestry) =>
      path === directory ? false : check(path, ancestry));
    refused(f.paths, () => publishStoppedCanonicalCredentials(f.admission, f.claim, plan), unavailable);
    assert.ok(missing.mock.calls.some(([path]) => path === directory));
  } finally { await f.close(); }
});

it("holds the exact persisted publication intent when its readback is missing", async () => {
  const f = await legacyFixture();
  try {
    const plan = f.prepare(), before = contents(f.paths), read = privateFiles.readPrivateFile;
    grantPlan(f, plan);
    let missedReadback = false;
    vi.spyOn(privateFiles, "readPrivateFile").mockImplementation((path, options) => {
      const file = read(path, options);
      if (path === f.paths.operation && file?.bytes.equals(encode(plan.operation))) {
        missedReadback = true;
        return undefined;
      }
      return file;
    });
    assert.throws(() => publishStoppedCanonicalCredentials(f.admission, f.claim, plan), unavailable);
    assert.equal(missedReadback, true);
    assert.deepEqual(contents(f.paths), before.map((bytes, index) => index === 1 ? encode(plan.operation) : bytes));
  } finally { await f.close(); }
});

async function stoppedProfileFixture() {
  const f = await createBoundProfileFixture(), binding = f.admission.profileBinding;
  try {
    f.admission.release();
    const operation = f.machine.machine.beginOfflineMaintenance();
    try {
      const restore = f.machine.profiles.admitStoppedProfile(binding.profileId, operation);
      const recovery = f.machine.profiles.admitStoppedProfileRepair(binding.profileId, operation);
      const paths = credentialPaths(f.machine.stateRoot, f.stateRoot, binding.profileId);
      return {
        paths, binding,
        capture: () => captureStoppedCanonicalCredentialHead(restore, operation),
        read: () => readStoppedProtectedRecord(recovery, "startup-recovery"),
        async close() {
          vi.restoreAllMocks();
          try { recovery.release(); restore.release(); operation.release(); }
          finally { await f.close(); }
        },
      };
    } catch (error) { operation.release(); throw error; }
  } catch (error) { await f.close(); throw error; }
}

it("captures an authenticated stopped restore head and reads its protected record without changes", async () => {
  const f = await stoppedProfileFixture();
  try {
    const before = contents(f.paths), head = activeHead(f.paths.head), snapshot = f.capture();
    assert.deepEqual(snapshot, { binding: f.binding, generation: head.generation, keyId: head.key.keyId,
      digest: digest(readFileSync(f.paths.head)), counters: head.counters, retired: head.retired });
    assert.ok(f.read().revision > 0);
    assert.deepEqual(contents(f.paths), before);
  } finally { await f.close(); }
});

it.each(["pending operation", "missing head", "foreign head binding", "missing protected frame"] as const)(
  "refuses stopped restore capture and protected reads with a %s",
  async change => {
    const f = await stoppedProfileFixture();
    try {
      if (change === "pending operation") write(f.paths.operation, { synthetic: "pending" });
      if (change === "missing head") unlinkSync(f.paths.head);
      if (change === "foreign head binding") write(f.paths.head, { ...activeHead(f.paths.head), profileId: randomUUID() });
      if (change === "missing protected frame") unlinkSync(f.paths.protected);
      refused(f.paths, f.capture, change === "pending operation" ? pending : change === "missing head" ? conversionRequired : unavailable);
      refused(f.paths, f.read, change === "pending operation" ? pending : unavailable);
    } finally { await f.close(); }
  },
);

it("refuses stopped restore capture when its head directory is missing", async () => {
  const f = await stoppedProfileFixture();
  try {
    renameSync(dirname(f.paths.head), dirname(f.paths.head) + ".before");
    refused(f.paths, f.capture, unavailable);
  } finally { await f.close(); }
});

it.each(["missing", "different bytes", "different inode"] as const)(
  "refuses stopped restore capture and protected reads on final head observation %s",
  async change => {
    const f = await stoppedProfileFixture();
    try {
      const read = privateFiles.readPrivateFile;
      for (const run of [f.capture, f.read]) {
        let observedHead = false, changed = false;
        const spy = vi.spyOn(privateFiles, "readPrivateFile").mockImplementation((path, options) => {
          const file = read(path, options);
          if (path !== f.paths.head || file === undefined) return file;
          if (!observedHead) { observedHead = true; return file; }
          changed = true;
          if (change === "missing") return undefined;
          if (change === "different bytes") return { ...file, bytes: Buffer.from("new head") };
          return { ...file, identity: { ...file.identity, inode: BigInt(file.identity.inode) + 1n } };
        });
        refused(f.paths, run, unavailable);
        assert.equal(changed, true);
        spy.mockRestore();
      }
    } finally { await f.close(); }
  },
);

function writeCanonicalFiles(f: LegacyFixture, plan: CanonicalCredentialConversionPlan) {
  write(f.paths.head, plan.operation.head);
  for (const file of plan.operation.files) {
    const path = f.paths[file.kind];
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, Buffer.from(file.bytes, "base64"), { mode: 0o600 });
  }
}

async function currentFixture() {
  const f = await legacyFixture();
  try {
    const plan = f.prepare();
    f.useSource({ ...f.source, credentialFormat: "canonical", revalidateSource: f.assertHeld }, true);
    writeCanonicalFiles(f, plan);
    return {
      ...f, plan, inspect: () => inspectStoppedCurrentCanonicalCredentials(f.admission, f.claim),
      capture: () => captureStoppedIncompleteCredentials(f.admission),
    };
  } catch (error) { await f.close(); throw error; }
}

it("reads all current canonical records and decrypts a protected copy under the same stopped inventory", async () => {
  const f = await currentFixture();
  try {
    const before = contents(f.paths), current = f.inspect(), incomplete = f.capture();
    assert.deepEqual(current.records, records);
    assert.deepEqual(current.retired, []);
    assert.deepEqual(current.decryptProtected(planFrame(f.plan)), records.protected);
    assert.deepEqual(incomplete.record, records.protected);
    assert.deepEqual(incomplete.credentials.files.map(file => file.kind), ["protected", "duo", "chatgpt"]);
    assert.deepEqual(contents(f.paths), before);
  } finally { await f.close(); }
});

it.each(["pending operation", "missing head", "foreign head binding", "missing protected frame"] as const)(
  "refuses current canonical inspection and incomplete capture with a %s",
  async change => {
    const f = await currentFixture();
    try {
      if (change === "pending operation") write(f.paths.operation, { synthetic: "pending" });
      if (change === "missing head") unlinkSync(f.paths.head);
      if (change === "foreign head binding") write(f.paths.head, { ...activeHead(f.paths.head), profileId: randomUUID() });
      if (change === "missing protected frame") unlinkSync(f.paths.protected);
      refused(f.paths, f.inspect, change === "pending operation" ? pending : unavailable);
      refused(f.paths, f.capture, change === "pending operation" ? pending : change === "missing head" ? conversionRequired : unavailable);
    } finally { await f.close(); }
  },
);

it("refuses current canonical inspection when its head directory is missing", async () => {
  const f = await currentFixture();
  try {
    renameSync(dirname(f.paths.head), dirname(f.paths.head) + ".before");
    refused(f.paths, f.inspect, unavailable);
  } finally { await f.close(); }
});

it.each(["counter membership", "retired membership"] as const)("refuses incomplete credential capture with %s", async change => {
  const f = await currentFixture();
  try {
    const { mac: _mac, ...head } = activeHead(f.paths.head), key = f.nativeKey.getPassword();
    assert.ok(key);
    const body = change === "counter membership"
      ? { ...head, counters: [{ credentialId: "synthetic-key", publicKeySpki: "AQID", count: 1, requests: [] }] }
      : { ...head, retired: ["synthetic-key"] };
    const mac = createHmac("sha256", Buffer.from(key, "base64")).update("relay:canonical-credential-head:v1\0").update(encode(body)).digest("hex");
    write(f.paths.head, { ...body, mac });
    refused(f.paths, f.capture, unavailable);
  } finally { await f.close(); }
});

it.each(["chatgpt", "protected", "duo"] as const)("refuses incomplete capture with invalid %s record membership", async kind => {
  const f = await legacyFixture();
  try {
    const plan = f.prepare({
      ...records,
      ...(kind === "protected" ? { protected: { revision: 0, value: null } } : {}),
      ...(kind === "chatgpt" ? { chatgpt: { revision: 1, value: { synthetic: "account" } } } : {}),
    });
    f.useSource({ ...f.source, credentialFormat: "canonical", revalidateSource: f.assertHeld }, true);
    writeCanonicalFiles(f, plan);
    if (kind === "duo") {
      const file = privateFiles.readPrivateFile(f.paths.duo, { label: "protected.json", maxBytes: 4096 });
      assert.ok(file);
      // Seed the frame under the test-owned key while keeping the source head and other frames intact.
      const frame = readObject(file.bytes), { tag: _tag, ciphertext: _ciphertext, ...metadata } = frame;
      const revision = 1, key = f.nativeKey.getPassword();
      assert.ok(key);
      const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64"), Buffer.from(z.string().parse(metadata.nonce), "base64"));
      const bound = { ...metadata, revision };
      cipher.setAAD(encode(bound));
      const ciphertext = Buffer.concat([cipher.update(encode({ revision, value: { credentials: [duoCredential] } })), cipher.final()]);
      write(f.paths.duo, { ...bound, tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") });
    }
    refused(f.paths, () => captureStoppedIncompleteCredentials(f.admission), unavailable);
    if (kind === "protected") refused(f.paths, () => readStoppedProtectedRecord(f.admission, "startup-recovery"), unavailable);
  } finally { await f.close(); }
});
