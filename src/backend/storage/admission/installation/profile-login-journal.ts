import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { fsyncPath, replacePrivateFile, writePrivateStage } from "../../private-path.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import { completedControlUpgradeArchiveIdentity } from "./control-upgrade-archive.js";

type JournalPaths = Readonly<{
  control: string;
  stage: string;
  intent: string;
  ports: Readonly<{ fail: (reason: string) => never; privateDirectory: (path: string) => void }>;
}>;
type VerifierPaths = Readonly<{ machine: string; ports: JournalPaths["ports"] }>;
export function pinLoginJournal({ intent, ports }: JournalPaths): () => void {
  const journal = lstatSync(intent, { bigint: true });
  return () => {
    const observed = lstatSync(intent, { bigint: true });
    if (observed.dev !== journal.dev || observed.ino !== journal.ino || observed.ctimeNs !== journal.ctimeNs
      || observed.mtimeNs !== journal.mtimeNs || observed.size !== journal.size) ports.fail("profile-login-upgrade-backup-changed");
  };
}

export function readLoginJournal<T>(path: string, schema: z.ZodType<T>,
  { readStrict, fail }: Readonly<{ readStrict: <Value>(path: string, schema: z.ZodType<Value>) => Value; fail: (reason: string) => never }>): T {
  try { return readStrict(path, schema); }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) fail("profile-login-upgrade-backup-changed");
    throw error;
  }
}

export function readLoginSealKey(path: string, fail: JournalPaths["ports"]["fail"]): Buffer {
  const file = readPrivateFile(path, { label: "lock", maxBytes: 32 });
  if (file?.bytes.length !== 32) return fail("profile-authority-seal-key-invalid");
  return file.bytes;
}

export function observeLoginSeal<T>({ seal, pepper, ports }: Readonly<{ seal: string; pepper: string;
  ports: Pick<JournalPaths["ports"], "fail"> & { controlUpgradeFile(path: string): T } }>) {
  const moved = !!lstatMaybe(seal);
  if (moved === !!lstatMaybe(pepper)) ports.fail("profile-login-upgrade-key-ambiguous");
  const path = moved ? seal : pepper, file = ports.controlUpgradeFile(path);
  const key = readLoginSealKey(path, ports.fail);
  if (canonicalJsonStringify(file) !== canonicalJsonStringify(ports.controlUpgradeFile(path))) ports.fail("profile-login-upgrade-backup-changed");
  return { path, file, moved, key };
}

export function observeLoginArchive({ control, ports }: Pick<JournalPaths, "control" | "ports">, installationId: string, excludedProfileId?: string): string {
  const active = join(control, "profile-control-upgrade.json");
  const assertInactive = () => {
    if (lstatMaybe(active)) ports.fail("profile-login-upgrade-pending-unsupported");
  };
  assertInactive();
  const identity = completedControlUpgradeArchiveIdentity(control, installationId, excludedProfileId);
  assertInactive();
  return identity;
}

export function assertLoginArchiveCurrent(paths: VerifierPaths & Pick<JournalPaths, "control">,
  { installationId, archiveIdentity }: Readonly<{ installationId: string; archiveIdentity: string }>, assertCustody: () => void): void {
  assertCustody();
  assertNoRetainedVerifierStage(paths);
  if (observeLoginArchive(paths, installationId) !== archiveIdentity) paths.ports.fail("profile-login-upgrade-archive-changed");
}

export function assertNoRetainedVerifierStage({ machine, ports }: VerifierPaths): void {
  assertNoSymlinkComponents(machine);
  ports.privateDirectory(machine);
  for (const name of readdirSync(machine)) {
    if (!name.startsWith(".verifier.")) continue;
    if (/^\.verifier\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u.test(name)) {
      ports.fail("profile-login-upgrade-retained-verifier-stage");
    }
    ports.fail("profile-login-upgrade-retained-verifier-stage:malformed-name");
  }
}

export function publishLoginJournal(paths: JournalPaths, intent: unknown, assertStopped: () => void): void {
  const { fail, privateDirectory } = paths.ports;
  privateDirectory(paths.control);
  const bytes = Buffer.from(canonicalJsonStringify(intent));
  if (!lstatMaybe(paths.stage)) writePrivateStage(paths.stage, bytes);
  const assertStage = () => {
    const staged = readPrivateFile(paths.stage, { label: "lock", maxBytes: bytes.length });
    if (!staged?.bytes.equals(bytes) || lstatMaybe(paths.intent)) fail("profile-login-upgrade-backup-changed");
  };
  assertStage();
  fsyncPath(paths.stage);
  assertStopped();
  assertStage();
  replacePrivateFile(paths.stage, paths.intent);
  fsyncPath(paths.control);
}
