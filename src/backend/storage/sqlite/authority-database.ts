import type { ChildProcess } from "node:child_process";
import type { z } from "zod";
import type { CredentialStore } from "../../../models/config/credential-store.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import type { LogMutation } from "../events/log-mutations.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { AuthorityDatabaseOptionsSchema, type AuthorityMetaSchema } from "./authority-connection.js";
import { bindAuthorityFacets, bindAuthoritySession, completeAuthoritySession } from "./authority-database/authority-session.js";
import { changeKey, getMeta } from "./authority-database/change-position.js";
import { classifySessionLayout } from "./authority-database/fixed-layout-activation.js";
import type { HistoryLaneConnection } from "./authority-database/history-lanes.js";
import { closeNativeAuthority, takeStartupOwner } from "./authority-database/native-closure.js";
import { openNativeHandle } from "./authority-database/native-open.js";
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

export class AuthorityDatabase implements Disposable {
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
    const opened = openNativeHandle(admission, input, settings.purpose ?? "ordinary", settings.credentials);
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
      openHistoryReader: mode => this.#openHistoryReader(mode, opened.options.busyTimeoutMs),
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
    completeAuthoritySession(session, opened, settings.laneImage);
    const access = () => session;
    this.#repositoryConnection = finishRepositoryConnection(access);
    this.authority = finishAuthorityRepositories(access, this.#repositoryConnection);
  }

  static open(admission: RuntimeAdmission, input: unknown, ...hooks: OpenHooks): AuthorityDatabase {
    const [clock = systemClock, writeCommitHooks, terminalizationHooks, lifecycleHooks, credentials, slowOperation] = hooks;
    admission.assertProfileRuntime();
    const options = AuthorityDatabaseOptionsSchema.parse(input);
    const database = new AuthorityDatabase(admission, options, { clock, writeCommitHooks, terminalizationHooks, lifecycleHooks, credentials, slowOperation });
    if (options.openMode !== "read-write") return database;
    try {
      database.runLifecycle.resumeRunDeletionFiles();
      database.#session.nativeClosureState.optimizeOnClose = options.path !== ":memory:";
      return database;
    } catch (error) {
      takeStartupOwner(database.#session.nativeClosureState);
      try { database.close(); }
      catch (closeError) { throw retainAuthoritySourceClosure([error, closeError], { database, admission }); }
      throw error;
    }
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

  afterAuthorityCommit(publish: () => void): void { afterAuthorityCommit(this.#session.transactionState, publish); }

  bindLogPublisher(publish: (mutation: LogMutation) => void, debugAppends?: "writer-thread"): () => void {
    return bindLogPublisher(this.#session.transactionConnection, publish, debugAppends);
  }

  withAuthorityReadSnapshot<Result>(read: () => Result): Result {
    return withReadSnapshot(this.#session.readSnapshotConnection, read);
  }

  bindAssistantEpoch(epoch: () => number): void { this.#assistantEpoch = epoch; }

  #openHistoryReader(mode: Parameters<HistoryLaneConnection["openReader"]>[0], busyTimeoutMs: number): ReturnType<HistoryLaneConnection["openReader"]> {
    const { admission, clock, historyLanes, path } = this.#session;
    const digest = historyLanes.readLaneImageDigest;
    const reader = mode === "dashboard-history"
      ? new AuthorityDatabase(admission, { path, busyTimeoutMs, migrationOwner: "isolated-dashboard-history", openMode: "storage-doctor-read-only-no-migrate" }, { clock })
      : new AuthorityDatabase(admission, { path, busyTimeoutMs, migrationOwner: "dashboard-read-lane-history", openMode: "dashboard-read-worker-read-only-no-migrate" },
        { clock, laneImage: digest === undefined ? undefined : { digest } });
    return {
      database: reader, state: reader.#session.historyLanes,
      exec: sql => reader.#session.database.exec(sql),
      attach: (path, mode) => attachHistoryArchive(reader.#session.database, path, admission.profileBinding, mode),
    };
  }
}
