import { chmodSync, copyFileSync, renameSync, unlinkSync } from "node:fs";
import { z } from "zod";
import "../../../../src/backend/storage/sqlite/dashboard-background-read-worker.js";
import { defineLaneRead } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { runReadLaneWorker } from "../../../../src/backend/storage/sqlite/dashboard-read-lane-worker.js";

const held = (path: string) => `${path}.held`;
function replaceSource(path: string): void {
  renameSync(path, held(path));
  copyFileSync(held(path), path);
  chmodSync(path, 0o600);
}
export function restoreSource(path: string): void {
  unlinkSync(path);
  renameSync(held(path), path);
}

const PathArgs = z.strictObject({ path: z.string().min(1) });

export const perStatementRead = defineLaneRead(import.meta.url, "source-proof-per-statement", { lane: "navigation", priority: "interactive", args: PathArgs,
  run(context, { path }) {
    replaceSource(path);
    try {
      context.history.getMeta();
      return { refusedInside: false };
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("profile-database-open-source-changed")) throw error;
      return { refusedInside: true };
    } finally { restoreSource(path); }
  } });

export const perReadRead = defineLaneRead(import.meta.url, "source-proof-per-read", { lane: "navigation", priority: "interactive", args: PathArgs,
  sourceProof: "per-read",
  run(context, { path }) {
    replaceSource(path);
    return { schemaVersion: context.history.getMeta().schemaVersion };
  } });

export const refusedLaneRead = defineLaneRead(import.meta.url, "fixture-read-failure", { lane: "navigation", priority: "interactive",
  args: z.strictObject({ kind: z.enum(["catalog", "unknown", "schema"]) }),
  run(_context, { kind }) {
    if (kind === "schema") throw new Error("PRIVATE_LANE_DETAIL", { cause: new z.ZodError([]) });
    throw Object.assign(new Error("PRIVATE_LANE_DETAIL"), { code: kind === "catalog" ? "STORAGE_PROFILE_NEWER_VERSION" : "PRIVATE_LANE_CODE" });
  } });

export const LANE_SOURCE_PROOF_ENTRY = new URL(import.meta.url);
runReadLaneWorker();
