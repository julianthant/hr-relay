import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { it, vi } from "vitest";
import { composeWorkerArtifactProjector } from "../../../../../src/backend/app/composition/worker/artifact-output.js";
import { closeArtifactWrites, createContentAddressedArtifactWriter } from "../../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { NamedFileArtifactOutputSchema } from "../../../../../src/models/artifacts/artifacts.js";
import { ArtifactOutboxStorageRecordSchema } from "../../../../../src/models/artifacts/generated-artifact.js";
import { foundationFixture } from "../../../../support/helpers/database-foundation/fixtures.js";

it("worker shutdown waits for the named output staging link and outbox settlement", async () => {
  const f = await foundationFixture();
  const { admission } = f.profile;
  const link = fs.link;
  const spy = vi.spyOn(fs, "link");
  try {
    const artifacts = createContentAddressedArtifactWriter({ admission });
    await artifacts.ready;
    const artifact = await artifacts.put(Buffer.from("synthetic output"), { mediaType: "application/zip" });
    const fileName = `${randomUUID()}.zip`, sourceRunId = f.run.envelope.runId;
    const row = ArtifactOutboxStorageRecordSchema.parse({
      outboxId: randomUUID(), artifactId: randomUUID(), projectionId: "batch-archive", stableKeyFingerprint: "a".repeat(64),
      keyValues: [{ field: "archive.fileName", value: fileName }], sinkId: `documents-file-${sourceRunId}`, sourceRunId,
      sourceNodeId: "searching", state: "pending", createdAt: f.clock.now().toISOString(),
      payload: { schemaHash: "b".repeat(64), value: NamedFileArtifactOutputSchema.parse({ artifact, fileName }) },
    });
    f.db.authority.artifactOutbox.insert(row);
    const path = join(f.snapshot.config.paths.onboardingDocsDir, fileName);
    let shutdown: Promise<unknown> | undefined;
    spy.mockImplementation(async (stage, destination) => {
      await link(stage, destination);
      if (destination !== path) return;
      assert.equal(statSync(path).nlink, 2);
      shutdown = closeArtifactWrites(admission).then(() => ({
        links: statSync(path).nlink, state: f.db.authority.artifactOutbox.get(row.outboxId)?.state,
      }));
    });
    syncBuiltinESMExports();
    const projector = composeWorkerArtifactProjector({ admission, database: f.db, artifacts, clock: f.clock });
    assert.deepEqual(await projector.projectOutbox([row.outboxId]), { projected: 1 });
    assert.ok(shutdown);
    assert.deepEqual(await shutdown, { links: 1, state: "projected" });
    await assert.rejects(projector.projectOutbox([row.outboxId]), /artifact-writer-closed/u);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
    await f.dispose();
  }
});
