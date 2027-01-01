# Storage admission

Enter through the folder's top-level modules. `admission/` and `installation/` are private owners.

| Job | Entry |
| --- | --- |
| Machine startup | `bootstrap-admission.ts` prepares the machine root. |
| Runtime admission | `admission.ts` binds the runtime to the selected authority and settings. Obtain admissions through the static `RuntimeAdmission.issue` facet. Enter direct stopped machine-control upgrades through `acquireStoppedProfileControlUpgrade` here. `admission/` holds the modules behind each facet. |
| Admission identity | `admission-identity.ts` owns issued identity membership and the shared profile browser-root refusals. Register identities only in the `RuntimeAdmission` constructor. |
| Installation leases, locator and registry | `installation.ts` exposes them from `installation-runtime.ts`, `installation-locator.ts` and `installation-registry.ts`; `installation/` holds the control, registry, layout and stopped operation owners. |
| Authority recovery | `installation-recovery.ts` owns restore schemas, journal reads, stage transitions and root entry names. It checks issued leases and inspects flat installation roots and file witnesses for offline maintenance. Its stopped maintenance check verifies custody and rereads the locator before browser conversion. `lost-store.ts` checks the database before admitting recovery. |
| Process and listener lifetime | `lifetime-lock.ts` binds the workspace and stopped operations, `listener-lifetime.ts` owns listener transfer and child shutdown, and `worker-lifetime-lock.ts` receives the inherited listener. |

## Checks

Use the [storage checks](../AGENTS.md#checks). Add
`tests/backend/storage/admission/installation.login-removal.integration.test.ts` for stopped
installation changes and `tests/architecture/storage/admission-identity.test.ts` for identity changes.
