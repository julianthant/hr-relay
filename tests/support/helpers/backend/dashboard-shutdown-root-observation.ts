import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const RootObservationSchema = z.strictObject({ members: z.array(z.string()), metadata: z.string() });

export function shutdownRootObservation(root: string) {
  const stat = lstatSync(root, { bigint: true });
  return { members: readdirSync(root).sort(),
    metadata: [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") };
}

export function shutdownRootChanges(before: unknown, after: ReturnType<typeof shutdownRootObservation>) {
  const prior = RootObservationSchema.parse(before);
  return { rootMembershipChanged: JSON.stringify(after.members) !== JSON.stringify(prior.members),
    rootMetadataChanged: after.metadata !== prior.metadata };
}

export function assertShutdownRootMutation(mutation: "membership" | "metadata") {
  const root = mkdtempSync(join(tmpdir(), "shutdown-root-control-"));
  try {
    const before = shutdownRootObservation(root);
    assert.deepEqual(shutdownRootChanges(before, shutdownRootObservation(root)), {
      rootMembershipChanged: false, rootMetadataChanged: false,
    });
    if (mutation === "membership") writeFileSync(join(root, "shutdown-backup.pending.json"), "synthetic historical marker");
    const modified = lstatSync(root).mtimeMs / 1_000 + 2;
    utimesSync(root, modified, modified);
    assert.deepEqual(shutdownRootChanges(before, shutdownRootObservation(root)), {
      rootMembershipChanged: mutation === "membership", rootMetadataChanged: true,
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
