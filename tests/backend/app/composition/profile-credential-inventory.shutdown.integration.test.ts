import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { it, vi } from "vitest";
import { composeProfileClosureInventory } from "../../../../src/backend/app/composition/profile-credential-inventory.js";
import { composeSelectedProfileStorage } from "../../../../src/backend/app/composition/profile-runtime.js";
import { createContentAddressedArtifactWriter, decodeStoredArtifact } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

async function shutdownFixture() {
  const f = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  const hostFacts = { primaryDisplay: null };
  const credentials = boundProfileCredentials(f.admission);
  const context = composeSelectedProfileStorage({ machineAdmission: f.machine, admission: f.admission, credentials, clock, hostFacts });
  const inventory = composeProfileClosureInventory({ admission: f.admission, database: context.database, clock, hostFacts });
  return { f, context, inventory };
}

it("shutdown waits for evidence publication to remove its temporary hard link and refuses a lasting second link", async () => {
  const { f, context, inventory } = await shutdownFixture();
  const bytes = Buffer.from("synthetic evidence");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const path = join(f.admission.artifactRoot, `${digest}.artifact`);
  const custody = context.database.custody;
  const read = custody.readProfileResourceCustody.bind(custody);
  const spy = vi.spyOn(custody, "readProfileResourceCustody");
  let shutdown: Promise<{ error: unknown } | void> | undefined;
  try {
    const writer = createContentAddressedArtifactWriter({
      admission: f.admission,
      injectFault(step) {
        if (step !== "published") return;
        assert.equal(lstatSync(path).nlink, 2);
        const { ref } = decodeStoredArtifact(JSON.parse(readFileSync(path, "utf8")), digest);
        spy.mockImplementation(() => ({ ...read(), artifactReferences: [ref] }));
        shutdown = inventory.prepareShutdown().catch((error: unknown) => ({ error }));
        assert.equal(lstatSync(path).nlink, 2);
      },
    });
    await writer.put(bytes, { mediaType: "text/plain" });
    assert.ok(shutdown);
    assert.equal(lstatSync(path).nlink, 1);
    const refusal = await shutdown;
    if (refusal) throw refusal.error;
    const lateWriter = createContentAddressedArtifactWriter({ admission: f.admission });
    await assert.rejects(lateWriter.put(bytes, { mediaType: "text/plain" }), /artifact-writer-closed/u);
    linkSync(path, join(f.admission.artifactRoot, "second-link"));
    await assert.rejects(inventory.prepareShutdown(), (error: unknown) =>
      error instanceof Error && error.message === "profile-inventory-path-unsafe"
      && error.cause instanceof Error && error.cause.message === "profile-inventory-link-count");
  } finally {
    spy.mockRestore();
    await context.account.close();
    context.database.close();
    await f.close();
  }
});

async function checkBootLog(scenario: string) {
  const { f, context, inventory } = await shutdownFixture();
  const directory = join(f.stateRoot, "logs");
  const path = join(directory, "boot.jsonl");
  const create = () => writeFileSync(path, "synthetic", { flag: "wx", mode: 0o600 });
  const list = fs.readdirSync;
  let listings = 0;
  const spy = vi.spyOn(fs, "readdirSync").mockImplementation((...args) => {
    if (args[0] !== directory) return list(...args);
    listings++;
    if (listings === 2 && (scenario === "repeated" || scenario === "replaced")) create();
    const entries = list(...args);
    if (scenario === "hard-linked") linkSync(path, join(f.stateRoot, "second-link"));
    else if (listings === 1 || scenario === "repeated") unlinkSync(path);
    return entries;
  });
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    create();
    syncBuiltinESMExports();
    if (scenario === "removed") await inventory.prepareShutdown();
    else if (scenario === "logout") await assert.rejects(inventory.prepare(), { code: "ENOENT" });
    else if (scenario === "hard-linked") await assert.rejects(inventory.prepareShutdown(), /profile-inventory-path-unsafe/u);
    else await assert.rejects(inventory.prepareShutdown(), /profile-inventory-directory-changed/u);
    assert.equal(listings, scenario === "logout" || scenario === "hard-linked" ? 1 : 2);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
    await context.account.close();
    context.database.close();
    await f.close();
  }
}

it.each(["removed", "repeated", "replaced"])("rechecks a %s boot log during shutdown", async scenario => {
  await checkBootLog(scenario);
});

it.each(["hard-linked", "logout"])("keeps the strict boot log check for %s", async scenario => {
  await checkBootLog(scenario);
});
