import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const CaptureSchema = z.strictObject({
  name: z.string().regex(/^[\w -]+(?:\.[\w-]+)*$/u),
  kind: z.enum(["file", "worker profile", "heap read", "worker statistics", "read lanes", "trace chunk"]),
  state: z.enum(["pending", "measured", "rejected", "worker exited before sampling", "lane never started"]),
}).refine(entry => entry.state !== "worker exited before sampling" || entry.kind === "worker statistics")
  .refine(entry => entry.state !== "lane never started" || entry.kind === "read lanes");
export type Capture = z.infer<typeof CaptureSchema>;
export const CapturePacketSchema = z.strictObject({ captures: z.array(CaptureSchema).min(1), probe: z.unknown() });

export function requestCapture(captures: Capture[], name: string, kind: Capture["kind"] = "file"): Capture {
  const entry: Capture = { name, kind, state: "pending" };
  captures.push(entry);
  return entry;
}

export function saveProfile(directory: string, entry: Capture, profile: unknown): void {
  if (profile === undefined || profile === null) {
    entry.state = "rejected";
    return;
  }
  writeFileSync(join(directory, entry.name), JSON.stringify(profile), { mode: 0o600 });
  entry.state = "measured";
}

function incompleteReason({ name, kind, state }: Capture, output?: string): string | undefined {
  if (state === "worker exited before sampling" || state === "lane never started") return undefined;
  if (state === "pending" && kind === "worker profile") return "checkpoint-heap-worker-profile-pending";
  if (state !== "measured") return state;
  if (output !== undefined && (kind === "file" || kind === "worker profile")) {
    const file = statSync(join(output, name), { throwIfNoEntry: false });
    if (!file?.isFile() || !file.size) return "file missing or empty";
  }
  return undefined;
}

export function requireCaptures(captures: readonly Capture[], output?: string): void {
  const missing = captures.flatMap((entry, index) => {
    const reason = incompleteReason(entry, output);
    return reason === undefined ? [] : [`#${String(index + 1)} ${entry.name} (${reason})`];
  });
  if (missing.length) throw new Error(`checkpoint-captures-incomplete: ${missing.join(", ")}`);
}
