import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it, vi } from "vitest";
import { composeProfileClosureInventory } from "../../../../src/backend/app/composition/profile-credential-inventory.js";
import { composeSelectedProfileStorage } from "../../../../src/backend/app/composition/profile-runtime.js";
import { createContentAddressedArtifactWriter, decodeStoredArtifact } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

it("shutdown waits for evidence publication to remove its temporary hard link and refuses a lasting second link", async () => {
  const f = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  const hostFacts = { primaryDisplay: null };
  const credentials = boundProfileCredentials(f.admission);
  const context = composeSelectedProfileStorage({ machineAdmission: f.machine, admission: f.admission, credentials, clock, hostFacts });
  const inventory = composeProfileClosureInventory({ admission: f.admission, database: context.database, clock, hostFacts });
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
