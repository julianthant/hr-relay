import { bindSeededWorkspace, isSeededStoreWorkspace } from "./seeded-store-binding.js";
import { renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { BACKEND_BUNDLE } from "../../src/backend/app/host/backend-entry.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { CHECKPOINT_FINISHER_ENTRY, CHECKPOINT_FINISHER_FILE, CHECKPOINT_FINISHER_PID_FILE, CheckpointFinisherSchema, checkpointLockPort } from "./dashboard-checkpoint-serve.js";

const entryPath = process.argv[1];
if (entryPath !== undefined && (BACKEND_BUNDLE ? basename(entryPath) === `${CHECKPOINT_FINISHER_ENTRY}.js` : pathToFileURL(entryPath).href === import.meta.url)) {
  const [directory, ...args] = z.tuple([z.string(), z.literal("storage"), z.literal("finish-shutdown-backup"), z.string()], z.uuid())
    .parse(process.argv.slice(2));
  const lockPort = checkpointLockPort(directory);
  writeFileSync(join(directory, CHECKPOINT_FINISHER_PID_FILE), String(process.pid), { mode: 0o600, flag: "wx" });
  process.on("exit", code => {
    const receipt = join(directory, CHECKPOINT_FINISHER_FILE), stage = `${receipt}.stage`;
    writeFileSync(stage, JSON.stringify(CheckpointFinisherSchema.parse({
      pid: process.pid, endEpochMs: systemClock.nowMs(), code })), { mode: 0o600 });
    renameSync(stage, receipt);
  });
  const { captureBuildId } = await import("../../src/backend/runtime/build-id.js");
  captureBuildId();
  const [{ disposableProfileWorkspace }, { runSecureEnvironmentBootstrap }, { RuntimeLifetimeLock }, { refuseBenchKeychainWrites }] = await Promise.all([
    import("../../src/backend/app/config/runtime-isolation.js"), import("../../src/backend/app/bootstrap/secure-env-bootstrap.js"),
    import("../../src/backend/storage/admission/lifetime-lock.js"), import("./profile-clone.js"),
  ]);
  if (isSeededStoreWorkspace(args[2])) await bindSeededWorkspace(args[2]);
  else if (disposableProfileWorkspace === undefined || disposableProfileWorkspace !== args[2]) throw new Error("checkpoint-finisher-clone-required");
  await refuseBenchKeychainWrites();
  await runSecureEnvironmentBootstrap(["cli", ...args], { acquireLifetimeLock: () => RuntimeLifetimeLock.acquire(lockPort) });
}
