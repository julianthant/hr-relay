import { assertLoginMembership, registryWithoutLogin, ProfileVerifierDocumentSchema, StoppedRegistryV5Schema } from "../stopped-login-formats.js";
import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { CatalogedError } from "../../../models/failures/cataloged-error.js";
import { readUnresolvedRestoreWrites } from "../sqlite/restore-write-fences.js";
import { withReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { z } from "zod";
import { advanceProfileRegistryDocument, ProfileRegistryDocumentSchema } from "../../../models/profiles/profile.js";
import { credentialHeadStateOf } from "../../../rules/storage/credential-head.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { BrowserRootsSchema, StoppedBrowserRootsV1Schema, StoppedBrowserRootsV2Schema } from "../browser-root-contract.js";
import { CanonicalCredentialHeadSchema } from "../configuration/canonical-credential-store.js";
import { credentialKeyCustody } from "../configuration/credential-key-custody.js";
import { noSymlinkAncestry, numericFileIdentity, readPrivateFile, removeExactPath } from "../configuration/credential-safe-file.js";
import { fsyncPath, privatePathRejects, replacePrivateFile, writePrivateStage } from "../private-path.js";
import { FixedLayoutEntrySchema, fixedLayoutEntries } from "./fixed-layout.js";
import { proveProfileRootsUnused } from "./process-closure.js";

export class AccountDeletionRefusedError extends Error {
  readonly code = "PROFILE_ACCOUNT_DELETION_REFUSED";
  constructor(cause: unknown) { super(ERROR_CATALOG.PROFILE_ACCOUNT_DELETION_REFUSED.text, { cause }); this.name = "AccountDeletionRefusedError"; }
}
export class AccountDeletionIntentUnresolvedError extends CatalogedError<"PROFILE_ACCOUNT_DELETION_REFUSED"> {
  override readonly name = "AccountDeletionIntentUnresolvedError";
  constructor() {
    super("PROFILE_ACCOUNT_DELETION_REFUSED", { disposition: "refused", retryable: false, wireText: "catalog" }, "account-deletion-intent-unresolved");
  }
}
export type AccountDeletionAttempt = Readonly<{ operationId: string; release(): void }>;
export const AccountDeletionIntentSchema = z.strictObject({
  schemaVersion: z.literal(1), phase: z.literal("intent"), installationId: z.uuid(), operationId: z.uuid(), profileId: z.uuid(),
  confirmedEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 2),
});
export const accountDeletionIntentMaxBytes = 1_048_576;
export function assertAccountDeletionIntentResolved(path: string): void {
  const size = lstatSync(path, { throwIfNoEntry: false })?.size;
  if (size === undefined || size > accountDeletionIntentMaxBytes) return;
  const source = readPrivateFile(path, { label: "lock", maxBytes: accountDeletionIntentMaxBytes });
  if (source === undefined) throw new Error("account-deletion-journal-changed");
  if (AccountDeletionIntentSchema.safeParse(decode(source.bytes)).success) throw new AccountDeletionIntentUnresolvedError();
}
const FileSchema = z.strictObject({ device: z.number().int().nonnegative(), inode: z.number().int().nonnegative(), digest: z.string().regex(/^[a-f0-9]{64}$/u) });
const RelativePath = z.string().min(1).refine(path => !path.includes("\\") && path.split("/").every(part => part !== "" && part !== "." && part !== ".."));
export const AccountDeletionSchema = z.strictObject({
  schemaVersion: z.literal(1), installationId: z.uuid(), operationId: z.uuid(), profileId: z.uuid(),
  priorDocument: ProfileRegistryDocumentSchema, document: ProfileRegistryDocumentSchema,
  priorBrowsers: BrowserRootsSchema, browsers: BrowserRootsSchema,
  head: CanonicalCredentialHeadSchema, headFile: FileSchema, duoFile: FileSchema,
  roots: z.array(z.strictObject({ path: RelativePath, entries: z.array(FixedLayoutEntrySchema) })),
  cursor: z.number().int().nonnegative(), credentialCursor: z.number().int().min(0).max(2), pending: z.boolean(),
});
const StoppedAccountDeletionSchema = z.union([AccountDeletionSchema, AccountDeletionSchema.extend({
  priorBrowsers: StoppedBrowserRootsV1Schema, browsers: StoppedBrowserRootsV1Schema,
})]);
const LoginDeletion = AccountDeletionSchema.extend({
  priorDocument: StoppedRegistryV5Schema, document: StoppedRegistryV5Schema,
  priorVerifiers: ProfileVerifierDocumentSchema, verifiers: ProfileVerifierDocumentSchema,
});
const LoginDeletionSchema = z.union([LoginDeletion,
  LoginDeletion.extend({ priorBrowsers: StoppedBrowserRootsV1Schema, browsers: StoppedBrowserRootsV1Schema }),
  LoginDeletion.extend({ priorBrowsers: StoppedBrowserRootsV2Schema, browsers: StoppedBrowserRootsV2Schema })]);
type AccountDeletion = z.infer<typeof AccountDeletionSchema>;
type Location = Readonly<{ stateRoot: string; installationId: string }>;
const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);
function read(path: string) {
  const file = readPrivateFile(path, { label: "managed data", maxBytes: 100 * 1024 * 1024 });
  if (file === undefined) throw new Error("account-deletion-source-missing");
  return file;
}
function decode(bytes: Uint8Array): unknown { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
function json(path: string): unknown { return decode(read(path).bytes); }
function witness(file: ReturnType<typeof read>) { return { ...numericFileIdentity(file.identity), digest: createHash("sha256").update(file.bytes).digest("hex") }; }
function write(path: string, value: unknown): void {
  const stage = `${path}.account-deletion.tmp`, bytes = Buffer.from(canonicalJsonStringify(value));
  if (lstatSync(stage, { throwIfNoEntry: false }) === undefined) writePrivateStage(stage, bytes);
  else if (!read(stage).bytes.equals(bytes)) throw new Error("account-deletion-stage-changed");
  else fsyncPath(stage);
  replacePrivateFile(stage, path); fsyncPath(dirname(path));
}
function paths(location: Location, profileId: string) {
  const machine = join(location.stateRoot, "machine");
  return { registry: join(machine, "profiles.json"), browsers: join(machine, "browser-roots.json"),
    head: join(machine, "credential-keys", `${profileId}.json`),
    operation: join(machine, "credential-operations", `${profileId}.json`),
    duo: join(machine, "duo-credentials", `${profileId}.json`) };
}
export function assertAccountDeletionRetainedBackups(control: string, location: Location, profileId: string): void {
  const members = (directory: string) => {
    const info = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (info === undefined) return [];
    if (!info.isDirectory() || !noSymlinkAncestry(directory, new Map()) || privatePathRejects(directory, info, "directory-0700"))
      throw new Error("account-deletion-retained-installation-backup");
    return readdirSync(directory);
  };
  if (members(join(control, "profile-control-upgrades")).some(name => name.includes(profileId)))
    throw new Error("account-deletion-retained-installation-backup");
  const directory = join(control, "browser-root-upgrades");
  for (const name of members(directory)) {
    if (!name.endsWith(".before.json") || !z.uuid().safeParse(name.slice(0, -".before.json".length)).success)
      throw new Error("account-deletion-retained-installation-backup");
    const document = z.union([StoppedBrowserRootsV1Schema, StoppedBrowserRootsV2Schema]).parse(json(join(directory, name)));
    if (document.installationId !== location.installationId || document.roots.some(row => row.profileId === profileId))
      throw new Error("account-deletion-retained-installation-backup");
  }
}
function assertDeletionOwner(document: DeletionPlan["priorDocument"], profileId: string) {
  const rows = document.profiles.filter(row => row.profileId === profileId);
  if (rows.length !== 1 || rows[0]?.lifecycle !== "ready") throw new Error("account-deletion-session-changed");
}
export function captureAccountDeletion(location: Location, document: z.infer<typeof ProfileRegistryDocumentSchema>, profileId: string,
  { epoch, operationId = randomUUID() }: Readonly<{ epoch: number; operationId?: string }>): AccountDeletion {
  assertDeletionOwner(document, profileId);
  const files = paths(location, profileId);
  if (document.activeProfileId !== null || document.sessionGeneration !== epoch) throw new Error("account-deletion-session-changed");
  assertMaintenanceCustodyAvailable("account-deletion");
  const priorBrowsers = BrowserRootsSchema.parse(json(files.browsers));
  if (priorBrowsers.installationId !== location.installationId || priorBrowsers.roots.some(root => root.profileId === profileId && (root.launch.state !== "closed" || root.native !== undefined))) throw new Error("account-deletion-browser-closure-unproved");
  const headFile = read(files.head);
  const head = CanonicalCredentialHeadSchema.parse(decode(headFile.bytes));
  if (credentialHeadStateOf(head, "unread") !== "active" || head.installationId !== location.installationId || head.profileId !== profileId || head.key.installationId !== location.installationId || head.key.profileId !== profileId) throw new Error("account-deletion-credentials-changed");
  credentialKeyCustody.read(head.key);
  const roots = [`profiles/${profileId}`, ...priorBrowsers.roots.filter(root => root.profileId === profileId && root.owner.kind === "signup")
    .map(root => root.directory).filter(path => lstatSync(join(location.stateRoot, path), { throwIfNoEntry: false }) !== undefined)];
  proveProfileRootsUnused(roots.map(path => join(location.stateRoot, path)));
  if (withReadonlyAuthoritySnapshot(join(location.stateRoot, "profiles", profileId, "state.db"), readUnresolvedRestoreWrites).length !== 0) throw new Error("account-deletion-unresolved-write");
  return AccountDeletionSchema.parse({ schemaVersion: 1, installationId: location.installationId, operationId, profileId,
    priorDocument: document, document: advanceProfileRegistryDocument(document, { profiles: document.profiles.filter(row => row.profileId !== profileId), sessionGeneration: epoch + 1 }),
    priorBrowsers, browsers: { ...priorBrowsers, revision: priorBrowsers.revision + 1, roots: priorBrowsers.roots.filter(root => root.profileId !== profileId) },
    head, headFile: witness(headFile), duoFile: witness(read(files.duo)),
    roots: roots.map(path => ({ path, entries: fixedLayoutEntries(join(location.stateRoot, path)) })), cursor: 0, credentialCursor: 0, pending: false });
}
export function publishAccountDeletion(path: string, plan: AccountDeletion): void {
  assertMaintenanceCustodyAvailable("account-deletion");
  const bytes = Buffer.from(canonicalJsonStringify(AccountDeletionSchema.parse(plan)));
  if (bytes.byteLength > 100 * 1024 * 1024) throw new Error("account-deletion-plan-too-large");
  writePrivateStage(path, bytes); fsyncPath(dirname(path));
}
type DeletionPlan = z.infer<typeof StoppedAccountDeletionSchema> | z.infer<typeof LoginDeletionSchema>;
function deletionEntries(location: Location, plan: DeletionPlan, profileRoot: string) {
  const expectedRoots = [profileRoot, ...plan.priorBrowsers.roots.filter(root => root.profileId === plan.profileId && root.owner.kind === "signup").map(root => root.directory)];
  validateDeletionPlan(location, plan);
  if (plan.roots[0]?.path !== profileRoot || new Set(plan.roots.map(root => root.path)).size !== plan.roots.length
    || plan.roots.some(root => !expectedRoots.includes(root.path) || root.entries.filter(entry => entry.path === "" && entry.kind === "directory").length !== 1
      || new Set(root.entries.map(entry => entry.path)).size !== root.entries.length)) throw new Error("account-deletion-plan-invalid");
  if (expectedRoots.some(path => !plan.roots.some(root => root.path === path) && lstatSync(join(location.stateRoot, path), { throwIfNoEntry: false })))
    throw new Error("account-deletion-membership-changed");
  const entries = plan.roots.flatMap(root => root.entries.map(entry => ({ ...entry, path: entry.path === "" ? root.path : `${root.path}/${entry.path}` })))
    .sort((left, right) => right.path.split("/").length - left.path.split("/").length || left.path.localeCompare(right.path));
  if (plan.cursor > entries.length || plan.cursor < entries.length && plan.credentialCursor !== 0 || plan.credentialCursor === 2 && plan.pending) throw new Error("account-deletion-cursor-invalid");
  return entries;
}
function checkMembership(location: Location, plan: DeletionPlan, entries: ReturnType<typeof deletionEntries>) {
  for (const root of plan.roots) {
    if (lstatSync(join(location.stateRoot, root.path), { throwIfNoEntry: false }) !== undefined) checkRootEntries(location, plan, entries, root.path);
    else if (entries.findIndex(entry => entry.path === root.path) >= plan.cursor + Number(plan.pending)) throw new Error("account-deletion-membership-changed");
  }
  for (let index = plan.cursor + Number(plan.pending); index < entries.length; index++) {
    const entry = entries[index];
    if (entry === undefined || lstatSync(join(location.stateRoot, entry.path), { throwIfNoEntry: false }) === undefined) throw new Error("account-deletion-member-missing");
  }
}
function checkRootEntries(location: Location, plan: DeletionPlan, entries: ReturnType<typeof deletionEntries>, rootPath: string) {
  for (const entry of fixedLayoutEntries(join(location.stateRoot, rootPath))) {
    const path = entry.path === "" ? rootPath : `${rootPath}/${entry.path}`, index = entries.findIndex(prior => prior.path === path), prior = entries[index];
    if (prior === undefined || index < plan.cursor || prior.kind !== entry.kind || prior.device !== entry.device || prior.inode !== entry.inode || prior.mode !== entry.mode
      || prior.kind === "file" && entry.kind === "file" && (prior.digest !== entry.digest || prior.size !== entry.size)) throw new Error("account-deletion-membership-changed");
  }
}
type DeletionRegistry = Readonly<{
  validate(prior: DeletionPlan["priorDocument"], next: DeletionPlan["document"]): void;
  publish(): void;
}>;
function publishDeletionControl(path: string, value: unknown, current: () => void): void {
  current();
  if (same(json(path), value)) fsyncPath(dirname(path));
  else write(path, value);
}
function readDeletionPlan(journal: string, stopped: boolean | "login"): DeletionPlan {
  if (stopped !== "login") return stopped ? StoppedAccountDeletionSchema.parse(json(journal)) : AccountDeletionSchema.parse(json(journal));
  const result = LoginDeletionSchema.safeParse(json(journal));
  if (result.success) return result.data;
  throw new Error("account-deletion-plan-invalid");
}
export function resumeAccountDeletion(location: Location, journal: string, assertHeld: () => void,
  { registry, stoppedForward = false }: Readonly<{ registry: DeletionRegistry; stoppedForward?: boolean | "login" }>): void {
  assertHeld();
  assertMaintenanceCustodyAvailable("account-deletion");
  let plan = readDeletionPlan(journal, stoppedForward);
  const files = paths(location, plan.profileId), profileRoot = `profiles/${plan.profileId}`;
  const entries = deletionEntries(location, plan, profileRoot);
  const credentials = [[files.duo, plan.duoFile], [files.head, plan.headFile]] as const;
  const current = () => {
    assertHeld();
    if (!same(json(journal), plan)) throw new Error("account-deletion-journal-changed");
    registry.validate(plan.priorDocument, plan.document);
    checkDeletionControls(files, plan);
    checkDeletionStage(journal, plan, entries.length);
    checkCredentials(plan, files.operation, credentials, entries.length);
    checkMembership(location, plan, entries);
  };
  assertAccountDeletionRetainedBackups(dirname(journal), location, plan.profileId);
  current();
  proveProfileRootsUnused(plan.roots.map(root => join(location.stateRoot, root.path)));
  fsyncPath(journal);
  fsyncPath(dirname(journal));
  current();
  settleDeletionKey(plan);
  while (plan.cursor < entries.length) {
    if (!plan.pending) { plan = { ...plan, pending: true }; write(journal, plan); }
    current();
    const entry = entries[plan.cursor]; if (entry === undefined) throw new Error("account-deletion-cursor-invalid");
    const path = join(location.stateRoot, entry.path);
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
      if (entry.kind === "directory") rmdirSync(path); else removeExactPath(path, entry, false, "account-deletion-member-changed");
    }
    fsyncPath(dirname(path));
    plan = { ...plan, cursor: plan.cursor + 1, pending: false }; write(journal, plan);
  }
  while (plan.credentialCursor < credentials.length) {
    if (!plan.pending) { plan = { ...plan, pending: true }; write(journal, plan); }
    current();
    const credential = credentials[plan.credentialCursor]; if (credential === undefined) throw new Error("account-deletion-cursor-invalid");
    const [path, expected] = credential;
    removeExactPath(path, expected, true, "account-deletion-credential-changed"); fsyncPath(dirname(path));
    plan = { ...plan, credentialCursor: plan.credentialCursor + 1, pending: false }; write(journal, plan);
  }
  if ("verifiers" in plan) publishDeletionControl(join(location.stateRoot, "machine", "profile-verifiers.json"), plan.verifiers, current);
  publishDeletionControl(files.browsers, plan.browsers, current);
  publishDeletionControl(files.registry, plan.document, current);
  current(); registry.publish();
  current(); unlinkSync(journal); fsyncPath(dirname(journal));
}
function settleDeletionKey(plan: DeletionPlan) {
  if (plan.cursor !== 0 || plan.pending || plan.credentialCursor !== 0) {
    const { installationId, profileId, keyId } = plan.head.key;
    credentialKeyCustody.assertAbsent({ installationId, profileId, keyId });
  } else credentialKeyCustody.delete(plan.head.key);
}
function checkDeletionStage(journal: string, plan: DeletionPlan, total: number) {
  const stage = journal + ".account-deletion.tmp";
  if (!lstatSync(stage, { throwIfNoEntry: false })) return;
  const advance = plan.cursor < total ? { cursor: plan.cursor + 1 } : { credentialCursor: plan.credentialCursor + 1 };
  const next = plan.pending ? { ...plan, ...advance, pending: false } : { ...plan, pending: true };
  if (plan.credentialCursor === 2 || !read(stage).bytes.equals(Buffer.from(canonicalJsonStringify(next)))) throw new Error("account-deletion-stage-changed");
}
function checkDeletionControls(files: ReturnType<typeof paths>, plan: DeletionPlan) {
  const steps: [string, unknown, unknown][] = [[files.browsers, plan.priorBrowsers, plan.browsers], [files.registry, plan.priorDocument, plan.document]];
  if ("verifiers" in plan) steps.unshift([join(dirname(files.registry), "profile-verifiers.json"), plan.priorVerifiers, plan.verifiers]);
  let pending = plan.credentialCursor !== 2;
  for (const [path, prior, next] of steps) {
    const observed = json(path);
    const before = same(observed, prior);
    if (!before && (pending || !same(observed, next))) throw new Error("account-deletion-control-changed");
    const stage = path + ".account-deletion.tmp";
    if (lstatSync(stage, { throwIfNoEntry: false }) && (pending || !before || !read(stage).bytes.equals(Buffer.from(canonicalJsonStringify(next)))))
      throw new Error("account-deletion-stage-changed");
    if (before) pending = true;
  }
}
function deletedDocument(plan: DeletionPlan) {
  const sessionGeneration = plan.priorDocument.sessionGeneration + 1;
  if ("verifiers" in plan) {
    const { priorDocument: before, priorVerifiers, profileId } = plan;
    registryWithoutLogin(before);
    assertLoginMembership(plan.document, plan.verifiers);
    if (before.profiles.some(row => row.profileId === profileId && (row.registration.workspace || row.registration.onboardingCompletion?.loginFree)))
      throw new Error("account-deletion-plan-invalid");
    if (new Set(priorVerifiers.profiles.map(row => row.emailKey)).size !== priorVerifiers.profiles.length
      || priorVerifiers.profiles.filter(row => row.profileId === profileId).length !== 1
      || !same(plan.verifiers, { ...priorVerifiers, profiles: priorVerifiers.profiles.filter(row => row.profileId !== profileId) }))
      throw new Error("account-deletion-plan-invalid");
    return StoppedRegistryV5Schema.parse({ ...before, revision: before.revision + 1, sessionGeneration,
      profiles: before.profiles.filter(row => row.profileId !== profileId) });
  }
  return advanceProfileRegistryDocument(plan.priorDocument, { profiles: plan.priorDocument.profiles.filter(row => row.profileId !== plan.profileId), sessionGeneration });
}
function validateDeletionPlan(location: Location, plan: DeletionPlan) {
  assertDeletionOwner(plan.priorDocument, plan.profileId);
  if (plan.installationId !== location.installationId || plan.priorDocument.installationId !== location.installationId || plan.priorDocument.activeProfileId !== null
    || plan.head.installationId !== location.installationId || plan.head.profileId !== plan.profileId
    || plan.head.key.installationId !== location.installationId || plan.head.key.profileId !== plan.profileId || credentialHeadStateOf(plan.head, "unread") !== "active"
    || plan.priorBrowsers.installationId !== location.installationId || !same(plan.document, deletedDocument(plan))
    || !same(plan.browsers, { ...plan.priorBrowsers, revision: plan.priorBrowsers.revision + 1, roots: plan.priorBrowsers.roots.filter(row => row.profileId !== plan.profileId) })
    || plan.priorBrowsers.roots.some(root => root.profileId === plan.profileId && (root.launch.state !== "closed" || root.native !== undefined))) throw new Error("account-deletion-plan-invalid");
}
function checkCredentials(plan: DeletionPlan, operation: string, credentials: readonly (readonly [string, DeletionPlan["duoFile"]])[], total: number) {
  if (lstatSync(operation, { throwIfNoEntry: false })) throw new Error("account-deletion-credentials-changed");
  for (const [index, [path, expected]] of credentials.entries()) {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
      if (index >= plan.credentialCursor + Number(plan.cursor === total && plan.pending)) throw new Error("account-deletion-credential-changed");
      continue;
    }
    const file = read(path);
    if (index === 1 && !same(decode(file.bytes), plan.head)) throw new Error("account-deletion-credentials-changed");
    if (index < plan.credentialCursor || !same(witness(file), expected)) throw new Error("account-deletion-credential-changed");
  }
}
