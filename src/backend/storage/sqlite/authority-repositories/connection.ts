import type { z } from "zod";
import type { AuthorityTableName, TableName } from "../../../../models/config/authority.js";
import type { DuoCeremonyLeaseRecord } from "../../../../rules/sessions/duo-ceremony-lease.js";
import type { DuoCeremonyLeaseToken } from "../../../../workflow-kit/duo-ceremony-lease.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import type { changeLogHighWater, readAuthorityChanges } from "../authority-change-admission.js";
import type { AuthorityRepositories, ImmutableInsertResult } from "../authority-repositories.js";
import type {
  assertRefreshedReceiptSettlement, assertTerminalEvidenceOwner, authenticatedPublicationDeletion, readConfirmationPublication, readTimelineRun,
} from "../authority-run-evidence.js";
import type { NativeOrdinaryTable } from "../native-record-row.js";
import type { readRunSettlementRow } from "../run-settlement-row.js";
import type { appendRunStateFact, createRunStateFacts } from "../run-state-facts.js";
import type { countActivityConfirmations, selectTransactions } from "../transaction-selection.js";

type SqlParameter = string | number | null;
type RunSettlement = NonNullable<ReturnType<AuthorityRepositories["runResults"]["getSettlement"]>>;
/** `Read` with its database argument already bound. */
type Bound<Read> = Read extends (database: never, ...rest: infer Rest) => infer Result ? (...rest: Rest) => Result : never;

/** Readers that need the native handle, bound by the coordinator so repositories never hold it. */
export interface AuthorityNativeReads {
  readonly appendRunStateFact: Bound<typeof appendRunStateFact>;
  readonly assertRefreshedReceiptSettlement: Bound<typeof assertRefreshedReceiptSettlement>;
  readonly assertTerminalEvidenceOwner: Bound<typeof assertTerminalEvidenceOwner>;
  readonly authenticatedPublicationDeletion: Bound<typeof authenticatedPublicationDeletion>;
  readonly changeLogHighWater: Bound<typeof changeLogHighWater>;
  readonly countActivityConfirmations: Bound<typeof countActivityConfirmations>;
  readonly readAuthorityChanges: Bound<typeof readAuthorityChanges>;
  readonly readConfirmationPublication: Bound<typeof readConfirmationPublication>;
  readonly readRunSettlementRow: Bound<typeof readRunSettlementRow>;
  readonly readTimelineRun: Bound<typeof readTimelineRun>;
  readonly selectTransactions: Bound<typeof selectTransactions>;
  readonly runCheckpoints: Omit<AuthorityRepositories["runCheckpoints"], "insert">;
  readonly runStateFacts: ReturnType<typeof createRunStateFacts>;
}

interface AuthorityStatement {
  all(...parameters: SqlParameter[]): readonly unknown[];
  get(...parameters: SqlParameter[]): unknown;
  run(...parameters: SqlParameter[]): Readonly<{ changes: number | bigint }>;
}

export interface AuthorityConnection {
  readonly admission: RuntimeAdmission;
  readonly nativeReads: AuthorityNativeReads;
  now(): Date;
  prepare(sql: string): AuthorityStatement;
  readRecord<Schema extends z.ZodType>(table: TableName, key: string, schema: Schema): z.output<Schema> | undefined;
  parseNativeRow<Schema extends z.ZodType>(table: NativeOrdinaryTable, row: unknown, schema: Schema): z.output<Schema>;
  authorityWrite<Outcome extends Readonly<{ result: unknown; changes: number }>>(
    table: AuthorityTableName,
    operation: () => Outcome,
  ): Outcome["result"];
  insertSimpleRecord<Schema extends z.ZodType>(
    table: "gate_results" | "settings_snapshots",
    insert: Readonly<{ key: string; input: unknown; schema: Schema; createdAt: string }>,
  ): ImmutableInsertResult<z.output<Schema>>;
  withAuthorityTransaction<Result>(work: () => Result): Result;
  withReadSnapshot<Result>(read: () => Result): Result;
  validateExternalQuerySources(): void;
  /** Reads one settlement through the projection snapshot's row memo when one is open. */
  readProjectedSettlement(key: string, read: () => RunSettlement | undefined): RunSettlement | undefined;
  afterAuthorityCommit(publish: () => void): void;
  repositories(): Pick<AuthorityRepositories, "notifications" | "workerSlots">;
  /** The coordinator's timeline append, so a repository that records an event holds no other timeline operation. */
  appendTimelineEvent: AuthorityRepositories["timelineEvents"]["append"];
  mintCeremonyToken(lease: Pick<DuoCeremonyLeaseRecord, "credentialKey" | "generation" | "holder" | "expiresAt">): DuoCeremonyLeaseToken;
  retireCeremonyToken(token: DuoCeremonyLeaseToken): void;
}
