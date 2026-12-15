import type { ChildProcess } from "node:child_process";
import type { z } from "zod";
import type { CredentialStore } from "../../../models/config/credential-store.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { WorkerRuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { submitWitnessWrite } from "./witness-write-client.js";
import type { NotificationHealthSchema } from "./notification-publications.js";
import type { LogMutation } from "../events/log-mutations.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { AuthorityDatabaseOptionsSchema, type AuthorityMetaSchema } from "./authority-connection.js";
import { bindAuthorityFacets, bindAuthoritySession, completeAuthoritySession } from "./authority-database/authority-session.js";
import { changeKey, getMeta } from "./authority-database/change-position.js";
import { classifySessionLayout } from "./authority-database/fixed-layout-activation.js";
import type { HistoryLaneConnection, HistoryReader } from "./authority-database/history-lanes.js";
import { closeNativeAuthority, takeStartupOwner } from "./authority-database/native-closure.js";
import { abandonObservedOpen, observeNativeOpen, openNativeHandle, type ObservedOpen, type ReadLaneImage } from "./authority-database/native-open.js";
import { browserWorkerOwner } from "./authority-database/profile-custody.js";
import { withReadSnapshot } from "./authority-database/read-snapshots.js";
import type { AuthorityOpenSettings, AuthoritySession } from "./authority-database/session.js";
import { finishAuthorityRepositories, finishRepositoryConnection } from "./authority-database/session-repositories.js";
import { bindStoppedFacet } from "./authority-database/stopped-facet.js";
import { bindStoppedOpens } from "./authority-database/stopped-profile-open.js";
import { afterAuthorityCommit, bindLogPublisher, withTransaction } from "./authority-database/transaction-scope.js";
import type { AuthorityLifecycleHooks, AuthorityRepositories, AuthorityTerminalizationHooks, AuthorityWriteCommitHooks, SlowOperationHook } from "./authority-repositories.js";
import type { AuthorityConnection } from "./authority-repositories/connection.js";
import { attachHistoryArchive } from "./isolated-history-store.js";

type OpenHooks = [clock?: Clock, writeCommitHooks?: AuthorityWriteCommitHooks, terminalizationHooks?: AuthorityTerminalizationHooks,
  lifecycleHooks?: AuthorityLifecycleHooks, credentials?: CredentialStore, slowOperation?: SlowOperationHook];
type Facets = ReturnType<typeof bindAuthorityFacets>;
type Internals = Readonly<{
  construct(admission: RuntimeAdmission, input: unknown, settings: AuthorityOpenSettings): AuthorityDatabase;
  session(database: AuthorityDatabase): AuthoritySession;
}>;
type ReaderMode = Parameters<HistoryLaneConnection["openReader"]>[0];
type ReaderOpen = Readonly<{ mode: ReaderMode; busyTimeoutMs: number; laneImage: ReadLaneImage | undefined }>;

function historyReaderOptions(path: string, { mode, busyTimeoutMs }: ReaderOpen) {
  return mode === "dashboard-history"
    ? { path, busyTimeoutMs, migrationOwner: "isolated-dashboard-history", openMode: "storage-doctor-read-only-no-migrate" } as const
    : { path, busyTimeoutMs, migrationOwner: "dashboard-read-lane-history", openMode: "dashboard-read-worker-read-only-no-migrate" } as const;
}

function bindHistoryReader(internals: Internals, reader: AuthorityDatabase, admission: RuntimeAdmission): HistoryReader {
  const session = internals.session(reader);
  return {
    database: reader, state: session.historyLanes,
    exec: sql => session.database.exec(sql),
    attach: (path, mode) => attachHistoryArchive(session.database, path, admission.profileBinding, mode),
  };
}

function openHistoryReader(internals: Internals, owner: AuthoritySession, open: ReaderOpen): HistoryReader {
  const { admission, clock, path } = owner;
  return bindHistoryReader(internals, internals.construct(admission, historyReaderOptions(path, open), { clock, laneImage: open.laneImage }), admission);
}

function constructObserved(internals: Internals, admission: RuntimeAdmission, input: unknown,
  settings: AuthorityOpenSettings & Readonly<{ observed: ObservedOpen }>): AuthorityDatabase {
  try { requireRuntimeAdmission(admission).assertProfileRuntime(); }
  catch (error) { abandonObservedOpen(settings.observed, error); }
  return internals.construct(admission, input, settings);
}

async function openObservedHistoryReader(internals: Internals, owner: AuthoritySession, open: ReaderOpen): Promise<HistoryReader> {
  const { admission, clock, path } = owner;
  const input = historyReaderOptions(path, open);
  const observed = await observeNativeOpen(openNativeHandle(admission, input, "ordinary", undefined), clock, open.laneImage);
  return bindHistoryReader(internals, constructObserved(internals, admission, input, { clock, laneImage: open.laneImage, observed }), admission);
}

function admitWritableOpen(internals: Internals, database: AuthorityDatabase, input: Readonly<{ openMode: string; path: string }>,
  admission: RuntimeAdmission): AuthorityDatabase {
  if (input.openMode !== "read-write") return database;
  try {
    database.runLifecycle.resumeRunDeletionFiles();
    internals.session(database).nativeClosureState.optimizeOnClose = input.path !== ":memory:";
    return database;
  } catch (error) {
    takeStartupOwner(internals.session(database).nativeClosureState);
    try { database.close(); }
    catch (closeError) { throw retainAuthoritySourceClosure([error, closeError], { database, admission }); }
    throw error;
  }
}

export class AuthorityDatabase implements Disposable {
  static readonly #internals: Internals = {
    construct: (admission, input, settings) => new AuthorityDatabase(admission, input, settings),
    session: database => database.#session,
  };

  static readonly #stoppedOpens = bindStoppedOpens({
    open: (admission, input, settings) => new AuthorityDatabase(admission, input, settings),
    native: database => database.#session.database,
    logout: database => database.#session.logoutCustody,
    classify: (database, intent, backupPath, startup) => classifySessionLayout(database.#session, intent, backupPath, startup),
  });

  static readonly stopped = bindStoppedFacet(AuthorityDatabase.#stoppedOpens.stopped);

  readonly #session: AuthoritySession;
  readonly #repositoryConnection: AuthorityConnection;
  #assistantEpoch: () => number = () => { throw new Error("assistant-epoch-unbound"); };

  readonly authority: AuthorityRepositories;
  readonly changes: Facets["changes"];
  readonly dashboard: Facets["dashboard"];
  readonly custody: Facets["custody"];
  readonly runLifecycle: Facets["runLifecycle"];
  readonly writes: Facets["writes"];
  readonly logout: Facets["logout"];
  readonly history: Facets["history"];
  readonly backup: Facets["backup"];

  private constructor(admission: RuntimeAdmission, input: unknown, settings: AuthorityOpenSettings) {
    const opened = settings.observed?.handle ?? openNativeHandle(admission, input, settings.purpose ?? "ordinary", settings.credentials);
    const session = bindAuthoritySession(opened, settings, {
      owner: this,
      repositories: () => this.authority,
      withAuthorityTransaction: work => this.withAuthorityTransaction(work),
      withAuthorityReadSnapshot: read => this.withAuthorityReadSnapshot(read),
      afterAuthorityCommit: publish => this.afterAuthorityCommit(publish),
      getMeta: () => this.getMeta(),
      changeKey: () => this.changeKey(),
      capturedChangeKey: () => this.changes.capturedChangeKey(),
      pollCapturedChangeKey: () => this.changes.pollCapturedChangeKey(),
      readManagedArtifactReferences: candidate => this.custody.readManagedArtifactReferences(candidate),
      readApplicationActivity: () => this.dashboard.readApplicationActivity(),
      readQueueDayCounts: (from, to) => this.dashboard.readQueueDayCounts(from, to),
      holdCheckpointCustody: () => this.history.holdCheckpointCustody(),
      assistantEpoch: () => this.#assistantEpoch(),
      repositoryConnection: () => this.#repositoryConnection,
      peerReadSnapshot: owner => owner.#session.readSnapshotConnection,
      openHistoryReader: (mode, laneImage) => openHistoryReader(AuthorityDatabase.#internals, this.#session,
        { mode, busyTimeoutMs: opened.options.busyTimeoutMs, laneImage }),
      openObservedHistoryReader: (mode, laneImage) => openObservedHistoryReader(AuthorityDatabase.#internals, this.#session,
        { mode, busyTimeoutMs: opened.options.busyTimeoutMs, laneImage }),
    });
    this.#session = session;
    const facets = bindAuthorityFacets(session, {
      openInspection: AuthorityDatabase.#stoppedOpens.openLogoutInspection,
      openSettlement: AuthorityDatabase.#stoppedOpens.openLogoutSettlement,
      readInventory: owner => AuthorityDatabase.stopped.readProfileMaintenanceInventory(owner),
    });
    this.changes = facets.changes;
    this.dashboard = facets.dashboard;
    this.custody = facets.custody;
    this.runLifecycle = facets.runLifecycle;
    this.writes = facets.writes;
    this.logout = facets.logout;
    this.history = facets.history;
    this.backup = facets.backup;
    completeAuthoritySession(session, opened, settings);
    const access = () => session;
    this.#repositoryConnection = finishRepositoryConnection(access);
    this.authority = finishAuthorityRepositories(access, this.#repositoryConnection);
  }

  static open(admission: RuntimeAdmission, input: unknown, ...hooks: OpenHooks): AuthorityDatabase {
    const [clock = systemClock, writeCommitHooks, terminalizationHooks, lifecycleHooks, credentials, slowOperation] = hooks;
    admission.assertProfileRuntime();
    const options = AuthorityDatabaseOptionsSchema.parse(input);
    const database = new AuthorityDatabase(admission, options, { clock, writeCommitHooks, terminalizationHooks, lifecycleHooks, credentials, slowOperation });
    if (options.migrationOwner === "witness-write-worker" && admission.lifetime instanceof WorkerRuntimeLifetimeLock) return database;
    return admitWritableOpen(AuthorityDatabase.#internals, database, options, admission);
  }

  static async openObserved(admission: RuntimeAdmission, input: unknown, ...hooks: OpenHooks): Promise<AuthorityDatabase> {
    const [clock = systemClock, writeCommitHooks, terminalizationHooks, lifecycleHooks, credentials, slowOperation] = hooks;
    admission.assertProfileRuntime();
    const options = AuthorityDatabaseOptionsSchema.parse(input);
    if (options.openMode !== "read-write") throw new Error("authority-observed-open-read-write-required");
    const observed = await observeNativeOpen(openNativeHandle(admission, options, "ordinary", credentials), clock);
    const database = constructObserved(AuthorityDatabase.#internals, admission, options,
      { clock, writeCommitHooks, terminalizationHooks, lifecycleHooks, credentials, slowOperation, observed });
    return admitWritableOpen(AuthorityDatabase.#internals, database, options, admission);
  }

  close(): void { closeNativeAuthority(this.#session.nativeClosure); }

  [Symbol.dispose](): void { this.close(); }

  getMeta(): z.infer<typeof AuthorityMetaSchema> { return getMeta(this.#session.changePositionConnection); }

  changeKey(): Readonly<{ authorityGeneration: number; dataVersion: number; totalChanges: number }> {
    return changeKey(this.#session.changePositionConnection);
  }

  hasOpenTransaction(): boolean { return this.#session.database.isOpen && this.#session.database.isTransaction; }

  browserWorkerOwner(admission: RuntimeAdmission, workerId: string, stoppedProcess?: ChildProcess) {
    return browserWorkerOwner(this.#session.profileCustodyConnection, admission, workerId, stoppedProcess);
  }

  withAuthorityTransaction<Result>(work: (repositories: AuthorityRepositories) => Result): Result {
    return withTransaction(this.#session.transactionConnection, "authority", () => work(this.authority));
  }

  async writeNotificationHealth(records: readonly z.input<typeof NotificationHealthSchema>[]) {
    const { admission, openMode } = this.#session;
    this.#session.assertOpen();
    if (openMode !== "read-write" || this.hasOpenTransaction() || records.length === 0) throw new Error("health-write-scope-invalid");
    const generation = await submitWitnessWrite(admission, records);
    return { generation, key: this.changeKey() };
  }

  afterAuthorityCommit(publish: () => void): void { afterAuthorityCommit(this.#session.transactionState, publish); }

  bindLogPublisher(publish: (mutation: LogMutation) => void, debugAppends?: "writer-thread"): () => void {
    return bindLogPublisher(this.#session.transactionConnection, publish, debugAppends);
  }

  withAuthorityReadSnapshot<Result>(read: () => Result): Result {
    return withReadSnapshot(this.#session.readSnapshotConnection, read);
  }

  bindAssistantEpoch(epoch: () => number): void { this.#assistantEpoch = epoch; }
}
