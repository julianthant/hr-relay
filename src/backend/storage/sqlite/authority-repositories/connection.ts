import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import type { AuthorityTableName, TableName } from "../../../../models/config/authority.js";
import type { DuoCeremonyLeaseRecord } from "../../../../rules/sessions/duo-ceremony-lease.js";
import type { DuoCeremonyLeaseToken } from "../../../../workflow-kit/duo-ceremony-lease.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import type { AuthorityRepositories, ImmutableInsertResult } from "../authority-repositories.js";
import type { NativeOrdinaryTable } from "../native-record-row.js";

type SqlParameter = string | number | null;
type RunSettlement = NonNullable<ReturnType<AuthorityRepositories["runResults"]["getSettlement"]>>;

interface AuthorityStatement {
  all(...parameters: SqlParameter[]): readonly unknown[];
  get(...parameters: SqlParameter[]): unknown;
  run(...parameters: SqlParameter[]): Readonly<{ changes: number | bigint }>;
}

export interface AuthorityConnection {
  readonly admission: RuntimeAdmission;
  /** The native handle, for row readers that take it directly. */
  native(): DatabaseSync;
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
  repositories(): Pick<AuthorityRepositories, "notifications" | "timelineEvents" | "workerSlots">;
  mintCeremonyToken(lease: Pick<DuoCeremonyLeaseRecord, "credentialKey" | "generation" | "holder" | "expiresAt">): DuoCeremonyLeaseToken;
  retireCeremonyToken(token: DuoCeremonyLeaseToken): void;
}
