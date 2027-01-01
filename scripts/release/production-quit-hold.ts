import { rmdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { noSymlinkAncestry, readPrivateFile, removeExactPath, sameDirectory, statDirectory, type DirectoryIdentity } from "../../src/backend/storage/configuration/credential-safe-file.js";
import { fileChanged } from "../../src/backend/storage/file-identity.js";
import { createPrivateDirectory, fsyncPath, writePrivateStage } from "../../src/backend/storage/private-path.js";

const holdName = "release-quit-hold";
const intentName = "intent.json";
const maxBytes = 64_000;
const Hold = z.strictObject({
  schemaVersion: z.literal(1), workspace: z.string().min(1), installationId: z.uuid(),
  profileId: z.uuid(), epoch: z.number().int().positive(), runtimeGeneration: z.number().int().positive(),
  commandId: z.uuid(), requestedAt: z.iso.datetime(),
  prior: z.array(z.string().regex(/^[^/\\]+\.shutdown\.sqlite\.manifest\.json$/u)),
});
type Hold = z.infer<typeof Hold>;

export class ProductionQuitHoldError extends Error {
  constructor(reason: string, cause?: unknown) {
    super(`Release quit recovery refused. ${reason} Keep production stopped for recovery.`, { cause });
    this.name = "ProductionQuitHoldError";
  }
}

const controlAt = (workspace: string) => join(workspace, ".tracker", "control");
const readHold = (path: string) => readPrivateFile(path, { label: "lock", maxBytes });

export function assertNoQuitHold(workspace: string, installationIdAt: (workspace: string) => string) {
  const control = controlAt(workspace);
  const directory = join(control, holdName);
  try {
    const ancestry = new Map<string, DirectoryIdentity>();
    if (!noSymlinkAncestry(control, ancestry)) return;
    statDirectory(control, "release quit control", 0o700);
    if (!noSymlinkAncestry(directory, ancestry)) return;
    statDirectory(directory, "release quit hold", 0o700);
    const file = readHold(join(directory, intentName));
    if (!noSymlinkAncestry(directory, ancestry)) throw new Error("Missing release quit hold.");
    if (file === undefined) throw new ProductionQuitHoldError("The release quit hold remains but its original intent is missing.");
    const hold = Hold.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
    if (hold.workspace !== workspace || hold.installationId !== installationIdAt(workspace)) {
      throw new ProductionQuitHoldError("The outstanding release quit conflicts with the current installation.");
    }
  } catch (cause) {
    if (cause instanceof ProductionQuitHoldError) throw cause;
    throw new ProductionQuitHoldError("The release quit hold or its control path is untrusted.", cause);
  }
  throw new ProductionQuitHoldError("An outstanding release quit still requires its original authenticated reply and verified shutdown backup.");
}

function holdCustody() {
  const ancestry = new Map<string, DirectoryIdentity>();
  return (path: string, label: string) => {
    if (!noSymlinkAncestry(path, ancestry)) throw new ProductionQuitHoldError("The original release quit control or hold is missing.");
    statDirectory(path, label, 0o700);
  };
}

export function createQuitHold(hold: Hold) {
  const control = controlAt(hold.workspace), directory = join(control, holdName), path = join(directory, intentName);
  const bytes = Buffer.from(JSON.stringify(Hold.parse(hold)));
  const assertDirectory = holdCustody();
  const assertHoldDirectory = () => assertDirectory(directory, "release quit hold");
  assertDirectory(control, "release quit control");
  if (bytes.length > maxBytes) throw new ProductionQuitHoldError("The prior backup inventory exceeds the hold limit.");
  const readExact = () => {
    assertHoldDirectory();
    const file = readHold(path);
    assertHoldDirectory();
    if (file === undefined || !file.bytes.equals(bytes)) {
      throw new ProductionQuitHoldError("The original release quit hold is missing or changed.");
    }
    return file;
  };
  let original: ReturnType<typeof readExact>;
  try {
    createPrivateDirectory(directory, { mode: 0o700 });
    assertHoldDirectory();
    fsyncPath(control);
    writePrivateStage(path, bytes);
    fsyncPath(directory);
    original = readExact();
  } catch (cause) {
    throw new ProductionQuitHoldError("The release quit hold could not be created exclusively and durably.", cause);
  }
  let cleared = false;
  const assertHeld = () => {
    if (cleared) throw new ProductionQuitHoldError("The original release quit hold is already settled.");
    const current = readExact();
    if (!sameDirectory(original.identity, current.identity) || fileChanged(original.stat) !== fileChanged(current.stat)) {
      throw new ProductionQuitHoldError("The original release quit intent was changed or replaced.");
    }
  };
  return {
    assertHeld,
    clear() {
      assertHeld();
      removeExactPath(path, original.identity, false, "The release quit hold changed before clearing.");
      assertHoldDirectory();
      rmdirSync(directory);
      cleared = true;
      fsyncPath(control);
    },
  };
}
