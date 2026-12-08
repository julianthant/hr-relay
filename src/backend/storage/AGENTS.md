# Backend storage

Storage owns local authority, credentials, artifact persistence, timeline databases, and offline
maintenance. Find the caller's entry below before opening the SQLite implementation.

| Job | Entry |
| --- | --- |
| Admit machine and person state | `admission/bootstrap-admission.ts` prepares the machine root. `admission/admission.ts` binds the runtime to the selected authority and settings; callers obtain admissions through the static `RuntimeAdmission.issue` facet and reach its scope and path checks, machine lease, browser registry, profile admissions and registration, authority restore, pending logout, profile upgrade and backup, stopped-maintenance, flat-store and incomplete-profile admissions and verified copies through the `checks`, `machine`, `browserRegistry`, `profiles`, `restore`, `logout`, `upgrade`, `stopped` and `copies` facets. |
| Resolve browser custody | `browser-roots.ts` admits scoped browser roots and records launch and closure evidence. |
| Read or write credentials | `configuration/credential-store.ts`, `configuration/duo-credential-store.ts`, and `configuration/chatgpt-credential-repository.ts` expose the purpose-specific stores. |
| Publish or read artifacts | `artifacts/artifact-sink.ts` defines sink contracts. `artifacts/server-verified-artifact-reader.ts` checks retained artifacts at read time. |
| Commit and read timeline events | `events/log-writer.ts` owns thread lifecycle and commit acknowledgements. `events/timeline-reader.ts` serves retained timeline reads. |
| Open or inspect a database | Use the [SQLite guide](sqlite/AGENTS.md) for live authority, read lanes, and stopped inspection. |
| Start, upgrade, or back up registered people | `maintenance/startup-person-stores.ts` owns startup orchestration, `maintenance/upgrade.ts` owns stopped upgrades, and `maintenance/shutdown-backup-launch.ts` owns shutdown backup. Composition binds their runtime ports in `../app/composition/startup-person-stores.ts` and `../app/composition/shutdown-backup.ts`. |

Keep the state root, settings, and authority database bound to the same admitted owner. Use
`private-path.ts` and `file-identity.ts` for retained-file operations. Validate the exact owner and
resource membership at the operation boundary. Supply the browser closure port from runtime when
maintenance must prove browser custody.

- Before merging an authority schema change or starting live verification on it, prove upgrade and sign-in on an isolated copy of an operator store.
- Before running a store-copy rig, block refresh of credentials copied from the live profile, bind browser launches and profile paths to the copy, and reset stale browser state only inside the copy.

## Checks

Select the affected files in GitHub Actions.

- Admission and startup: `tests/backend/storage/admission/bootstrap-admission.integration.test.ts` and
  `tests/backend/storage/admission/admission.profile-storage.integration.test.ts`.
- Stopped maintenance: `tests/backend/storage/admission/admission.offline-maintenance.integration.test.ts`
  and `tests/backend/storage/maintenance/clean-shutdown-backups.test.ts`.
- Timeline persistence: `tests/backend/storage/events/log-writer.integration.test.ts`.
- Authority changes: see the [SQLite checks](sqlite/AGENTS.md#checks).
