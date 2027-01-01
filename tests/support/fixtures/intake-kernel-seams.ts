import type { RunConfigIdentity } from "../../../src/backend/runs/commands/start-command.js";

export const UNSTORED_CONFIG_IDENTITY: RunConfigIdentity = Object.freeze({
  configFingerprint: "e".repeat(64),
  configSnapshotId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
});
