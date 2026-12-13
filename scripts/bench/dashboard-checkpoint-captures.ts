import { measurement, runBench } from "./bench-result.js";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const CaptureSchema = z.strictObject({
  id: z.string().regex(/^[\w-]+(?:\.[\w-]+)*$/u),
  runId: z.uuid(),
  name: z.string().min(1),
  role: z.string().min(1),
  rssBytes: z.int().nonnegative().nullable(),
  kind: z.enum(["file", "worker profile", "heap read", "worker statistics", "read lanes", "trace chunk"]),
  state: z.enum(["pending", "measured", "rejected", "worker exited before sampling", "lane never started"]),
  data: z.unknown().optional(),
}).refine(entry => entry.state !== "worker exited before sampling" || entry.kind === "worker statistics")
  .refine(entry => entry.state !== "lane never started" || entry.kind === "read lanes");
export type Capture = z.infer<typeof CaptureSchema>;
export type Ledger = { runId: string; entries: Capture[] };
export type CaptureContext = { role: string; rssBytes: number };
export const CapturePacketSchema = z.strictObject({ captures: z.array(CaptureSchema).min(1), probe: z.unknown() });

export function createLedger(runId: string = randomUUID()): Ledger {
  return { runId, entries: [] };
}

export function isArtifact(entry: Pick<Capture, "kind">): boolean {
  return entry.kind === "file" || entry.kind === "worker profile";
}

export function requestCapture(ledger: Ledger, name: string, kind: Capture["kind"] = "file", context?: CaptureContext): Capture {
  const id = isArtifact({ kind }) ? name : `${kind.replaceAll(" ", "-")}-${randomUUID()}`;
  const entry: Capture = { id, name, kind, runId: ledger.runId, state: "pending", role: context?.role ?? name, rssBytes: context?.rssBytes ?? null };
  ledger.entries.push(entry);
  return entry;
}

export function saveProfile(directory: string, entry: Capture, profile: unknown): void {
  if (profile === undefined || profile === null) {
    entry.state = "rejected";
    return;
  }
  writeFileSync(join(directory, entry.id), JSON.stringify(profile), { mode: 0o600, flag: "wx" });
  entry.state = "measured";
}

export function readArtifact(output: string, entry: Capture): unknown {
  if (!isArtifact(entry) || entry.state !== "measured") throw new Error(`checkpoint-capture-missing: ${entry.id}`);
  return JSON.parse(readFileSync(join(output, entry.id), "utf8"));
}

function incompleteReason(entry: Capture, output?: string): string | undefined {
  const { kind, state } = entry;
  if (state === "worker exited before sampling" || state === "lane never started") return undefined;
  if (state === "pending" && kind === "worker profile") return "checkpoint-heap-worker-profile-pending";
  if (state !== "measured") return state;
  if (!isArtifact(entry)) return entry.data === undefined ? "data missing" : undefined;
  if (output !== undefined) {
    const file = statSync(join(output, entry.id), { throwIfNoEntry: false });
    if (!file?.isFile() || !file.size) return "file missing or empty";
  }
  return undefined;
}

export function requireCaptures(ledger: Ledger, output?: string): void {
  const captures = measurement((observed: Ledger) => validateCaptures(observed, output));
  runBench("checkpoint", { captures }, { captures: ledger });
}

function validateCaptures(ledger: Ledger, output?: string): void {
  const ids = new Set<string>();
  const missing = ledger.entries.flatMap(entry => {
    if (entry.runId !== ledger.runId || ids.has(entry.id)) throw new Error(`checkpoint-capture-identity-invalid: ${entry.id}`);
    ids.add(entry.id);
    const reason = incompleteReason(entry, output);
    return reason === undefined ? [] : [`${entry.name} [${entry.id}] (${reason})`];
  });
  if (missing.length) throw new Error(`checkpoint-captures-incomplete: ${missing.join(", ")}`);
}
