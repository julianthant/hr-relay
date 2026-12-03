import type { z } from "zod";
import type { AuthorityTableName, TableName } from "../../../../models/config/authority.js";
import type { DuoCeremonyLeaseRecord } from "../../../../rules/sessions/duo-ceremony-lease.js";
import type { DuoCeremonyLeaseToken } from "../../../../workflow-kit/duo-ceremony-lease.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import type { NativeOrdinaryTable } from "../native-record-row.js";

type SqlParameter = string | number | null;

interface AuthorityStatement {
  all(...parameters: SqlParameter[]): readonly unknown[];
  get(...parameters: SqlParameter[]): unknown;
  run(...parameters: SqlParameter[]): Readonly<{ changes: number | bigint }>;
}

export interface AuthorityConnection {
  readonly admission: RuntimeAdmission;
  prepare(sql: string): AuthorityStatement;
  readRecord<Schema extends z.ZodType>(table: TableName, key: string, schema: Schema): z.output<Schema> | undefined;
  parseNativeRow<Schema extends z.ZodType>(table: NativeOrdinaryTable, row: unknown, schema: Schema): z.output<Schema>;
  authorityWrite<Outcome extends Readonly<{ result: unknown; changes: number }>>(
    table: AuthorityTableName,
    operation: () => Outcome,
  ): Outcome["result"];
  withAuthorityTransaction<Result>(work: () => Result): Result;
  afterAuthorityCommit(publish: () => void): void;
  repositories(): Pick<AuthorityRepositories, "notifications" | "workerSlots">;
  mintCeremonyToken(lease: Pick<DuoCeremonyLeaseRecord, "credentialKey" | "generation" | "holder" | "expiresAt">): DuoCeremonyLeaseToken;
  retireCeremonyToken(token: DuoCeremonyLeaseToken): void;
}
