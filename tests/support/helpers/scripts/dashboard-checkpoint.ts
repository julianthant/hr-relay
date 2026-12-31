import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV } from "../../../../src/models/config/secrets.js";
import { captureNode } from "../owned-child.js";

const entry = fileURLToPath(new URL("../../../../scripts/bench/dashboard-checkpoint.ts", import.meta.url));
const leftovers = (root: string) => readdirSync(root).filter(name => /^relay-(?:bench-seeded|checkpoint-(?:timed|profiled))-/u.test(name));

export async function withOwnedTemp(use: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "rcit-"));
  try {
    await use(root);
    expect(leftovers(root)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export function checkpoint(root: string, args: readonly string[], snapshot?: string, onStderr?: (chunk: unknown) => void) {
  const running = captureNode(["--import", "tsx", entry, "--seeded", "--warm", "1", ...args], {
    env: { ...process.env, TMPDIR: root, [RUNTIME_PROFILE_ENV]: "development", [DISPOSABLE_PROFILE_WORKSPACE_ENV]: snapshot },
    timeoutMs: 470_000,
  });
  if (onStderr !== undefined) running.child.stderr?.on("data", onStderr);
  return running.catch((error: unknown) => {
    if (error instanceof Error && "stderr" in error && typeof error.stderr === "string") {
      const shape = args.includes("--tsx") ? "tsx" : "bundle";
      const deadline = /dashboard read lane exceeded its graceful shutdown deadline: model \(asked to close while [a-z0-9 (),-]+; at the deadline [a-z0-9 (),-]+\)/u.exec(error.stderr);
      if (deadline) process.stderr.write(`Error: seeded checkpoint ${shape} after 2000 ms grace ${deadline[0]}\n`);
      if (error.stderr.includes("RUNTIME_CUSTODY_UNCERTAIN")) process.stderr.write(`Error: seeded checkpoint ${shape} RUNTIME_CUSTODY_UNCERTAIN\n`);
    }
    throw error;
  });
}
