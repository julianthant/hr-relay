import { fsyncPath, replacePrivateFile, writePrivateStage } from "../private-path.js";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ProfileVerifierDocumentSchema } from "../../../models/profiles/profile.js";
import { encodePrivate } from "../../../rules/validation/private-equal.js";
import { type DirectoryIdentity, noSymlinkAncestry, statDirectory, sameDirectory, fileIdentityObservation, readPrivateFile, CREDENTIAL_DIRECTORY_MODE } from "./credential-safe-file.js";
import {
  createSyntheticVerifier,
  emailKey,
  emailMatch,
  lockoutDelayMs,
  passwordMatches,
  type SyntheticVerifier,
} from "./synthetic-verifier.js";


const PEPPER_BYTES = 32;
const MAX_VERIFIER_BYTES = 1_048_576;

type VerifierDocument = z.infer<typeof ProfileVerifierDocumentSchema>;
export interface PreparedProfileVerifier { readonly profileId: string; }
const preparedVerifiers = new WeakMap<PreparedProfileVerifier, { root: string; row: VerifierDocument["profiles"][number]; pepper: Buffer; pepperFile: Readonly<{ device: number | string; inode: number | string; digest: string }>; assertCurrent(): void }>();
export function verifyPreparedProfileVerifier(witness: PreparedProfileVerifier, machineRoot: string, profileId: string, expectedEmailKey: string) {
  const issued = preparedVerifiers.get(witness);
  if (issued === undefined || issued.root !== machineRoot || issued.row.profileId !== profileId || issued.row.emailKey !== expectedEmailKey) throw new Error("profile-verifier-publication-unissued");
  issued.assertCurrent(); return issued.row;
}
export function preparedProfileVerifierPepperWitness(witness: PreparedProfileVerifier, machineRoot: string, profileId: string, expectedEmailKey: string) {
  verifyPreparedProfileVerifier(witness, machineRoot, profileId, expectedEmailKey);
  const issued = preparedVerifiers.get(witness);
  if (issued === undefined) throw new Error("profile-verifier-publication-unissued");
  return Object.freeze({ ...issued.pepperFile });
}
export function assertPreparedProfileVerifierInput(witness: PreparedProfileVerifier, email: string, password: string): void {
  const issued = preparedVerifiers.get(witness);
  if (issued === undefined) throw new Error("profile-verifier-publication-unissued");
  issued.assertCurrent();
  if (emailKey(issued.pepper, email) !== issued.row.emailKey || !passwordMatches(password, issued.row)) throw new Error("profile-verifier-protected-input-mismatch");
}


type ResumeBinding = Readonly<{ installationId: string; profileId: string; epoch: number; origin: string }>;

function verifierFiles(machineRoot: string) {
  const directory = join(machineRoot, "machine");
  const pepperPath = join(directory, "profile-pepper");
  const documentPath = join(directory, "profile-verifiers.json");

  function readVerifierFile(path: string, maxBytes: number) {
    const ancestry = new Map<string, DirectoryIdentity>();
    if (!noSymlinkAncestry(directory, ancestry)) throw new Error("profile verifier directory unavailable");
    statDirectory(directory, "profile verifiers", CREDENTIAL_DIRECTORY_MODE);
    const file = readPrivateFile(path, { label: "lock", maxBytes });
    noSymlinkAncestry(directory, ancestry);
    return file;
  }

  function writeBytes(path: string, bytes: Uint8Array): void {
    const stage = join(directory, `.verifier.${randomUUID()}.tmp`);
    try {
      writePrivateStage(stage, bytes);
      replacePrivateFile(stage, path);
      fsyncPath(directory);
    } finally {
      if (existsSync(stage)) rmSync(stage);
    }
  }

  function pepper() {
    const file = readVerifierFile(pepperPath, PEPPER_BYTES);
    if (file === undefined) throw new Error("profile pepper is missing");
    if (file.bytes.length !== PEPPER_BYTES) throw new Error("profile pepper is malformed");
    return file;
  }

  function documentFile() {
    const file = readVerifierFile(documentPath, MAX_VERIFIER_BYTES);
    if (file === undefined) throw new Error("profile verifier document is missing");
    return file;
  }

  function read(): VerifierDocument {
    return ProfileVerifierDocumentSchema.parse(JSON.parse(documentFile().bytes.toString("utf8")));
  }

  function write(document: VerifierDocument): void {
    writeBytes(documentPath, encodePrivate(ProfileVerifierDocumentSchema.parse(document)));
  }

  return { pepper, documentFile, read, write, readVerifierFile, documentPath, pepperPath };
}

type VerifierFiles = ReturnType<typeof verifierFiles>;
function verifierPreparation(machineRoot: string, files: VerifierFiles) {
  const { pepper, documentFile, readVerifierFile, documentPath, pepperPath } = files;
  function prepareVerifier(profileId: string, derive: (pepper: Buffer) => SyntheticVerifier): PreparedProfileVerifier {
    const sourcePepper = pepper();
    const document = documentFile();
    const created = derive(sourcePepper.bytes);
    const current = ProfileVerifierDocumentSchema.parse(JSON.parse(document.bytes.toString("utf8")));
    if (current.profiles.some(entry => entry.profileId === profileId || entry.emailKey === created.emailKey)) throw new Error("profile verifier already exists");
    const row = ProfileVerifierDocumentSchema.shape.profiles.element.parse({ profileId, ...created, consecutiveFailures: 0 });
    const assertCurrent = () => {
      for (const [path, maxBytes, before] of [[documentPath, MAX_VERIFIER_BYTES, document], [pepperPath, PEPPER_BYTES, sourcePepper]] as const) {
        const after = readVerifierFile(path, maxBytes);
        if (after === undefined || !sameDirectory(after.identity, before.identity)
          || createHash("sha256").update(after.bytes).digest("hex") !== createHash("sha256").update(before.bytes).digest("hex")) throw new Error("profile-verifier-publication-source-changed");
      }
    };
    const witness = Object.freeze({ profileId });
    preparedVerifiers.set(witness, { root: machineRoot, row: Object.freeze(row), pepper: sourcePepper.bytes,
      pepperFile: { ...fileIdentityObservation(sourcePepper.identity, { preserveSafeNumbers: true }), digest: createHash("sha256").update(sourcePepper.bytes).digest("hex") }, assertCurrent });
    assertCurrent(); return witness;
  }

  return prepareVerifier;
}

function verifierAccess(files: VerifierFiles, prepareVerifier: ReturnType<typeof verifierPreparation>) {
  const { pepper, read, write } = files;
  return {
    ...resumeProofs(pepper),
    has(profileId: string): boolean { return read().profiles.some(row => row.profileId === profileId); },
    identify(email: string): "unknown" | { readonly profileId: string } {
      return emailMatch(read().profiles, pepper().bytes, email);
    },
    emailKeyFor(email: string): string {
      return emailKey(pepper().bytes, email);
    },
    derive(email: string, password: string): SyntheticVerifier {
      return createSyntheticVerifier(pepper().bytes, email, password);
    },
    prepare(profileId: string, email: string, password: string): PreparedProfileVerifier {
      return prepareVerifier(profileId, bytes => createSyntheticVerifier(bytes, email, password));
    },
    prepareFromRow(profileId: string, verifier: SyntheticVerifier): PreparedProfileVerifier {
      return prepareVerifier(profileId, () => verifier);
    },
    save(profileId: string, email: string, password: string): void {
      const created = createSyntheticVerifier(pepper().bytes, email, password);
      const current = read();
      if (current.profiles.some((entry) => entry.profileId === profileId || entry.emailKey === created.emailKey)) {
        throw new Error("profile verifier already exists");
      }
      write({
        schemaVersion: 1,
        profiles: [...current.profiles, {
          profileId,
          emailKey: created.emailKey,
          salt: created.salt,
          passwordVerifier: created.passwordVerifier,
          consecutiveFailures: 0,
        }],
      });
    },
  };
}

function loginChanges({ pepper, read, write }: VerifierFiles) {
  function row(profileId: string): z.infer<typeof ProfileVerifierDocumentSchema>["profiles"][number] {
    const found = read().profiles.find((entry) => entry.profileId === profileId);
    if (found === undefined) throw new Error("profile verifier is missing");
    return found;
  }

  return {
    prepareLoginChange(profileId: string, email: string, password: string, kind: "username" | "password"): { swap(): void; landed(): boolean } {
      const created = createSyntheticVerifier(pepper().bytes, email, password);

      const replacementKey = kind === "password" ? row(profileId).emailKey : created.emailKey;
      return Object.freeze({
        swap() {
          const current = read();
          if (current.profiles.some(entry => entry.profileId !== profileId && entry.emailKey === replacementKey)) throw new Error("profile verifier email is taken");
          if (!current.profiles.some(entry => entry.profileId === profileId)) throw new Error("profile verifier is missing");
          write({ schemaVersion: 1, profiles: current.profiles.map(entry => entry.profileId === profileId
            ? { profileId, emailKey: replacementKey, salt: created.salt, passwordVerifier: created.passwordVerifier, consecutiveFailures: 0 } : entry) });
        },
        landed() {
          const current = row(profileId);
          return current.emailKey === replacementKey && current.salt === created.salt && current.passwordVerifier === created.passwordVerifier;
        },
      });
    },
    passwordMatches(profileId: string, password: string): boolean {
      const current = row(profileId);
      const verifier: SyntheticVerifier = {
        emailKey: current.emailKey,
        salt: current.salt,
        passwordVerifier: current.passwordVerifier,
      };
      return passwordMatches(password, verifier);
    },
    row,
  };
}

export function createProfileVerifiers(machineRoot: string) {
  const files = verifierFiles(machineRoot);
  const { read, write } = files;
  const { row, ...changes } = loginChanges(files);
  return Object.freeze({
    ...verifierAccess(files, verifierPreparation(machineRoot, files)),
    ...changes,
    locked(profileId: string, nowMs: number): boolean {
      const until = row(profileId).lockedUntilMs;
      return until !== undefined && nowMs < until;
    },
    recordFailure(profileId: string, nowMs: number): void {
      const current = read();
      const profiles = current.profiles.map((entry) => {
        if (entry.profileId !== profileId) return entry;
        const consecutiveFailures = entry.consecutiveFailures + 1;
        const delay = lockoutDelayMs(consecutiveFailures);
        return {
          ...entry,
          consecutiveFailures,
          ...(delay > 0 ? { lockedUntilMs: nowMs + delay } : {}),
        };
      });
      write({ schemaVersion: 1, profiles });
    },
    clearFailures(profileId: string): void {
      const current = read();
      if (!current.profiles.some(entry => entry.profileId === profileId)) throw new Error("profile verifier is missing");
      write({
        schemaVersion: 1,
        profiles: current.profiles.map((entry) => entry.profileId === profileId
          ? { profileId: entry.profileId, emailKey: entry.emailKey, salt: entry.salt, passwordVerifier: entry.passwordVerifier, consecutiveFailures: 0 }
          : entry),
      });
    },
  });
}

function resumeProofs(pepper: VerifierFiles["pepper"]) {
  function resumeMac(binding: ResumeBinding, nonce: string): Buffer {
    return createHmac("sha256", pepper().bytes).update(JSON.stringify([
      "relay-profile-resume-v1", binding.installationId, binding.profileId, binding.epoch, binding.origin, nonce,
    ])).digest();
  }

  return {
    issueResumeProof(binding: ResumeBinding, verifiedPredecessor?: string): string {
      const nonce = verifiedPredecessor === undefined ? randomBytes(32).toString("hex") : verifiedPredecessor.slice(0, 64);
      return nonce + "." + resumeMac(binding, nonce).toString("hex");
    },
    verifyResumeProof(binding: ResumeBinding, proof: string | null): boolean {
      if (proof === null || proof.length !== 129 || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/u.test(proof)) return false;
      return timingSafeEqual(resumeMac(binding, proof.slice(0, 64)), Buffer.from(proof.slice(65), "hex"));
    },
  };
}
