import { readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { machineMonotonicMs, systemClock } from "../../src/rules/time/clock.js";

export const MAC_UPDATE_INSTALL_WINDOW_MS = 15 * 60_000;
const MarkerSchema = z.strictObject({ token: z.uuid(), helperPid: z.int().positive(),
  startedAt: z.int().nonnegative(), monotonicStart: z.number().nonnegative() });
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
    if (error instanceof Error && "code" in error && (error.code === "ESRCH" || error.code === "EPERM")) return false;
    throw error;
  }
}

function markerExpired(marker: Marker): boolean {
  const monotonicElapsed = machineMonotonicMs() - marker.monotonicStart;
  return monotonicElapsed < 0 || Math.max(monotonicElapsed, systemClock.nowMs() - marker.startedAt) >= MAC_UPDATE_INSTALL_WINDOW_MS;
}

// Call with the Electron single-instance lock so recovery cannot race the app writing the handoff.
export function macUpdateStartup(userData: string, readinessAddress?: string): "normal" | "trial" | "blocked" | "interrupted" {
  const marker = readMarker(userData);
  if (marker === "missing") return readinessAddress === undefined ? "normal" : "blocked";
  if (marker === "invalid" || markerExpired(marker) || !helperIsAlive(marker.helperPid)) {
    rmSync(macUpdateMarkerPath(userData), { force: true });
    return "interrupted";
  }
  return readinessAddress?.split(":")[1] === marker.token ? "trial" : "blocked";
}

export async function writeMacUpdateMarker(userData: string, owner: Pick<Marker, "token" | "helperPid">): Promise<void> {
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
