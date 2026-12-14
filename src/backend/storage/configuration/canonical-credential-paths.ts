import { FileIdentitySchema } from "../../../models/storage/file-identity.js";
import { dirname, join } from "node:path";
import { z } from "zod";
import { credentialHeadStateOf, type CredentialHeadInconsistency, type CredentialHeadRefusal, type CredentialOperationFile } from "../../../rules/storage/credential-head.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { CredentialKind, Digest, Binding, ActiveHead, ErasedHeadBody, ErasedHead, CanonicalCredentialHeadSchema, type Head, type CanonicalCredentialHead } from "./canonical-credential-format.js";
import { CanonicalCredentialError, CredentialMaintenanceHold } from "./canonical-credential-errors.js";

export const kinds = CredentialKind.options;
export const PriorFile = z.discriminatedUnion("state", [z.strictObject({ state: z.literal("absent") }),
  FileIdentitySchema.extend({ state: z.literal("present"), digest: Digest })]);
const PlannedFile = z.strictObject({ kind: CredentialKind, digest: Digest, prior: PriorFile,
  bytes: z.string().max(34 * 1024 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/u) });
export const CreateOperation = Binding.extend({ schemaVersion: z.literal(1), kind: z.literal("create"), operationId: z.uuid(),
  head: ActiveHead, priorHead: PriorFile, files: z.array(PlannedFile).length(3) });

const EraseFile = FileIdentitySchema.extend({ kind: CredentialKind, digest: Digest });
export const ErasePlan = Binding.extend({ schemaVersion: z.literal(1), kind: z.literal("erase"), operationId: z.uuid(),
  priorHead: ActiveHead, priorHeadFile: EraseFile.omit({ kind: true }), head: ErasedHeadBody, files: z.array(EraseFile).length(3) });
export const EraseOperation = ErasePlan.extend({ head: ErasedHead });
export const CanonicalCredentialOperationSchema = z.discriminatedUnion("kind", [CreateOperation, EraseOperation]);

export function headRefusal(code: CredentialHeadRefusal): CanonicalCredentialError | CredentialMaintenanceHold {
  return code === "CREDENTIAL_CONVERSION_REQUIRED" || code === "CREDENTIAL_ABANDONED_SIGNUP_HELD" ? new CredentialMaintenanceHold(code) : new CanonicalCredentialError(code);
}
export function canonicalCredentialHeadReading(head: CanonicalCredentialHead | "absent" | "unparseable", operation: CredentialOperationFile):
  Readonly<{ state: "active"; head: Head }> | Readonly<{ state: "erased"; head: z.infer<typeof ErasedHead> }>
  | Readonly<{ state: "absent" | "creating" | "erasing" }> | CredentialHeadInconsistency {
  const state = credentialHeadStateOf(head, operation);
  if (typeof state !== "string") return state;
  if (state !== "active" && state !== "erased") return { state };
  if (typeof head === "string" || head.state !== state) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  return head.state === "active" ? { state: "active", head } : { state: "erased", head };
}
export function activeHeadOf(value: unknown, operation: CredentialOperationFile): Head {
  const parsed = CanonicalCredentialHeadSchema.safeParse(value), reading = canonicalCredentialHeadReading(parsed.success ? parsed.data : "unparseable", operation);
  if ("head" in reading && reading.state === "active") return reading.head;
  throw ActiveHead.safeParse(value).error ?? new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
}

export function canonicalPaths(admission: RuntimeAdmission) {
  const binding = admission.profileBinding, context = admission.readInstallationContext();
  if (context === undefined || context.locator.installationId !== binding.installationId
    || admission.stateRoot !== join(context.locator.stateRoot, "profiles", binding.profileId)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  return fixedCanonicalPaths(context.locator.stateRoot, admission.stateRoot, binding);
}
export function fixedCanonicalPaths(machineRoot: string, profileRoot: string, binding: z.infer<typeof Binding>) {
  const machine = join(machineRoot, "machine"), directory = join(machine, "credential-keys"), operations = join(machine, "credential-operations");
  return { binding, machine, directory, operations, headPath: join(directory, `${binding.profileId}.json`),
    operationPath: join(operations, `${binding.profileId}.json`),
    records: { protected: join(profileRoot, "credentials", "protected.json"),
      duo: join(machine, "duo-credentials", `${binding.profileId}.json`), chatgpt: join(profileRoot, "credentials", "chatgpt-account.json") } };
}

type ReenrolTarget = "head" | "duo";
export const PLATFORM_DUO_MIGRATION_OWNER = "00000000-0000-4000-8000-0000000000d0";
export function reenrolStagePath(paths: ReturnType<typeof canonicalPaths>, owner: string, target: ReenrolTarget): string {
  return join(target === "head" ? paths.directory : dirname(paths.records.duo), `.${paths.binding.profileId}.${z.uuid().parse(owner)}.reenrol-${target}.canonical.tmp`);
}
export function reenrolStageOwner(paths: ReturnType<typeof canonicalPaths>, directory: string, name: string): string | undefined {
  const match = /^\.([0-9a-f-]{36})\.([0-9a-f-]{36})\.reenrol-(head|duo)\.canonical\.tmp$/u.exec(name);
  if (match?.[1] !== paths.binding.profileId || match[2] === undefined || !z.uuid().safeParse(match[2]).success) return undefined;
  return directory === (match[3] === "head" ? paths.directory : dirname(paths.records.duo)) ? match[2] : undefined;
}
