import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareTestProcesses } from "./compiled-process-setup.js";
import { prepareWindowsWorkerBundle, removeWindowsWorkerBundle } from "./windows-worker-bundle.js";

let directory: string | undefined;
let bundle: string | undefined;

export async function setup(): Promise<void> {
  if (directory !== undefined) return;
  directory = mkdtempSync(join(tmpdir(), "hrt-"));
  if (process.platform !== "win32") chmodSync(directory, 0o700);
  process.env.TMPDIR = directory;
  process.env.TMP = directory;
  process.env.TEMP = directory;
  await prepareTestProcesses(directory);
  bundle = await prepareWindowsWorkerBundle();
}

export function teardown(): void {
  if (bundle !== undefined) removeWindowsWorkerBundle(bundle);
  bundle = undefined;
  if (directory === undefined || process.env.KEEP_TEST_TMP === "1") return;
  rmSync(directory, { recursive: true, force: true });
  directory = undefined;
}
