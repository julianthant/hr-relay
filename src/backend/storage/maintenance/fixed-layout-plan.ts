import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { ActiveRuntimeConfigRecordSchema } from "../../../models/config/runtime-generation.js";
import { SettingsCurrentRecordSchema } from "../../../models/config/settings-current.js";
import { SETTINGS_SCHEMA_HASH, derivePersistedSettingsFingerprint, deriveRawSettingsPatchFingerprint, type SettingsFileRecord } from "../../../models/config/settings.js";
import { ConfigSnapshotRecordSchema, type ConfigSnapshotRecord } from "../../../models/config/snapshot.js";
import { LogoutOperationSchema } from "../../../models/profiles/profile.js";
import { CommandAuditRecordSchema, SettingsCommandRequestSchema, deriveSettingsCommandFingerprint } from "../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { sameDirectory, privateFileNumber, noSymlinkAncestry, unpublishedDraftAbortMembership, type DirectoryIdentity } from "../configuration/credential-safe-file.js";
import { file, hash } from "./existing-data-backup-files.js";

const RelativePathSchema = z.string().refine(value => value === "" || !value.includes("\\")
  && value.split("/").every(part => part !== "" && part !== "." && part !== ".."));
const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const FIXED_LAYOUT_OUTPUT_PATHS = ["reportsDir", "downloadsDir", "onboardingDocsDir", "i9CheckTrackerPath"] as const;
const OutputPathUpdatesSchema = z.strictObject({ reportsDir: z.string().min(1).optional(), downloadsDir: z.string().min(1).optional(),
  onboardingDocsDir: z.string().min(1).optional(), i9CheckTrackerPath: z.string().min(1).optional() });

export function fixedLayoutOutputPath(path: string, sourceRoot: string, targetRoot: string): string {
  const suffix = relative(sourceRoot, path);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix) ? join(targetRoot, suffix) : path;
}

export function fixedLayoutOutputPaths(settings: SettingsFileRecord["settings"], paths: ConfigSnapshotRecord["config"]["paths"],
  sourceRoot: string, targetRoot: string): z.infer<typeof OutputPathUpdatesSchema> {
  return OutputPathUpdatesSchema.parse(Object.fromEntries(FIXED_LAYOUT_OUTPUT_PATHS.flatMap(key => {
    const saved = settings.paths?.[key], previous = saved ?? paths[key], next = fixedLayoutOutputPath(previous, sourceRoot, targetRoot);
    return saved === next ? [] : [[key, next]];
  })));
}
export const FixedLayoutEntrySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("directory"), path: RelativePathSchema, device: z.number().int().nonnegative(),
    inode: z.number().int().nonnegative(), mode: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal("file"), path: RelativePathSchema, device: z.number().int().nonnegative(),
    inode: z.number().int().nonnegative(), mode: z.number().int().nonnegative(), size: z.number().int().nonnegative(), digest: DigestSchema }),
]);
export type FixedLayoutEntry = z.infer<typeof FixedLayoutEntrySchema>;
const FixedLayoutRewriteSchema = z.strictObject({ path: RelativePathSchema, before: DigestSchema, after: DigestSchema });
export type FixedLayoutRewrite = z.infer<typeof FixedLayoutRewriteSchema>;

export function fixedLayoutEntries(root: string): readonly FixedLayoutEntry[] {
  const ancestry = new Map<string, DirectoryIdentity>();
  if (!noSymlinkAncestry(root, ancestry)) throw new Error("fixed-layout-source-changed");
  const entries = unpublishedDraftAbortMembership(root).map(entry => {
    const identity = { path: entry.path.split("\\").join("/"), device: entry.device, inode: entry.inode, mode: entry.mode };
    if (entry.directory) return FixedLayoutEntrySchema.parse({ ...identity, kind: "directory" });
    const observed = file(join(root, entry.path), "managed data");
    if (!sameDirectory(observed.identity, entry)
      || privateFileNumber(observed.stat.mode) !== entry.mode || observed.bytes.length !== entry.size) throw new Error("fixed-layout-source-changed");
    return FixedLayoutEntrySchema.parse({ ...identity, kind: "file", size: observed.bytes.length, digest: hash(observed.bytes) });
  }).sort((left, right) => left.path < right.path ? -1 : left.path === right.path ? 0 : 1);
  if (!noSymlinkAncestry(root, ancestry)) throw new Error("fixed-layout-source-changed");
  return entries;
}

export function assertFixedLayoutEntries(before: readonly FixedLayoutEntry[], after: readonly FixedLayoutEntry[],
  rewrites: readonly FixedLayoutRewrite[] = [], completed = false): void {
  assertRewriteMembership(before, after, rewrites);
  for (const previous of before) {
    const current = after.find(row => row.path === previous.path);
    if (current === undefined || current.kind !== previous.kind) throw new Error("fixed-layout-membership-changed");
    const rewrite = rewrites.find(row => row.path === previous.path);
    if (rewrite !== undefined && previous.kind === "file" && current.kind === "file"
      && current.digest === rewrite.after && (current.mode & 0o7777) === 0o600) continue;
    if ((completed && rewrite !== undefined) || canonicalJsonStringify(previous) !== canonicalJsonStringify(current)) throw new Error("fixed-layout-entry-changed");
  }
}

function assertRewriteMembership(before: readonly FixedLayoutEntry[], after: readonly FixedLayoutEntry[], rewrites: readonly FixedLayoutRewrite[]) {
  const names = new Set(before.map(row => row.path));
  if (names.size !== before.length || new Set(after.map(row => row.path)).size !== after.length
    || new Set(rewrites.map(row => row.path)).size !== rewrites.length || before.length !== after.length) throw new Error("fixed-layout-membership-changed");
  for (const rewrite of rewrites) {
    const previous = before.find(row => row.path === rewrite.path);
    if (previous?.kind !== "file" || previous.digest !== rewrite.before) throw new Error("fixed-layout-rewrite-unbound");
  }
}

export const FixedLayoutActivationSchema = z.strictObject({
  profileId: z.uuid(), sourceRoot: z.string().min(1), authorityPath: z.string().min(1),
  backupFileName: z.string().regex(/^authority-g\d+-\d+-[0-9a-f-]{36}\.sqlite$/u),
  backupSha256: DigestSchema, backupManifestSha256: DigestSchema,
  preAuthorityGeneration: z.number().int().nonnegative(), preAuthorityContentFingerprint: DigestSchema,
  settingsRevision: z.number().int().positive(), settingsFingerprint: DigestSchema,
  priorActive: ActiveRuntimeConfigRecordSchema.nullable(), snapshot: ConfigSnapshotRecordSchema,
  settingsInitialization: z.strictObject({ commandId: z.uuid(), auditId: z.uuid() }).optional(),
  logout: LogoutOperationSchema.optional(),
  settingsUpdate: z.strictObject({ commandId: z.uuid(), auditId: z.uuid(), previousBrowserRoot: z.string().min(1).optional(), outputPaths: OutputPathUpdatesSchema }).optional(),
}).superRefine((intent, context) => {
  if (intent.snapshot.revision !== intent.settingsRevision + (intent.settingsUpdate === undefined ? 0 : 1)) context.addIssue({ code: "custom", message: "fixed-layout-settings-revision-mismatch" });
  if ((intent.priorActive === null) !== (intent.settingsInitialization !== undefined)
    || intent.priorActive === null && (intent.settingsUpdate !== undefined || intent.settingsRevision !== 1)
    || intent.logout !== undefined && intent.logout.profileId !== intent.profileId) context.addIssue({ code: "custom", message: "fixed-layout-profile-state-mismatch" });
});
export type FixedLayoutActivation = z.infer<typeof FixedLayoutActivationSchema>;

export function fixedLayoutSnapshot(source: ConfigSnapshotRecord, sourceRoot: string, targetRoot: string,
  identity: Pick<z.input<typeof ConfigSnapshotRecordSchema>, "configSnapshotId" | "capturedAt" | "capturedBy">): ConfigSnapshotRecord {
  if (source.config.paths.stateRoot !== sourceRoot || source.config.paths.artifactRoot !== join(sourceRoot, "artifacts")) throw new Error("fixed-layout-source-snapshot-mismatch");
  const paths = Object.fromEntries(Object.entries(source.config.paths).map(([key, path]) => [key, fixedLayoutOutputPath(path, sourceRoot, targetRoot)]));
  const config = { ...source.config, paths };
  return ConfigSnapshotRecordSchema.parse({ ...source, ...identity, config, fingerprint: hash(Buffer.from(canonicalJsonStringify(config))) });
}

export function fixedLayoutSettingsUpdate(intent: FixedLayoutActivation, previous: SettingsFileRecord["settings"]) {
  const update = intent.settingsUpdate;
  if (update === undefined || previous.paths?.browserProfileRoot !== update.previousBrowserRoot) throw new Error("fixed-layout-browser-setting-changed");
  const browserProfileRoot = update.previousBrowserRoot === undefined ? undefined : intent.snapshot.config.paths.browserProfileRoot;
  if (FIXED_LAYOUT_OUTPUT_PATHS.some(key => update.outputPaths[key] !== undefined && previous.paths?.[key] !== undefined
    && update.outputPaths[key] !== fixedLayoutOutputPath(previous.paths[key], intent.sourceRoot, dirname(intent.authorityPath)))) throw new Error("fixed-layout-output-override-changed");
  const settings = { ...previous, paths: { ...previous.paths, ...update.outputPaths, ...(browserProfileRoot === undefined ? {} : { browserProfileRoot }) } };
  const patch = { ...Object.fromEntries(FIXED_LAYOUT_OUTPUT_PATHS.flatMap(key => update.outputPaths[key] === undefined ? [] : [[`paths.${key}`, { set: update.outputPaths[key] }]])),
    ...(browserProfileRoot === undefined ? {} : { "paths.browserProfileRoot": { set: browserProfileRoot } }) };
  if (Object.keys(patch).length === 0) throw new Error("fixed-layout-settings-update-empty");
  const request = SettingsCommandRequestSchema.parse({ commandId: update.commandId, family: "settings", type: "apply-settings",
    source: "automatic-layout", requestedBy: intent.snapshot.capturedBy, requestedAt: intent.snapshot.capturedAt,
    target: { expectedRevision: intent.settingsRevision },
    payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveRawSettingsPatchFingerprint(patch), patch } });
  const target = { family: "settings", revision: intent.snapshot.revision };
  const current = SettingsCurrentRecordSchema.parse({ revision: intent.snapshot.revision, settings,
    settingsFingerprint: derivePersistedSettingsFingerprint(settings), commandId: update.commandId,
    commandFingerprint: deriveSettingsCommandFingerprint(request), auditId: update.auditId, committedAt: intent.snapshot.capturedAt });
  const audit = CommandAuditRecordSchema.parse({ auditId: update.auditId, request, completedAt: intent.snapshot.capturedAt,
    result: { state: "applied", commandId: update.commandId, affectedTargets: [target], settingsRevision: current.revision,
      settingsFingerprint: current.settingsFingerprint, restartRequired: false },
    versionChanges: [{ target, before: intent.settingsRevision, after: current.revision }], affectedDependencyIds: [] });
  return { request, current, audit };
}

export const FixedLayoutIntentSchema = z.strictObject({
  schemaVersion: z.literal(1), operationId: z.uuid(), installationId: z.uuid(),
  sourceWorkspace: z.string().refine(value => isAbsolute(value) && resolve(value) === value),
  targetWorkspace: z.string().refine(value => isAbsolute(value) && resolve(value) === value),
  phase: z.enum(["moving", "configuring", "complete"]),
  data: z.array(FixedLayoutEntrySchema), control: z.array(FixedLayoutEntrySchema),
  bindings: z.array(z.strictObject({ role: z.enum(["state", "artifact", "installation", "locator"]), content: z.string().max(1_048_576) })).length(4),
  profiles: z.array(FixedLayoutActivationSchema),
}).superRefine((intent, context) => {
  if (new Set(intent.profiles.map(row => row.profileId)).size !== intent.profiles.length
    || new Set(intent.bindings.map(row => row.role)).size !== 4) context.addIssue({ code: "custom", message: "fixed-layout-membership-invalid" });
  for (const profile of intent.profiles) {
    const sourceRoot = join(intent.sourceWorkspace, rebuildRuntimeIsolation.stateRoot, "profiles", profile.profileId);
    const targetRoot = join(intent.targetWorkspace, rebuildRuntimeIsolation.stateRoot, "profiles", profile.profileId);
    if (profile.sourceRoot !== sourceRoot || profile.authorityPath !== join(targetRoot, "state.db")
      || profile.settingsUpdate?.previousBrowserRoot !== undefined && profile.settingsUpdate.previousBrowserRoot !== join(sourceRoot, "browsers")) context.addIssue({ code: "custom", message: "fixed-layout-person-path-mismatch" });
  }
});
export type FixedLayoutIntent = z.infer<typeof FixedLayoutIntentSchema>;
export type FixedLayoutPhase = FixedLayoutIntent["phase"];
export type FixedLayoutJournalState = FixedLayoutPhase | "absent";

const FIXED_LAYOUT_TRANSITIONS = deepFreeze({
  absent: { moving: "advance" },
  moving: { moving: "unchanged", configuring: "advance" },
  configuring: { configuring: "unchanged", complete: "advance" },
  complete: { complete: "unchanged" },
} as const satisfies Record<FixedLayoutJournalState, Partial<Record<FixedLayoutPhase, "advance" | "unchanged">>>);

const FIXED_LAYOUT_ADMISSION = deepFreeze({
  absent: "admitted", moving: "refused", configuring: "stopped-control-forward", complete: "admitted",
} as const satisfies Record<FixedLayoutJournalState, "admitted" | "stopped-control-forward" | "refused">);

export function fixedLayoutTransition(from: FixedLayoutJournalState, to: FixedLayoutPhase): "advance" | "unchanged" | "refused" {
  const row: Partial<Record<FixedLayoutPhase, "advance" | "unchanged">> = FIXED_LAYOUT_TRANSITIONS[from];
  return row[to] ?? "refused";
}

export function fixedLayoutAdmits(state: FixedLayoutJournalState, stoppedControlForward: boolean): boolean {
  const admission = FIXED_LAYOUT_ADMISSION[state];
  return admission === "admitted" || admission === "stopped-control-forward" && stoppedControlForward;
}

export function fixedLayoutUnfinished(state: FixedLayoutJournalState): boolean {
  return state !== "absent" && Object.values(FIXED_LAYOUT_TRANSITIONS[state]).includes("advance");
}
