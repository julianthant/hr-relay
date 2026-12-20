import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { CanonicalCredentialHeadSchema, eraseCanonicalDraftCredentials } from "../../../../src/backend/storage/configuration/canonical-credential-store.js";
import * as privatePath from "../../../../src/backend/storage/private-path.js";
import { SignUpOperationSchema } from "../../../../src/models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { stoppedLoginStore } from "../../../support/fixtures/storage/stopped-login.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

const digest = (value: unknown) => createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
const write = (path: string, value: unknown) => writeFileSync(path, canonicalJsonStringify(value), { mode: 0o600 });
const read = (path: string) => z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(path, "utf8")));

async function cold(pending = false) {
  const f = await createBoundProfileFixture(pending ? { pending: "storage" } : {});
  onTestFinished(() => f.close());
  const root = f.machine.stateRoot;
  await f.closeController();
  const paths = stoppedLoginStore(root, f.workspace);
  const control = dirname(paths.witness), intent = join(control, "profile-publication.json");
  const start = async (inspect = false) => {
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    try {
      const machine = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, lifetime);
      try { if (inspect) machine.machine.readStartupProfileIds(); } finally { machine.release(); }
    } finally { await lifetime.close(); }
  };
  return { ...paths, start, publication: intent, prior: read(paths.witness), document: read(paths.registry) };
}

it.each(["document", "witness", "foreign"] as const)("checks marker 10 registry publication at the %s boundary on cold start", async boundary => {
  const f = await cold();
  const document = { ...f.document, revision: f.current.revision + 1 };
  const intent = { schemaVersion: 1, kind: "profile", installationId: boundary === "foreign" ? randomUUID() : f.current.installationId,
    prior: f.prior, document };
  write(f.publication, intent);
  write(f.registry, document);
  if (boundary === "witness") write(f.witness, { ...f.prior, revision: document.revision, digest: digest(document) });
  if (boundary === "foreign") {
    await assert.rejects(f.start(), /profile-registry-publication-conflict/u);
    assert.deepEqual(read(f.publication), intent);
    assert.deepEqual(read(f.witness), f.prior);
    assert.deepEqual(read(f.registry), document);
    assert.equal(existsSync(f.intent), false);
    return;
  }
  await f.start();
  assert.equal(existsSync(f.publication), false);
  assert.deepEqual(read(f.registry), { ...f.current, revision: document.revision });
  const once = readFileSync(f.witness);
  await f.start();
  assert.deepEqual(readFileSync(f.witness), once);
});

it.each(["profile-pepper", "profile-verifiers.json"] as const)("cold-resumes after retiring %s following a marker 10 publication", async retired => {
  const f = await cold(), sync = privatePath.fsyncPath;
  const document = { ...f.document, revision: f.current.revision + 1 };
  write(f.publication, { schemaVersion: 1, kind: "profile", installationId: f.current.installationId, prior: f.prior, document });
  write(f.registry, document);
  const pepper = readFileSync(join(f.machine, "profile-pepper"));
  const stop = vi.spyOn(privatePath, "fsyncPath").mockImplementation((path, mode) => {
    sync(path, mode);
    if (path === f.machine && !existsSync(join(f.machine, retired))) throw new Error("synthetic retirement stop");
  });
  try { await assert.rejects(f.start(), /synthetic retirement stop/u); } finally { stop.mockRestore(); }
  assert.ok(existsSync(f.intent));
  assert.deepEqual(read(f.marker), { schemaVersion: 10 });
  await f.start();
  assert.deepEqual(read(f.marker), { schemaVersion: 11 });
  assert.equal(existsSync(f.intent), false);
  assert.ok(readFileSync(join(f.machine, "authority-seal-key")).equals(pepper));
  for (const name of ["profile-pepper", "profile-verifiers.json"]) assert.equal(existsSync(join(f.machine, name)), false);
});

it.each(["personal", "workspace", "witnessed workspace"] as const)("preserves marker 10 %s setup evidence across two cold refusals", async kind => {
  const f = await cold(true), directory = join(f.machine, "operations");
  const [name] = readdirSync(directory);
  assert.ok(name);
  const path = join(directory, name), draft = SignUpOperationSchema.parse(read(path));
  const { firstName, lastName, onboarding, ...base } = draft;
  const operation = kind === "personal" ? { ...base, firstName, lastName, onboarding, emailKey: "a".repeat(64),
    relay: { email: "fixture@example.invalid", salt: "b".repeat(32), passwordVerifier: "c".repeat(64) } }
    : { ...base, workspace: true, emailKey: null };
  const prior = { ...f.prior, operations: [] };
  const files = [path, f.witness, f.registry, f.marker, join(f.machine, "profile-pepper"), join(f.machine, "profile-verifiers.json")];
  write(path, operation);
  if (kind === "witnessed workspace") {
    write(f.witness, { ...prior, operations: [{ operationId: draft.operationId, digest: digest(operation) }] });
  } else {
    write(f.witness, prior);
    write(f.publication, { schemaVersion: 1, kind: "profile", installationId: f.current.installationId,
      prior, document: f.document, operation: { kind: "write", operation } });
    files.push(f.publication);
  }
  const before = files.map(file => readFileSync(file));
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(f.start(), kind === "personal" ? /profile-login-upgrade-personal-signup-pending/u : /profile-login-upgrade-publication-invalid/u);
    assert.deepEqual(files.map(file => readFileSync(file)), before);
    assert.deepEqual(readdirSync(directory), [name]);
    assert.equal(existsSync(f.publication), kind !== "witnessed workspace");
    assert.equal(existsSync(f.intent), false);
    assert.equal(existsSync(join(f.machine, "authority-seal-key")), false);
  }
});

it.each(["initial", "touch", "changed", "version-2"] as const)("checks marker 5 signup evidence at the %s boundary", async boundary => {
  const f = await cold(true), directory = join(f.machine, "operations");
  const [name] = readdirSync(directory);
  assert.ok(name);
  const path = join(directory, name), draft = SignUpOperationSchema.parse(read(path));
  const { credentials, onboarding, ...fields } = draft;
  assert.ok(onboarding);
  const attempt = { attemptId: randomUUID(), generation: 1, method: "touch", expiresAt: draft.createdAt, state: "complete",
    ceremony: { credentialId: "fixture", requestId: "fixture", mechanism: "native-platform", softwareInterceptionDisabled: true } };
  const operation = boundary === "version-2" ? { ...draft, emailKey: "a".repeat(64) } : {
    ...fields, schemaVersion: 1, emailKey: "a".repeat(64),
    credentialInitialization: { mode: "initial", keyId: credentials.keyId, phase: "admitted" },
    onboarding: { ...onboarding, duo: { state: "never-initialized", profileId: draft.profileId, revision: 0 },
      attempts: boundary === "initial" ? [] : [attempt] },
  };
  const document = { ...f.document, schemaVersion: 3 };
  write(path, operation);
  write(f.marker, { schemaVersion: 5 });
  write(f.registry, document);
  write(f.witness, { ...f.prior, schemaVersion: 4, digest: digest(document), erasures: [], duo: [], completedRestores: [],
    operations: [{ operationId: name.slice(0, -5), digest: digest(operation) }] });
  const observed = boundary === "changed" ? { ...operation, commandId: randomUUID() } : operation;
  if (boundary === "changed") write(path, observed);
  rmSync(join(f.machine, "browser-roots.json"));
  rmSync(join(f.machine, "credential-operations"), { recursive: true, force: true });
  mkdirSync(join(f.machine, "duo-credentials"), { recursive: true, mode: 0o700 });
  const files = [path, f.witness, f.registry, f.marker, join(f.machine, "profile-pepper"), join(f.machine, "profile-verifiers.json")];
  const before = files.map(file => readFileSync(file));
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(f.start(true), boundary === "changed" ? /profile-control-upgrade-prior-mismatch/u : /profile-control-upgrade-operation-pending/u);
    assert.deepEqual(files.map(file => readFileSync(file)), before);
    assert.equal(existsSync(f.intent), false);
  }
  assert.deepEqual(read(path), observed);
  assert.deepEqual(read(f.marker), { schemaVersion: 5 });
});

it("settles a captured marker 10 draft abort without creating a personal workspace", async () => {
  const f = await cold(true), directory = join(f.machine, "operations");
  const [name] = readdirSync(directory);
  assert.ok(name);
  const path = join(directory, name), draft = SignUpOperationSchema.parse(read(path));
  const operation = { ...draft, emailKey: "a".repeat(64), onboarding: { accountId: randomUUID(), generation: 1, attempts: [], abort: { operationId: randomUUID(), generation: 2 } } };
  const prior = { ...f.prior, operations: [{ operationId: draft.operationId, digest: digest(operation) }] };
  rmSync(join(dirname(f.machine), "profiles", draft.profileId), { recursive: true, force: true });
  write(path, operation);
  write(f.witness, prior);
  write(f.publication, { schemaVersion: 1, kind: "draft-abort", installationId: f.current.installationId, prior,
    capture: { operation, membership: [], databases: [] } });
  await f.start();
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(f.publication), false);
  assert.deepEqual(read(f.registry), f.current);
  const once = [f.registry, f.witness, f.marker].map(file => readFileSync(file));
  await f.start();
  assert.deepEqual([f.registry, f.witness, f.marker].map(file => readFileSync(file)), once);
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(f.publication), false);
});

it("preserves an erased credential head across marker 10 operation publication and restart", async () => {
  const f = await createBoundProfileFixture({ pending: "onboarding" });
  onTestFinished(() => f.close());
  const root = f.machine.stateRoot, machine = join(root, "machine"), directory = join(machine, "operations");
  const [name] = readdirSync(directory);
  assert.ok(name);
  const path = join(directory, name), draft = SignUpOperationSchema.parse(read(path));
  assert.ok(draft.onboarding);
  const abort = SignUpOperationSchema.parse({ ...draft, onboarding: { ...draft.onboarding, generation: draft.onboarding.generation + 1,
    abort: { operationId: randomUUID(), generation: draft.credentials.generation + 1 } } });
  f.machine.machine.publishProfileOperation(abort);
  eraseCanonicalDraftCredentials(f.machine, f.admission, abort);
  const head = join(machine, "credential-keys", draft.profileId + ".json"), bytes = readFileSync(head);
  assert.equal(CanonicalCredentialHeadSchema.parse(read(head)).state, "erased");
  await f.closeController();
  const paths = stoppedLoginStore(root, f.workspace), operation = { ...abort, emailKey: "a".repeat(64) };
  write(path, operation);
  const prior = { ...read(paths.witness), operations: [{ operationId: draft.operationId, digest: digest({ ...draft, emailKey: operation.emailKey }) }] };
  write(paths.witness, prior);
  write(join(dirname(paths.witness), "profile-publication.json"), { schemaVersion: 1, kind: "profile", installationId: paths.current.installationId,
    prior, document: read(paths.registry), operation: { kind: "write", operation } });
  for (const marker of [10, 11]) {
    assert.deepEqual(read(paths.marker), { schemaVersion: marker });
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    try { RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, lifetime).release(); }
    finally { await lifetime.close(); }
    assert.deepEqual(readFileSync(head), bytes);
    assert.deepEqual(read(path), abort);
  }
});

it.each(["unknown", "conflict", "wrong-operation"] as const)("retains marker 10 publication evidence on %s refusal", async fault => {
  const f = await cold(true), directory = join(f.machine, "operations");
  const [name] = readdirSync(directory);
  assert.ok(name);
  const path = join(directory, name), draft = SignUpOperationSchema.parse(read(path));
  const operation = { ...draft, emailKey: "a".repeat(64) };
  write(path, operation);
  const prior = { ...f.prior, operations: [{ operationId: draft.operationId, digest: digest(operation) }] };
  write(f.witness, prior);
  const intent = { kind: fault === "unknown" ? "unknown" : "profile", schemaVersion: 1, installationId: f.current.installationId,
    document: f.document, prior, operation: { kind: "delete", operationId: draft.operationId } };
  write(f.publication, intent);
  if (fault === "conflict") write(join(dirname(f.witness), "account-deletion.json"), {});
  const reason = { unknown: /profile-login-upgrade-publication-invalid/u, conflict: /profile-login-upgrade-conflicting-journals/u,
    "wrong-operation": /profile-operation-publication-uncertain/u };
  await assert.rejects(f.start(), reason[fault]);
  assert.deepEqual(read(f.publication), intent);
  assert.deepEqual(read(path), operation);
  assert.deepEqual(read(f.witness), prior);
  assert.equal(existsSync(f.intent), false);
});

it.each(["onboarding-finish", "incomplete-profile-draft"] as const)("holds marker 10 %s when personal registration proof is required", async kind => {
  const f = await cold(true), directory = join(f.machine, "operations");
  const [name] = readdirSync(directory);
  assert.ok(name);
  const path = join(directory, name), draft = SignUpOperationSchema.parse(read(path));
  const operation = { ...draft, emailKey: "a".repeat(64) };
  const prior = { ...f.prior, operations: [{ operationId: draft.operationId, digest: digest(operation) }] };
  const head = { device: 1, inode: 1, digest: "b".repeat(64) };
  const credentials = { head, files: ["protected", "duo", "chatgpt"].map(kind => ({ kind, ...head })) };
  const verifiers = read(join(f.machine, "profile-verifiers.json"));
  const intent = { kind, schemaVersion: 1, installationId: f.current.installationId, prior, priorDocument: f.document, document: f.document,
    priorVerifiers: verifiers, verifiers, ...(kind === "onboarding-finish" ? { operation, credentials, pepper: head, databases: [] }
      : { capture: { operation, credentials, membership: [], databases: [] } }) };
  write(path, operation);
  write(f.witness, prior);
  write(f.publication, intent);
  await assert.rejects(f.start(), kind === "onboarding-finish" ? /profile-login-upgrade-registration-proof-required/u
    : /profile-login-upgrade-incomplete-personal-draft/u);
  assert.deepEqual(read(f.publication), intent);
  assert.deepEqual(read(path), operation);
  assert.deepEqual(read(f.registry), f.document);
  assert.deepEqual(read(f.witness), prior);
  assert.equal(existsSync(f.intent), false);
});

it.each(["intact", "truncated", "changed-source", "conflicting-intent", "foreign"] as const)(
  "checks the unpublished login backup on cold restart with %s evidence", async fault => {
    const f = await cold(), replace = privatePath.replacePrivateFile;
    const stage = join(dirname(f.intent), ".login-removal.stage");
    const verifier = join(f.machine, "profile-verifiers.json");
    const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((source, path) => {
      if (path === f.intent) throw new Error("synthetic backup stop");
      replace(source, path);
    });
    try {
      await assert.rejects(f.start(), /synthetic backup stop/u);
    } finally {
      stop.mockRestore();
    }
    assert.ok(existsSync(stage));
    assert.equal(existsSync(f.intent), false);
    const bytes = readFileSync(stage);
    assert.deepEqual(read(f.marker), { schemaVersion: 10 });
    assert.deepEqual(read(f.registry), f.document);
    assert.deepEqual(read(f.witness), f.prior);
    if (fault === "intact") {
      const unrelated = join(dirname(stage), ".unrelated.tmp");
      writeFileSync(unrelated, "unrelated", { mode: 0o600 });
      await f.start(true);
      const once = readFileSync(f.witness);
      await f.start(true);
      assert.deepEqual(readFileSync(f.witness), once);
      assert.deepEqual(read(f.registry), f.current);
      assert.deepEqual(read(f.marker), { schemaVersion: 11 });
      assert.equal(readFileSync(unrelated, "utf8"), "unrelated");
      for (const path of [stage, f.intent, verifier]) assert.equal(existsSync(path), false);
      return;
    }
    if (fault === "truncated") writeFileSync(stage, bytes.subarray(0, bytes.length - 1));
    if (fault === "changed-source") writeFileSync(verifier, Buffer.concat([readFileSync(verifier), Buffer.from("\n")]));
    if (fault === "conflicting-intent") writeFileSync(f.intent, bytes, { mode: 0o600 });
    if (fault === "foreign") {
      const envelope = z.strictObject({ backup: z.record(z.string(), z.unknown()), mac: z.string().regex(/^[a-f0-9]{64}$/u) }).parse(read(stage));
      write(stage, { ...envelope, mac: envelope.mac === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64) });
    }
    const snapshot = () => [stage, verifier, f.marker, f.registry, f.witness, join(f.machine, "profile-pepper"), f.intent]
      .map(path => existsSync(path) ? readFileSync(path) : undefined);
    const before = snapshot();
    await assert.rejects(f.start(), /profile-login-upgrade-(backup-changed|conflicting-journals)/u);
    await assert.rejects(f.start(), /profile-login-upgrade-(backup-changed|conflicting-journals)/u);
    assert.deepEqual(snapshot(), before);
  });
