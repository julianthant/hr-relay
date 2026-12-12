import { z } from "zod";
import { ProfileIdentitySchema } from "../profiles/profile-identity.js";
import { ProtectedStoreRecordSchema, type ProtectedStoreRecord } from "./protected-settings.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { EnvironmentSecretNameSchema, SecretNameSchema, type SecretName } from "./secret-names.js";
import { DataClassificationSchema } from "../../rules/redaction/redaction-policy.js";

const SecretSourceSchema = z.literal("protected-store");

export const SecretSpecSchema = z.strictObject({
  name: EnvironmentSecretNameSchema,
  source: z.literal("protected-store"),
  requiredAtBoot: z.boolean(),
  classification: DataClassificationSchema.extract(["secret", "direct-identifier"]),
});
export const SECRET_SPECS = deepFreeze(SecretSpecSchema.array().parse([
  { name: "ucpathUserId", source: "protected-store", requiredAtBoot: false, classification: "direct-identifier" },
  { name: "ucpathPassword", source: "protected-store", requiredAtBoot: false, classification: "secret" },
  { name: "sharepointOnboardingRosterUrl", source: "protected-store", requiredAtBoot: false, classification: "secret" },
]));
type SecretSpec = z.infer<typeof SecretSpecSchema>;

export const SecretAvailabilitySchema = z.discriminatedUnion("state", [
  z.strictObject({ name: SecretNameSchema, source: SecretSourceSchema, state: z.literal("present") }),
  z.strictObject({
    name: SecretNameSchema,
    source: SecretSourceSchema,
    state: z.literal("missing"),
    diagnostic: z.string().min(1),
  }),
  z.strictObject({
    name: SecretNameSchema,
    source: SecretSourceSchema,
    state: z.literal("unknown"),
    diagnostic: z.string().min(1),
  }),
]);
export type SecretAvailability = z.infer<typeof SecretAvailabilitySchema>;

export const ProtectedSecretSourceSchema = z.strictObject({
  read: z.function({ input: [], output: z.unknown() }),
});
export type ProtectedSecretSource = z.infer<typeof ProtectedSecretSourceSchema>;

export const RuntimeInputSnapshotSchema = ProtectedStoreRecordSchema.safeExtend({ profileIdentity: ProfileIdentitySchema.optional() });

export function readProtectedCredentials(source: ProtectedSecretSource): ProtectedStoreRecord {
  const { profileIdentity: _profileIdentity, ...credentials } = RuntimeInputSnapshotSchema.parse(source.read());
  return ProtectedStoreRecordSchema.parse(credentials);
}

export function readProfileIdentity(source: ProtectedSecretSource) {
  let snapshot: z.infer<typeof RuntimeInputSnapshotSchema>;
  try { snapshot = RuntimeInputSnapshotSchema.parse(source.read()); }
  catch (cause) { throw new SecretSourceError("admitted profile identity is unreadable", { cause }); }
  if (snapshot.profileIdentity === undefined) throw new SecretSourceError("admitted profile identity is unavailable");
  return snapshot.profileIdentity;
}

export class SecretMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretMissingError";
  }
}

export class SecretSourceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SecretSourceError";
  }
}

export function registeredSecretSpec(name: SecretName): SecretSpec {
  const spec = SECRET_SPECS.find((candidate) => candidate.name === name);
  if (spec === undefined) throw new SecretMissingError(`secret registry has no entry for ${name}`);
  return spec;
}

export function readProtectedStore(
  name: string,
  source: ProtectedSecretSource,
): ProtectedStoreRecord {
  try {
    return readProtectedCredentials(source);
  } catch (error) {
    throw new SecretSourceError(`${name} could not be read from protected-store`, { cause: error });
  }
}
