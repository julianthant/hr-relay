import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import { z } from "zod";
import { ChatGptCredentialError, createChatGptCredentialRepository, type ChatGptCredentialRecord } from "../../../../src/backend/storage/configuration/chatgpt-credential-repository.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { createDuoCredentialStore, DuoCredentialError } from "../../../../src/backend/storage/configuration/duo-credential-store.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { FakeKeyringEntry } from "../../../support/helpers/credential-keychain-fake.js";

it("authenticates ChatGPT frame revision metadata before returning the account record", async () => {
  const fixture = await createBoundProfileFixture();
  try {
    const repository = createChatGptCredentialRepository(fixture);
    const record: ChatGptCredentialRecord = {
      schemaVersion: 1, revision: 1, hostId: `urn:uuid:${randomUUID()}`,
      clientId: null, registration: null, session: null,
    };
    await repository.withLock(async transaction => { transaction.replace(record, null); });
    assert.deepEqual(repository.read(), record);

    const path = join(fixture.stateRoot, "credentials", "chatgpt-account.json");
    const original = readFileSync(path);
    const frame = z.looseObject({ revision: z.literal(1) }).parse(JSON.parse(original.toString("utf8")));
    const changed = Buffer.from(JSON.stringify({ ...frame, revision: 2 }));
    writeFileSync(path, changed);
    try {
      assert.throws(() => repository.read(), error =>
        error instanceof ChatGptCredentialError && error.code === "CHATGPT_CREDENTIAL_UNAVAILABLE");
      assert.deepEqual(readFileSync(path), changed);
    } finally { writeFileSync(path, original); }
    assert.deepEqual(repository.read(), record);
  } finally { await fixture.close(); }
});

it("refuses another person's frame through the Duo credential store", async () => {
  const first = await createBoundProfileFixture();
  try {
    const second = await createBoundProfileFixture();
    try {
      const store = createDuoCredentialStore(first.admission);
      const expected = store.read();
      const path = join(first.machine.stateRoot, "machine", "duo-credentials", `${first.admission.profileBinding.profileId}.json`);
      const foreignPath = join(second.machine.stateRoot, "machine", "duo-credentials", `${second.admission.profileBinding.profileId}.json`);
      const original = readFileSync(path), foreign = readFileSync(foreignPath);
      assert.notEqual(first.admission.profileBinding.profileId, second.admission.profileBinding.profileId);
      writeFileSync(path, foreign);
      try {
        assert.throws(() => store.read(), error =>
          error instanceof DuoCredentialError && error.code === "DUO_CREDENTIAL_UNAVAILABLE");
        assert.deepEqual(readFileSync(path), foreign);
        assert.deepEqual(readFileSync(foreignPath), foreign);
      } finally { writeFileSync(path, original); }
      assert.deepEqual(store.read(), expected);
    } finally { await second.close(); }
  } finally { await first.close(); }
});

it("rechecks a replaced credential head before returning protected settings", async () => {
  const fixture = await createBoundProfileFixture();
  try {
    const store = createCredentialStore(fixture);
    const expected = store.read();
    const path = join(fixture.machine.stateRoot, "machine", "credential-keys", `${fixture.admission.profileBinding.profileId}.json`);
    const staged = join(fixture.workspace, "credential-head.test");
    const original = readFileSync(path);
    const head = z.looseObject({ mac: z.string().regex(/^[a-f0-9]{64}$/u) }).parse(JSON.parse(original.toString("utf8")));
    const mac = (head.mac.startsWith("0") ? "1" : "0") + head.mac.slice(1);
    const replacement = Buffer.from(JSON.stringify({ ...head, mac }));
    writeFileSync(staged, replacement, { mode: 0o600, flag: "wx" });

    const { value: getPassword } = Object.getOwnPropertyDescriptors(FakeKeyringEntry.prototype).getPassword;
    assert.ok(getPassword);
    const custody = vi.spyOn(FakeKeyringEntry.prototype, "getPassword").mockImplementationOnce(function (this: FakeKeyringEntry) {
      renameSync(staged, path);
      return getPassword.call(this);
    });
    try {
      assert.throws(() => store.read(), { name: "CanonicalCredentialError", code: "CREDENTIAL_UNAVAILABLE" });
      assert.deepEqual(readFileSync(path), replacement);
    } finally {
      custody.mockRestore();
      writeFileSync(path, original);
    }
    assert.deepEqual(store.read(), expected);
  } finally { await fixture.close(); }
});
