# SQLite storage

Use the operation's entry file before opening the live database implementation.

| Job | Entry |
| --- | --- |
| Live authority | `authority-database.ts` opens and transacts on the writable authority. `authority-repositories.ts` defines its repository ports, and `authority-connection.ts` owns writable connection policy. |
| Dashboard reads | `dashboard-read-host.ts` manages read lanes. Lane entries call `runReadLaneWorker` from `dashboard-read-lane-worker.ts`; the dashboard supplies `../../app/composition/dashboard/read-lane-entry.ts`, which binds the cancelled-save audit reader. |
| Stored-run reads and continuations | `run-store-contracts.ts` defines the run-store seam, `run-continuation.ts` authenticates retained continuations, and `timeline-repository.ts` persists ordered events. |
| Workbook library | `workbook-library-repository.ts` owns keyed writes and library receipts. |
| Inspection, backup, and restore | `index.ts` exposes the doctor, backup, and offline restore services and their contracts. Use `authority-stopped-reads.ts` for identified stopped snapshots and inventories. |
| Schema upgrades | `migrations.ts` defines forward migrations and `authority-upgrades.ts` applies them through stopped upgrade custody. |

Keep durable mutations behind the owning repository and share the existing connection policy.
Admit complete stored evidence and preserve the committed change-log cursor rules for peer writes.
Use a stopped inspection or upgrade path when the database version is outside live admission.
Persist new versioned shapes through the migration owner and prove writes against native SQLite.

## Checks

Select the affected files in GitHub Actions.

- Authority and peer changes: `tests/backend/storage/sqlite/authority-database.change-log.integration.test.ts`
  and `tests/backend/storage/sqlite/authority-database.native-admission.test.ts`.
- Durable writes: `tests/backend/storage/sqlite/authority-database.write-transitions.integration.test.ts`
  and `tests/backend/storage/sqlite/authority-database.atomic-write-outbox.integration.test.ts`.
- Migrations and recovery: `tests/backend/storage/sqlite/migrations.sqlite-authority-database.integration.test.ts`
  and `tests/backend/storage/sqlite/storage-doctor.integration.test.ts`.
- Storage boundaries: `tests/architecture/storage/sqlite-authority-boundary.test.ts` and
  `tests/architecture/storage/no-lifecycle-sql-outside-the-adapter.test.ts`.
