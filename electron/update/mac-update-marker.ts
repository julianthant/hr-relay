import { lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { machineMonotonicMs, systemClock } from "../../src/rules/time/clock.js";
import { isMacUpdateStage, macBundleExecutable, type StagedMacUpdate } from "./mac-release.js";

export const MAC_UPDATE_INSTALL_WINDOW_MS = 15 * 60_000;
const MarkerSchema = z.strictObject({ token: z.uuid(), helperPid: z.int().positive(),
  startedAt: z.int().nonnegative(), monotonicStart: z.number().nonnegative(),
  update: z.strictObject({ installedBundle: z.string(), directory: z.string(), version: z.string().min(1) }) });
type Marker = z.infer<typeof MarkerSchema>;

export function macUpdateMarkerPath(userData: string): string {
  return join(userData, "mac-update-installing");
}

function readMarker(userData: string): Marker | "missing" | "invalid" {
  try {
    const marker = MarkerSchema.safeParse(JSON.parse(readFileSync(macUpdateMarkerPath(userData), "utf8")));
    return marker.success ? marker.data : "invalid";
  } catch (error) {
    if (error instanceof SyntaxError) return "invalid";
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing";
    throw error;
  }
}

function helperIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    // The helper runs as this user, so EPERM means another user has reused the PID.
    if (error instanceof Error && "code" in error && (error.code === "ESRCH" || error.code === "EPERM")) return false;
    throw error;
  }
}

function markerExpired(marker: Marker): boolean {
  const monotonicElapsed = machineMonotonicMs() - marker.monotonicStart;
  return monotonicElapsed < 0 || Math.max(monotonicElapsed, systemClock.nowMs() - marker.startedAt) >= MAC_UPDATE_INSTALL_WINDOW_MS;
}

function removeInterruptedStage(update: StagedMacUpdate, executable: string): void {
  const { directory, installedBundle } = update;
  if (!isMacUpdateStage(update) || basename(directory).toLowerCase().endsWith(".app")
    || directory !== join(dirname(installedBundle), basename(directory))) return;
  if (realpathSync(executable) !== macBundleExecutable(installedBundle)) return;
  const stage = lstatSync(directory, { throwIfNoEntry: false });
  if (stage?.isDirectory() && stage.uid === process.getuid?.() && (stage.mode & 0o077) === 0) {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Call with the Electron single-instance lock so recovery cannot race the app writing the handoff.
export function macUpdateStartup(userData: string, readinessAddress?: string, executable = process.execPath): "normal" | "trial" | "blocked" | "interrupted" {
  const marker = readMarker(userData);
  if (marker === "missing") return readinessAddress === undefined ? "normal" : "blocked";
  if (marker === "invalid" || markerExpired(marker) || !helperIsAlive(marker.helperPid)) {
    rmSync(macUpdateMarkerPath(userData), { force: true });
    if (marker !== "invalid") {
      try { removeInterruptedStage(marker.update, executable); }
      catch (error) { process.stderr.write(`Mac update stage cleanup failed: ${String(error)}\n`); }
    }
    return "interrupted";
  }
  return readinessAddress?.split(":")[1] === marker.token ? "trial" : "blocked";
}

export async function writeMacUpdateMarker(userData: string, owner: Pick<Marker, "token" | "helperPid" | "update">): Promise<void> {
  const marker = MarkerSchema.parse({ ...owner, startedAt: systemClock.nowMs(), monotonicStart: machineMonotonicMs() });
  await writeFile(macUpdateMarkerPath(userData), JSON.stringify(marker), { flag: "wx", mode: 0o600 });
}

export function requireMacUpdateMarker(userData: string, token: string): void {
  const marker = readMarker(userData);
  if (typeof marker === "string" || marker.token !== token || marker.helperPid !== process.pid || markerExpired(marker)) {
    throw new Error("The Mac installer handoff is not current.");
  }
}

export function clearMacUpdateMarker(userData: string, token: string): void {
  const marker = readMarker(userData);
  if (typeof marker !== "string" && marker.token === token) rmSync(macUpdateMarkerPath(userData), { force: true });
}
