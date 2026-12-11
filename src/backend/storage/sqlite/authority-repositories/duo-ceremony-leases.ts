import { FingerprintSchema, IsoInstantSchema } from "../../../../rules/identity/ids.js";
import { DuoCeremonyLeaseAcquireRequestSchema, DuoCeremonyLeaseRecordSchema, DuoCeremonyLeaseReleaseOutcomeSchema, DuoCeremonyLeaseTakeoverSchema, isDuoCeremonyLeaseLive, type DuoCeremonyLeaseAcquireRequest, type DuoCeremonyLeaseRecord, type DuoCeremonyLeaseReleaseOutcome } from "../../../../rules/sessions/duo-ceremony-lease.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { isDuoCeremonyLeaseToken } from "../../../../workflow-kit/duo-ceremony-lease.js";
import { sqliteChanges } from "../authority-connection.js";
import type { DuoCeremonyLeaseRepository, DuoCeremonyLeaseAcquireOutcome } from "../authority-repositories.js";
import type { AuthorityConnection } from "./connection.js";

type DuoCeremonyLeaseConnection = Pick<
  AuthorityConnection,
  "authorityWrite" | "mintCeremonyToken" | "parseNativeRow" | "prepare" | "readRecord" | "retireCeremonyToken" | "withAuthorityTransaction"
>;
type DuoCeremonyLeaseWriterConnection = Pick<AuthorityConnection, "authorityWrite" | "prepare">;

export function writeDuoCeremonyLease(
  connection: DuoCeremonyLeaseWriterConnection,
  record: DuoCeremonyLeaseRecord,
  mode: "insert" | "update",
): void {
  const json = canonicalJsonStringify(record);
  connection.authorityWrite("auth_leases", () => {
    const result = mode === "insert"
      ? connection.prepare(`
          INSERT INTO auth_leases (
            credential_key, generation, holder_worker_id, holder_system, state, expires_at,
            version, payload_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
        record.credentialKey, record.generation, record.holder.workerId ?? null, record.holder.system,
        record.state, record.expiresAt, record.version, json, record.updatedAt,
      )
      : connection.prepare(`
          UPDATE auth_leases SET
            generation = ?, holder_worker_id = ?, holder_system = ?, state = ?, expires_at = ?,
            version = ?, payload_json = ?, updated_at = ?
          WHERE credential_key = ? AND version = ?
        `).run(
        record.generation, record.holder.workerId ?? null, record.holder.system, record.state,
        record.expiresAt, record.version, json, record.updatedAt, record.credentialKey, record.version - 1,
      );
    const changes = sqliteChanges(result.changes);
    if (changes !== 1) {
      throw new Error(`Duo ceremony lease generation ${String(record.generation)} ${mode} affected ${String(changes)} rows`);
    }
    return { result: undefined, changes };
  });
}

export function createDuoCeremonyLeaseRepository(connection: DuoCeremonyLeaseConnection): DuoCeremonyLeaseRepository {
  function readDuoCeremonyLease(credentialKey: string): DuoCeremonyLeaseRecord | undefined {
    return connection.readRecord("auth_leases", credentialKey, DuoCeremonyLeaseRecordSchema);
  }

  return Object.freeze({
    acquire: (input: unknown): DuoCeremonyLeaseAcquireOutcome => {
      const request: DuoCeremonyLeaseAcquireRequest = DuoCeremonyLeaseAcquireRequestSchema.parse(input);
      return connection.withAuthorityTransaction(() => {
        const nowMs = Date.parse(request.now);
        const existing = readDuoCeremonyLease(request.credentialKey);
        if (existing !== undefined && isDuoCeremonyLeaseLive(existing, nowMs)) {
          return Object.freeze({ state: "held" as const, holder: existing });
        }
        const tookOver = existing !== undefined && existing.state === "held"
          ? DuoCeremonyLeaseTakeoverSchema.parse({ generation: existing.generation, holder: existing.holder })
          : null;
        const lease = DuoCeremonyLeaseRecordSchema.parse({
          credentialKey: request.credentialKey,
          generation: (existing?.generation ?? 0) + 1,
          holder: request.workerId === undefined ? { commandId: request.commandId, system: request.system } : { workerId: request.workerId, system: request.system },
          state: "held",
          acquiredAt: request.now,
          expiresAt: new Date(nowMs + request.ttlMs).toISOString(),
          version: (existing?.version ?? 0) + 1,
          createdAt: existing?.createdAt ?? request.now,
          updatedAt: request.now,
        });
        writeDuoCeremonyLease(connection, lease, existing === undefined ? "insert" : "update");
        const token = connection.mintCeremonyToken({
          credentialKey: lease.credentialKey,
          generation: lease.generation,
          holder: lease.holder,
          expiresAt: lease.expiresAt,
        });
        return Object.freeze({ state: "acquired" as const, lease, token, tookOver });
      });
    },
    release: (input: Readonly<{ token: unknown; now: string }>): DuoCeremonyLeaseReleaseOutcome => {
      if (!isDuoCeremonyLeaseToken(input.token)) {
        throw new Error("Duo ceremony lease token was not minted by the Duo ceremony lease store; refusing to release");
      }
      const token = input.token;
      const now = IsoInstantSchema.parse(input.now);
      return connection.withAuthorityTransaction(() => {
        connection.retireCeremonyToken(token);
        const current = readDuoCeremonyLease(token.credentialKey);
        if (current === undefined) {
          throw new Error(`Duo ceremony lease generation ${String(token.generation)} has no row to release; the token names a lease authority never wrote`);
        }
        if (current.generation !== token.generation || current.state !== "held") {
          return DuoCeremonyLeaseReleaseOutcomeSchema.parse({ state: "superseded", current });
        }
        const released = DuoCeremonyLeaseRecordSchema.parse({
          ...current,
          state: "released",
          releasedAt: now,
          version: current.version + 1,
          updatedAt: now,
        });
        writeDuoCeremonyLease(connection, released, "update");
        return DuoCeremonyLeaseReleaseOutcomeSchema.parse({ state: "released", lease: released });
      });
    },
    get: (credentialKey: string) => readDuoCeremonyLease(FingerprintSchema.parse(credentialKey)),
    list: () => connection.prepare("SELECT * FROM auth_leases ORDER BY credential_key").all()
      .map(row => connection.parseNativeRow("auth_leases", row, DuoCeremonyLeaseRecordSchema)),
  });
}
