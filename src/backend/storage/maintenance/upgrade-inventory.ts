import { dirname, join } from "node:path";
import { RUN_PAUSE_ORIGIN_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { LOG_DATABASE_NAMES } from "../events/log-mutations.js";
import { backupLogPaths, type VerifiedBackup } from "../sqlite/backup-service.js";
import { BUILD_ID_ENVELOPE_SCHEMA_VERSION,CURRENT_AUTHORITY_SCHEMA_VERSION,deriveAuthorityUpgradePlanDigest,WORKER_CUSTODY_SCHEMA_VERSION } from "../sqlite/migrations.js";
import type { readStoppedProfileUpgradeInventory } from "./profile-inventory.js";

type ReadyUpgradeInventory = ReturnType<typeof readStoppedProfileUpgradeInventory>;

type Publication = Readonly<{ kind: "unchanged" }> | Readonly<{ kind: "upgraded"; sourceFingerprint: string; sourceSchemaVersion: number }>;
type Upgrades = ReadyUpgradeInventory["facts"]["upgrades"];

function assertJournal(priorUpgrades: Upgrades, nextUpgrades: Upgrades, publication: Publication, backup?: VerifiedBackup) {
  if (publication.kind === "unchanged") {
    if (canonicalJsonStringify(priorUpgrades) !== canonicalJsonStringify(nextUpgrades)) throw new Error("profile-stopped-upgrade-journal-changed");
  } else {
    const added = nextUpgrades.at(-1);
    if (backup === undefined || nextUpgrades.length !== priorUpgrades.length + 1
      || canonicalJsonStringify(nextUpgrades.slice(0, -1)) !== canonicalJsonStringify(priorUpgrades)
      || added?.phase !== "settled" || added.fromSchemaVersion !== publication.sourceSchemaVersion || added.toSchemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION
      || added.upgradeId !== publication.sourceFingerprint || added.planDigest !== deriveAuthorityUpgradePlanDigest(publication.sourceSchemaVersion, publication.sourceFingerprint)
      || added.backup.manifestPath !== backup.manifestPath || added.backup.sha256 !== backup.manifest.sha256
      || added.backup.authorityGeneration !== backup.manifest.authorityGeneration) throw new Error("profile-stopped-upgrade-publication-unproved");
  }
}

function assertMembership(before: ReadyUpgradeInventory, after: ReadyUpgradeInventory, path: string,
  { publication, backup }: { publication: Publication; backup?: VerifiedBackup }) {
  const sourcePaths = new Set([path, `${path}-wal`, `${path}-shm`]);
  const logPaths = publication.kind === "upgraded"
    ? LOG_DATABASE_NAMES.flatMap(name => ["", "-wal", "-shm"].map(suffix => join(dirname(path), `${name}.db${suffix}`))) : [];
  const allowed = new Set([...logPaths, ...(backup === undefined ? [] : [backup.backupPath, backup.manifestPath, ...backupLogPaths(backup.backupPath),
    join(dirname(path), "backups"), join(dirname(path), "backups", "authority")])]);
  const publishedDirectories = new Set([dirname(path), join(dirname(path), "backups"), join(dirname(path), "backups", "authority")]);
  const directoryIdentity = (entry: ReadyUpgradeInventory["membership"]["identities"][number]) => ({ path: entry.path, device: entry.device, inode: entry.inode, mode: entry.mode });
  for (const entry of before.membership.identities) {
    if (publication.kind === "upgraded" && (sourcePaths.has(entry.path) || logPaths.includes(entry.path))) continue;
    const current = after.membership.identities.find(value => value.path === entry.path);
    if (current === undefined || canonicalJsonStringify(entry.directory && publishedDirectories.has(entry.path) ? directoryIdentity(entry) : entry)
      !== canonicalJsonStringify(current.directory && publishedDirectories.has(current.path) ? directoryIdentity(current) : current)) throw new Error("profile-stopped-upgrade-copy-changed");
  }
  if (after.membership.identities.some(entry => !before.membership.identities.some(prior => prior.path === entry.path)
    && !allowed.has(entry.path) && !(publication.kind === "upgraded" && sourcePaths.has(entry.path)))) throw new Error("profile-stopped-upgrade-copy-membership-changed");
}

export function assertReadyUpgradeInventory(before: ReadyUpgradeInventory, after: ReadyUpgradeInventory, path: string,
  options: { publication: Publication; backup?: VerifiedBackup }): void {
  const { publication, backup } = options;
  if (before.operationId !== after.operationId) throw new Error("profile-stopped-upgrade-operation-changed");
  const { upgrades: priorUpgrades, ...priorFacts } = before.facts;
  const { upgrades: nextUpgrades, ...nextFacts } = after.facts;
  const runsDeleted = publication.kind === "upgraded" && publication.sourceSchemaVersion < BUILD_ID_ENVELOPE_SCHEMA_VERSION;
  if (runsDeleted && nextFacts.runs.length !== 0) throw new Error("profile-stopped-upgrade-resources-changed");
  const custodyConverted = publication.kind === "upgraded" && publication.sourceSchemaVersion < WORKER_CUSTODY_SCHEMA_VERSION;
  const kept = new Set(nextFacts.runs.map(run => run.envelope.runId));
  const comparable = (facts: typeof priorFacts) => runsDeleted ? { ...facts, runs: [] }
    : custodyConverted ? { ...facts, runs: facts.runs.filter(run => kept.has(run.envelope.runId)) } : facts;
  const prior = comparable(priorFacts);
  const expected = publication.kind === "upgraded" && publication.sourceSchemaVersion < RUN_PAUSE_ORIGIN_SCHEMA_VERSION
    ? { ...prior, runs: prior.runs.map(run => run.pause === undefined ? run : { ...run, pause: { ...run.pause, origin: "operator" } }) } : prior;
  if (canonicalJsonStringify(expected) !== canonicalJsonStringify(comparable(nextFacts))) throw new Error("profile-stopped-upgrade-resources-changed");
  assertJournal(priorUpgrades, nextUpgrades, publication, backup);
  assertMembership(before, after, path, options);
}
