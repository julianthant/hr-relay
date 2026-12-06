# Backend application assembly

App binds implementations to process, profile, and browser admission. Start at the assembly entry
for the process or resource you need.

| Job | Entry |
| --- | --- |
| Start the CLI runtime | `composition/runtime-composition.ts` dispatches registered composers and owns the process lifetime. `bootstrap/secure-env-bootstrap.ts` is the executable bootstrap. |
| Assemble the dashboard or worker | `composition/dashboard/compose.ts` exposes the dashboard runtime and application factories. `composition/worker-compose.ts` exposes the worker runtime. |
| Serve a seeded dashboard preview | `bootstrap/preview-dashboard.ts` opens the admitted temporary store read-only and mounts the preview's existing dashboard read routes. |
| Bind profile and stopped storage | `composition/storage-compose.ts` binds selected profile storage, profile runtime, and stopped storage commands. `composition/startup-person-stores.ts` and `composition/shutdown-backup.ts` bind the respective maintenance ports. |
| Resolve paths and configuration | `config/launch-workspace.ts` checks host workspace paths and preview launch values. `config/runtime-isolation.ts` binds the installed profile and `config/resolve.ts` resolves runtime config. |
| Admit launch and test input | `preflight/runtime-admission.ts` checks runtime launch and `dry-run/manifests.ts` validates rehearsal inputs. |
| Register workflow, task, and test contracts | Use the [registry guide](registries/AGENTS.md) for exact import paths and bindings. |

Keep composition focused on wiring ports. Put transactions and domain rules in their owning services
or repositories. Read environment through the bootstrap and typed config. Keep dashboard and worker
composers bound to the same registered runtime identity and preserve startup/unwind order.

## Checks

Select the affected files in GitHub Actions.

- Process lifecycle: `tests/backend/app/composition/runtime-composition.test.ts` and
  `tests/backend/app/composition/runtime-composition.startup-signals.integration.test.ts`.
- Dashboard admission: `tests/backend/app/composition/dashboard/compose.start-admission.integration.test.ts`
  and `tests/backend/app/preflight/runtime-admission.integration.test.ts`.
- Composition boundaries: `tests/architecture/app/composition-wiring-only.test.ts` and
  `tests/architecture/app/composition-reads-no-environment-leaf.test.ts`.
