import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";

const run = promisify(execFile);
const FailureSchema = z.object({ stderr: z.string() });

/** Runs a TypeScript entry in a fresh process; an unset profile leaves the variable out. */
export function runEntry(args: string[], profile: string | undefined) {
  const env = { ...process.env };
  if (profile === undefined) delete env[RUNTIME_PROFILE_ENV]; else env[RUNTIME_PROFILE_ENV] = profile;
  return run(process.execPath, ["--conditions=development", "--import", "tsx", ...args], { env, timeout: 25_000 });
}

/** The stderr of an entry that must exit non-zero. */
export async function refusedStderr(args: string[], profile: string | undefined): Promise<string> {
  try { await runEntry(args, profile); } catch (error) { return FailureSchema.parse(error).stderr; }
  throw new Error("entry was expected to refuse and exited cleanly");
}
