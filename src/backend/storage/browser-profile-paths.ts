import { fileStatus } from "./file-identity.js";
import { BrowserRootHandleSchema } from "./browser-root-contract.js";
import { AbsolutePathSchema } from "../../models/config/schema.js";
import type { Clock } from "../../rules/time/clock.js";
import { dirname, resolve, sep } from "node:path";
import { BrowserSystemIdSchema, PositiveIntSchema, type BrowserSystemId } from "../../rules/identity/ids.js";
import { privatePathRejects } from "./private-path.js";

export const profileCustodyUnavailableText = "Browser profile custody is unavailable. The browser cannot open until its current profile revision is admitted.";
export class ProfileCustodyUnavailableError extends Error {
  readonly code = "browser-profile-custody-unavailable";
  constructor() {
    super(profileCustodyUnavailableText);
    this.name = "ProfileCustodyUnavailableError";
  }
}

export function workerProfileDirectory(input: Readonly<{ profileRoot: string; slotOrdinal: number; system: BrowserSystemId }>): string {
  return resolve(AbsolutePathSchema.parse(input.profileRoot), `w${String(PositiveIntSchema.parse(input.slotOrdinal))}`, BrowserSystemIdSchema.parse(input.system));
}

export function onboardingProfileDirectory(profileRoot: string, handle: number): string {
  return resolve(AbsolutePathSchema.parse(profileRoot), `r${BrowserRootHandleSchema.parse(handle).toString(36)}`);
}

export async function runNativeBrowserProbe(profileRoot: string, profileDirectory: string, probe: BrowserProfileProbeOptions): Promise<void> {
  probe.signal.throwIfAborted();
  const root = AbsolutePathSchema.parse(profileRoot), directory = AbsolutePathSchema.parse(profileDirectory);
  assertPrivateProfilePath(root, directory);
  for (const path of [root, directory]) {
    const info = fileStatus(path, true);
    if (info === undefined || !info.isDirectory()) throw new ProfileCustodyUnavailableError();
  }
  if (!profileReservations.has(directory)) throw new ProfileCustodyUnavailableError();
  await probe.probe(root, directory);
}
export const profileReservations = new Set<string>();

export function assertPrivateProfilePath(root: string, path: string): void {
  if (!path.startsWith(`${root}${sep}`)) throw new ProfileCustodyUnavailableError();
  for (let cursor = path; cursor !== dirname(cursor); cursor = dirname(cursor)) {
    const metadata = fileStatus(cursor, true);
    if (metadata !== undefined && (!metadata.isDirectory() || metadata.isSymbolicLink()
      || privatePathRejects(cursor, metadata, "private"))) throw new ProfileCustodyUnavailableError();
    if (cursor === root) return;
  }
  throw new ProfileCustodyUnavailableError();
}

export interface BrowserProfileProbeOptions {
  readonly signal: AbortSignal;
  probe(profileRoot: string, profileDirectory: string): Promise<void>;
  recoverOwned?(error: unknown, profileDirectory: string, assertCurrent: () => void): Promise<void>;
}
export type BrowserProfileProbeFactory = (input: Readonly<{
  clock: Clock; closeProofMs: number; launchTimeoutMs: number; signal: AbortSignal;
}>) => BrowserProfileProbeOptions;
