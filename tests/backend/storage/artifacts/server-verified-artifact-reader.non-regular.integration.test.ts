import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { it } from "vitest";
import { testProcessImport } from "../../../support/compiled-process.js";

it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "promptly refuses a named pipe at an admitted artifact path",
  { timeout: 20_000 },
  async () => {
    const workspace = await mkdtemp(join(tmpdir(), "hrauto-artifact-fifo-"));
    const storageUrl = new URL("../../../../src/backend/storage/", import.meta.url);
    const childSource = `
      import assert from "node:assert/strict";
      import { execFileSync } from "node:child_process";
      import { unlink } from "node:fs/promises";
      import { join } from "node:path";
      import { RuntimeAdmission } from ${JSON.stringify(new URL("admission/admission.ts", storageUrl).href)};
      import { createContentAddressedArtifactWriter, inspectArtifactDeletionFile } from ${JSON.stringify(new URL("artifacts/content-addressed-artifact-writer.ts", storageUrl).href)};
      import {
        createServerVerifiedArtifactReader,
        VerifiedArtifactOperationalError,
      } from ${JSON.stringify(new URL("artifacts/server-verified-artifact-reader.ts", storageUrl).href)};

      const workspace = ${JSON.stringify(workspace)};
      const artifactRoot = join(workspace, "artifacts");
      const admission = RuntimeAdmission.issue.syntheticRoots(join(workspace, "state"), artifactRoot);
      const writer = createContentAddressedArtifactWriter({ admission });
      const ref = await writer.put(Uint8Array.of(1), { mediaType: "application/octet-stream" });
      const path = join(artifactRoot, ref.sha256 + ".artifact");
      const stage = await writer.stageDiagnostic(Uint8Array.of(1), { mediaType: ref.mediaType }, "ordinary");
      await unlink(path);
      execFileSync("mkfifo", ["-m", "600", path]);
      const reader = createServerVerifiedArtifactReader({ admission });
      await reader.ready;

      const deadline = setTimeout(() => {
        throw new Error("verified artifact reader did not refuse the named pipe within 2 seconds");
      }, 2_000);
      try {
        await assert.rejects(reader.verify(ref), (error) => {
          assert.ok(error instanceof VerifiedArtifactOperationalError);
          assert.equal(error.cause?.message, "verified artifact source is not a regular file");
          return true;
        });
        const refusal = { message: "artifact " + ref.sha256 + " is not a regular file" };
        await assert.rejects(writer.open(ref), refusal);
        await assert.rejects(writer.put(Uint8Array.of(1), { mediaType: ref.mediaType }), refusal);
        assert.throws(() => inspectArtifactDeletionFile(admission, ref), /artifact-deletion-file-not-regular/u);
        assert.throws(() => stage.publish(), /diagnostic-stage-not-regular/u);
        stage.dispose();
      } finally {
        clearTimeout(deadline);
        admission.release();
      }
    `;
    try {
      await promisify(execFile)(
        process.execPath,
        ["--import", testProcessImport(), "--input-type=module", "--eval", childSource],
        { timeout: 15_000, killSignal: "SIGKILL" },
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  },
);
