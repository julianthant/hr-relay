# Clock, configuration, and secrets

Relay resolves ordinary settings into immutable run configuration. SQLite owns saved settings and
snapshots. The independent credential store owns protected values and ChatGPT account credentials.
Installation admission owns the active storage roots. None of these authorities substitutes for another.

## Owners

| Contract | Enforcing module |
| --- | --- |
| Wall time, monotonic elapsed time, local dates, and fiscal years | `src/rules/time/clock.ts` |
| Configuration grammar and defaults | `src/models/config/schema.ts` |
| Route keys, endpoint schemas and path fields | `src/models/config/config-fields.ts` |
| Settings membership and source classification | `src/models/config/catalog-rows.ts` defines the rows. `src/models/config/catalog.ts` validates them. |
| Settings resolution, provenance, and fingerprint | `src/backend/app/config/resolve.ts` |
| Filesystem defaults | `src/backend/app/config/runtime-paths.ts` |
| Saved settings, command and audit authentication | `src/backend/storage/sqlite/settings-storage.ts` |
| Settings initialization and activation | `src/backend/storage/sqlite/settings-activation.ts` |
| New-run and retained-run snapshot selection | `src/backend/runs/settings/run-settings.ts` |
| Protected names, value schemas, and marked patches | `src/models/config/protected-settings.ts` |
| Credential access | `src/models/config/secrets.ts` checks availability and reads protected values through `src/models/config/secret-source.ts`. |
| Private credential persistence | `src/backend/storage/configuration/credential-store.ts` |
| Shared credential file safety | `src/backend/storage/configuration/credential-safe-file.ts` |
| Installation identity, current locator, ownership witnesses, and forward layout journal | `src/backend/storage/admission/installation.ts` |
| Lifetime and path-specific storage capability | `src/backend/storage/admission/admission.ts` |
| Entrypoint admission and secure bootstrap | `src/backend/storage/admission/bootstrap-admission.ts`, `src/backend/app/bootstrap/secure-env-bootstrap.ts` |

[Execution and sessions](execution-and-sessions.md) owns browser leases, Duo ceremonies, and shutdown.
Browser probes run through `runtime/browser/native-browser.ts` under the registry authority in
`storage/browser-roots.ts` and the existing admission and native root lifetime. The stopped control converter records its browser plan before native probing and performs
credential assessment after actual browser closure. Ordinary bootstrap has no probe child selector.
[Operator trust](operator-trust.md) owns capture, classified local evidence, and outbound data.
[Stores](stores.md) owns the table catalog. [Guards and tests](guards-and-tests.md) owns verification.

## Clock

`Clock` exposes `now(): Date`, `nowMs(): number`, `monotonicMs(): number`, `todayLocal(): string`,
`timeOfDayCode(at?: Date): string`, and `fiscalYear(at?: Date): number`.
`systemClock` is frozen. Its wall reads use `new Date()` and `Date.now()`; its elapsed read uses
`performance.now()`. Wall instants serialize as ISO timestamps. Process-monotonic readings measure
budgets and durations and are not serialized as wall instants.

`todayLocal()` returns `YYYY-MM-DD`. `timeOfDayCode()` returns local `HHMMSS`.
`localDatePart(at)` and `formatTraceTimestamp(at)` are pure formatters.
The fiscal year runs July 1 through June 30 and takes the ending calendar year's number.
Calendar days are Pacific days whatever zone the machine is set to. `PACIFIC_TIME_ZONE` in
`src/models/dashboard/search-calendar.ts` is the one definition of that zone. The stored and summary
run day, the queue, calendar, notification, OCR-member and data days and the calendar's today all
read `searchPartitionDay`; Analytics day buckets, the served `serverClock.zone` and Separations'
Pacific calendar day read the constant. `todayLocal()`, `timeOfDayCode()` and `localDatePart()` read
the process zone; timeline `retentionDate` writes and the timeline prune keep it.
`machineMonotonicMs()` uses `process.hrtime.bigint()` for backend IPC deadlines that need one
machine-wide monotonic basis across processes.

`capturedInstantClock(instant, elapsed = systemClock)` validates an ISO instant and fixes its wall
readings to that instant. Each `now()` returns a fresh `Date`; elapsed readings still use the supplied
monotonic clock. Invalid input throws `RangeError` with `captured-instant-clock: invalid ISO instant`.
The fixed-layout activation transaction uses its recorded instant when completing or replaying publication.

`manualClock(at, initialMonotonicMs = 0)` returns a `TestClock` with independent `advanceWall`,
`advanceMonotonic`, and `setWall` controls. The `clock-single-source` architecture guard confines
host-clock reads to `src/rules/time/clock.ts`; `manual-clock-test-only` prevents production use of
`manualClock`. Parsing an existing instant with `Date.parse` or constructing a `Date` from an
existing value does not read the host clock.

## Configuration resolution

`resolveConfigWithProvenance(settingsInput, hostFacts, clock = systemClock, runtimeStoragePair?)`
returns `{ config, provenance, fingerprint, preferences, preferencesFingerprint }`. It has no environment override parameter.
`SettingsOverrideInputSchema` parses a sparse ordinary settings object, defaulting an omitted input
to `{}`. `HostConfigFactsSchema` accepts only `{ primaryDisplay: { screenWidth, screenHeight } | null }`.
The resolver supplies runtime paths and host display defaults, merges ordinary settings, then parses
the complete result through `ConfigSchema`.

Ordinary settings take precedence over defaults. `ConfigProvenanceSchema` contains only `settings`
and `default`; provenance describes values and does not control runtime decisions. The resolver
compares the populated config leaf paths with provenance keys and throws
`config provenance is not bidirectionally complete` if they differ.
`fingerprint` is SHA-256 over `canonicalJsonStringify(config)`. Person appearance and shell settings live in the
strict `preferences` sibling of each canonical snapshot, authenticated by `preferencesFingerprint`.
Execution configuration, accepted snapshot IDs and run fingerprints do not change when preferences
change. `person-preferences.ts` owns theme, animations, the selected workflow, keyboard shortcuts, sleep and close behavior, notifications, and Assistant preferences. Sparse `preferences.*` overrides are ordinary person settings with the same command,
revision and backup coupling as other saved values. The stopped schema-16 conversion adds neutral
preferences to accepted snapshots and updates initialization schema identities and their exact
command/audit digests; ordinary snapshot readers require the current fields. No browser preference
is imported.

`ConfigSchema` has fourteen groups: `actor`, `urls`, `timeouts`, `paths`, `annualDates`, `display`,
`performance`, `ocr`, `browserHealth`, `browser`, `concurrency`, `daemon`, `features`, and `providers`.
Every group except `paths` has contract defaults. `ConfigPathsSchema` requires nine absolute paths.
The browser-safe schema imports no Node filesystem implementation. Runtime defaults belong to
`runtime-paths.ts`, rather than a browser stub or polyfill.

`SETTINGS_CATALOG` is a parsed, recursively frozen 80-row registry. Each row names its `key`,
`schema`, `defaultKind`, `editability`, `sensitivity`, `restartScope`, `sourceClass`, and consumers.
The active source classes are `ordinary-settings`, `protected-store`, `derived-host`, and
`runtime-isolation`. The catalog validates source and sensitivity pairings, unique keys, and the
single machine-credential exception `duoWebauthnCredential`.
`ordinarySettingsObject` generates the ordinary schema membership from catalog rows and refuses a
missing schema reference. `EditableSettingsOverrideSchema` and `SettingsOverrideSchema` are the
same schema. `actor.id`, `paths.stateRoot`, and `paths.artifactRoot` are outside the ordinary editor.

The catalog's `currentSource`, `targetSource`, and `restartScope: generation` metadata do not create
file or environment authorities. Current runtime activation is implemented by `settings-service.ts`;
editor rows report `new-runs`, or `next-idle` for daemon cadence.

### Config keys and defaults

`src/models/config/schema.ts` assembles these keys from the schemas in `config-fields.ts`. Numeric values are
positive integers unless a row says otherwise.

| Group | Keys and contract defaults |
| --- | --- |
| `actor` | Fixed `id: LOCAL_OPERATOR_ACTOR_ID`; `label: "Local operator"` |
| `timeouts` | `navigationMs: 15000`, `longNavigationMs: 30000`, `ukgNavigationMs: 60000`, `taskMs: 180000`, `sessionAcquireMs: 60000`, `duoCeremonyLeaseGraceMs: 20000`, `transactionMs: 300000`, `duoApprovalSeconds: 180`, `duoApprovalCrmSeconds: 60`, `retryDelayMs: 5000` |
| `annualDates` | `{}`; keys match `FY` followed by four digits |
| `display` | `screenWidth: 2560`, `screenHeight: 1440`, beneath the detected host display and explicit override |
| `performance` | `navigationRetries: 10`, `separationTerminationWindowDays: 14` |
| `ocr` | `secondOpinionMax: 5`, `pageMaxWaitMs: 120000`, `tier1PatienceMs: 90000`, `pageConcurrency: 0`, `disambigConcurrency: 4`, `suggestConcurrency: 4`, `backoffBaseMs: 2000`, `backoffCapMs: 60000`, `maxValidationRetries: 1`; `pageConcurrency` and `maxValidationRetries` allow zero |
| `browserHealth` | `monitorTickMs: 30000`, `maxAutoRefresh: 10`, `maxReopen: 3`; the latter two allow zero |
| `browser` | `headless: true`, `closeProofMs: 15000` |
| `concurrency` | `defaultWorkers: 4` |
| `daemon` | `idleMs: 900000`, `idleRepollMs: 30000` |
| `features` | `debugScreenshots: false`, `duoWebAuthn: true` |
| `providers` | `geocodeCensus.timeoutMs: 15000`, `geocodeNominatim.timeoutMs: 15000` |

The remaining provider config controls invocation timeouts for `geocode.census` and
`geocode.nominatim`. There are no provider API-key pools, model chains, quota budgets, or AI-advisory
config groups. OCR settings are configuration grammar, not proof of a connected OCR provider.

### Routes and instance selection

`CONFIG_ROUTE_SCHEMAS` and `CONFIG_ROUTE_KEYS` expose the same closed route sets used by drivers.
Each configured system has a `prod` object. A route override replaces the complete object, so a
partial production route set fails schema validation.

| Config system key | Route keys |
| --- | --- |
| `kuali`, `newKronos`, `onbase`, `oldKronos`, `servicenow`, `sharepoint` | `entry` |
| `crm` | `entry`, `onboardingSearch`, `ucPathEntrySheet`, `onboardingHistory`, `idocsViewer` |
| `ucpath` | `login`, `smartHr`, `jobSummary`, `personalData`, `personProfile` |
| `i9` | `entry`, `app` |

The concrete production URL defaults live in `schema.ts`; saved `urls.<system>.prod` values can
replace them. The ordinary schema still accepts sparse `test` members, but the resolver ignores
those members and the command service refuses patches that edit them. `mergeSettingsPatch` removes
stored test-route members on a subsequent settings write. `ConfigSchema` and stored snapshots have
only `prod` routes.

`RequestedInstanceSchema` retains the exact system IDs `ucpath`, `crm`, `onbase`, `kuali`,
`servicenow`, `i9`, `new-kronos`, `old-kronos`, and `sharepoint`, with `prod` or `test` values.
`resolveInstances` and start planning refuse a requested `test` instance; undeclared system requests
also refuse. Omission selects `prod`. `resolveSystemEntryUrl` and `resolveSystemLoginUrl` refuse
non-production selection. UCPath login uses `urls.ucpath.prod.login`; its task entry uses `smartHr`.
`listSystemEntryHosts` reports test availability as `{ state: "not-provisioned" }`.
Dry run is a separate workflow behavior and does not select a sandbox route.

### Host display defaults

`src/backend/app/host/primary-display.ts` probes macOS logical display resolution with
`system_profiler`, Windows primary bounds with PowerShell, or X11 primary bounds with `xrandr`.
The observation is `detected` or `unavailable`; malformed tool output throws.
`src/models/config/host-display.ts` publishes `HRAUTO_HOST_PRIMARY_DISPLAY` as `<width>x<height>` or
`none` once per process tree. An existing publication is validated and retained without a new probe.
The installed Windows app publishes Electron's primary display size when it starts the backend, so the
backend does not run the PowerShell display probe.

`hostAwareResolutionEnvironment` in `secrets.ts` is the permitted environment publication entry.
`hostConfigFacts` decodes only this publication. A null observation uses `DEFAULT_DISPLAY`;
a saved display object overrides both dimensions together. A half display object fails the ordinary
schema. The host observation remains process-scoped and is not persisted as an ordinary setting.

## Saved settings and activation

The native `settings` table has the singleton `id='current'`. Its `AppSettingsSchema` payload holds
initialization, saved settings, and active snapshot identity. `settings_snapshots` stores immutable
resolved config records. `settingsCurrent` and `runtimeConfig` are repository interfaces over this
one row, not separate tables or JSON files.

`readAppSettings` authenticates indexed row identity, initialization command and audit, saved command
and audit, and exact snapshot ID and fingerprint. Missing current settings with command or snapshot
history throws `settings-current-missing-with-history`. Missing or corrupt authority never becomes
an empty settings object. `readSettings` uses revision one only before durable settings history and
reports the current `SETTINGS_SCHEMA_HASH`. `readBootSettings` refuses missing active runtime
identity when durable settings or snapshot evidence remains.

The `settings/apply-settings` command uses `expectedRevision`, `settingsSchemaHash`,
`patchFingerprint`, and `patch`. A patch maps admitted leaf paths to `{ set: value }` or
`{ clear: true }`. Clear removes the override, so later resolution uses its default or leaves an
optional value absent. `SETTINGS_SCHEMA_HASH` derives from the editable schema;
`deriveSettingsPatchFingerprint` authenticates the canonical patch.

`src/backend/runs/commands/settings-service.ts` rejects retired test-route edits, schema mismatch,
and patch fingerprint mismatch before ordinary application. Under the kernel's SQLite transaction,
it checks the expected revision, merges the patch, resolves the complete candidate, validates
changed browser and Duo paths, and checks the 1,048,576-byte ordinary document bound. It inserts the
new snapshot and activates it. `settings-command.ts` journals the command and audit and advances saved
settings before the same transaction commits. Failure rolls back ordinary activation and journal
changes. An ordinary success returns `restartRequired: false`.
If SQLite cannot acquire the writer before the Settings transaction starts, the command returns
`DATABASE_WRITER_UNAVAILABLE` with HTTP 422. The operator can retry the same command after the
writer becomes available.

`authenticateSavedSettings` binds the whole command and audit to the saved revision and fingerprint,
including result, affected target, version change, and commit time. A settings save is not proven by
a revision alone. Relevant refusals include `schema-mismatch`, `patch-fingerprint-mismatch`,
`not-editable`, `invalid-value`, `cross-field-invalid`, `document-too-large`, and revision conflict.
Exact command replay returns its recorded result rather than applying a new patch.

`selectNewRunIdentity` selects the active committed snapshot inside the caller's planning or creation
transaction. `selectRunSettings` authenticates a retained run's snapshot and throws
`run-settings-snapshot-mismatch` on missing or mismatched evidence. Existing runs retain their
`configSnapshotId` and `configFingerprint`. `reviewedRunSettingsCurrent` compares an unaccepted
plan's snapshot with the active snapshot; a changed selection requires new review. Accepted replay
precedes this check and keeps its original result.

`StoredConfigSchema` strips live group defaults and requires every current group and required leaf.
`ConfigSnapshotRecordSchema` verifies SHA-256 over the exact stored config.
`ConfigSnapshotWriteSchema` is the same current schema. There is no historical snapshot-generation
reader or leaf backfill. The insert-only `settings_snapshots` protections in `migrations.ts` preserve
captured evidence.

`RuntimeConfigClaimTokenSchema` contains `generation`, `settingsRevision`, `settingsFingerprint`,
and `configFingerprint`. Activation advances `generation`; credential edits do not.
`createSettingsRuntimeReader` reports `current` or `restart-required` by comparing resolved saved
identity with the authenticated active identity. The latter state reports a saved-versus-active
mismatch, not a requirement on every ordinary save.

### Assistant model choice

On development and staging copies, **Settings › General › Assistant › Connection** switches the next
Assistant turn and OCR operation between Subscription and API key. `OPENAI_API_KEY` in the
operator's `openai-api-key.env` under `~/.config/relay/` is the key's only home. The file must have mode `600`.
Each restart selects API key when the file contains a usable key and Subscription otherwise.
The choice stays in dashboard process memory. A copy worker reads the current choice over its
parent IPC channel and reads the key file locally when it needs the API key. The key stays in
the process using it. Production uses the ChatGPT account service.

`POST /api/v1/settings/chatgpt-account/assistant-key` saves, replaces or removes the key. It is
write-only: replies carry the current choice, whether a usable key exists and whether the key file is refused, never
the key, a part of it or a hash. A save trims both ends and refuses text with white space inside
without a request to OpenAI. It then lists the models with the new key. A refused key (`CHATGPT_KEY_REFUSED`) and a check without
an answer (`CHATGPT_KEY_UNCHECKED`) keep the earlier key. `CHATGPT_KEY_UNSAVED` means that the change was not
confirmed. The earlier key stays when the write fails before the rename. When the folder sync or the readback
fails after it, the file already holds the change. A body that is not JSON or is over 8 KiB gets status 400.

`apiKeyProblem: "CHATGPT_KEY_FILE_REFUSED"` in the choice means that Relay cannot use the key file or its folder, so it
never looks like a missing key. A linked or unsafe folder gives this code even when it holds no key file. A save then
stops before the new key is checked. Removing works when the file is the operator's own regular file with one name,
whatever its mode. Other lines move to a new file with mode `600`. A failed removal leaves the old file and its mode as
they were, so Relay still refuses that key. The reply is then `CHATGPT_KEY_NOT_REMOVED`, and the operator deletes the key
in `~/.config/relay/openai-api-key.env` by hand or repairs the folder.

The file is replaced in one rename and keeps its other lines. The key line keeps its `export` and loses a comment
after the key. A save stops when another copy changed the key during
the check. When two copies write at the same moment, the last rename wins. A crash before the rename can leave the
new key in a hidden draft with mode `600` beside the file, and the next save or removal deletes it. A key that runs
over more than one line, and a file with bare carriage returns, are refused and stay unchanged, because an edit could
leave a part of the key behind. Linked files, linked folders and other owners are
refused, and a file with wider permissions can only have its key removed. A new folder gets mode `700`. An existing folder is accepted unless others can write to it.
Saving selects API key and removing selects Subscription.

The dashboard and its workers read the file at the start of each turn and OCR operation, so a change needs
no restart and reaches every running copy. Work already running finishes with the key it started with. A copy using
the API key moves to Subscription when the key is removed elsewhere, and refuses new work when the
file exists but cannot be trusted.

The `assistant_model_preference` singleton is separate from Settings, grants and account
credentials. Its repository authenticates the current row against command/audit history. Only a
history-free absence resolves the canonical default model and effort at revision zero. Missing,
corrupt, substituted or rolled-back authority refuses; it never resets to a default.

The operator-only preference command uses request-local preparation by the selected profile and
account owners, then exact revision CAS and authenticated command/audit settlement. Selection may
read the public catalog through the real consented/scoped account before verification; this proves
availability only and issues no inference proof. Same-command replay returns its historical result
without reapplying or rewinding a newer choice. A committed result followed by lost currentness stays
unknown; it is not rolled back or reported as a zero-effect refusal.

Each assistant turn uses the selected person's saved model and effort as read at its start, rechecks
that saved choice and the account authority before every provider request, and refuses with
`ASSISTANT_MODEL_CHANGED` once either changes. There is no capability probe or verification witness; a
turn that gets no reply is the failure signal.

Before an effect, an actual account/source closure failure keeps its named failure rather than being
masked by cancellation. An already-entered canonical action retains UNKNOWN priority. Account closure
uncertainty stays private and retained: later policy capture is absent/unverified, while another
verification or selection refuses the named sticky uncertainty before more I/O. No private resource
owner or credential enters the dashboard response.

The shared Responses transport records failures through the existing local debug-event writer,
bound by dashboard or worker composition. `chatGptInference` retains only closed operation, failure
path, media-type classification and allowlisted provider-code values; unknown codes become `unknown`.
The HTTP status is retained when received. Headers, prompts, response text, tokens and account
identifiers are excluded. Development stderr mirrors the same metadata. HTTP `error.code` and
`detail.code`, and streamed error codes, distinguish usage limits, unavailable models and rejected
Relay requests. A diagnostic write failure is visible and never clears resource-closure uncertainty.
The transport observation captures status, media-type classification and body presence before
response wrapping, plus native/injected source, redirect state and expected/other/missing target
classification. The delivered response separately retains body presence and media type. No URL is retained.
Stream diagnostics retain the first 256 allowlisted event names in order and mark truncation.
Completed-event shape records at most 128 paths and value types, to depth eight; array indices become
`[]` and unknown keys become `*`. Up to 16 validation issue paths and closed issue codes identify
terminal-schema failures. Shape fields never retain values or string lengths, and unknown event names
become `unknown`. The existing writer persists and mirrors this metadata.
Authentication failures before inference record closed refresh, discovery, key, signature and claim
stages. Assistant model discovery records its own request/body/schema stage and a closed JSON failure
reason (missing body, read, size, UTF-8 or JSON). Catalog failures use `CHATGPT_MODELS_UNAVAILABLE`;
they do not claim that sign-in verification failed. Model catalogs include provider instruction
metadata and have a separate 2 MiB decoded-body budget. The reader counts actual streamed bytes,
independent of Content-Length; the 256-model schema, field limits, visibility and order remain
validated. Auth, token, discovery and JWKS JSON retain their 64,000-byte budget.
Successful inference accepts `text/event-stream` or an absent Content-Type only after bounded SSE
decoding, a valid `response.completed`, and operation-specific output validation. Explicit other
media types, malformed bytes, incomplete streams and inconsistent output remain refused.
An optional `[DONE]` marker may follow `response.completed`. An earlier marker ends the request
with delivery uncertain, even if more events follow.
The completed event supplies terminal success when its optional response status is absent; an explicit
status must be `completed`. IDs, model, output and error/incomplete consistency remain validated.
Output comes from finalized `response.output_item.done` events, ordered by their declared indices.
Each item must match its added identity and kind, and all added items and content parts must finish.
Text and function-argument done events must agree with their finalized items and streamed deltas.
Collection remains within 32 output items, eight content parts per message and the operation's byte
limit. `response.completed` supplies the terminal marker and status; its output may be empty, but
nonempty output must agree with the finalized items. Missing done items, duplicates, orphan indices,
identity changes and inconsistent content remain refused before output acceptance or usage settlement.

### Paths and validation

`runtime-paths.ts` resolves defaults against the process working directory and memoizes the default
browser profile root. Entrypoint installation admission derives its workspace from the module path.
The admitted storage pair supplies `paths.stateRoot` and `paths.artifactRoot` to the resolver; it also
supplies the default browser root `<stateRoot>/browsers`. A saved browser root can override that value.

| Path | Default |
| --- | --- |
| `paths.reportsDir` | `<stateRoot>/files/reports` |
| `paths.downloadsDir` | `<stateRoot>/files/downloads` |
| `paths.onboardingDocsDir` | `<stateRoot>/files/onboarding` |
| `paths.i9CheckTrackerPath` | `<stateRoot>/files/reports/i9-check-tracker.xlsx` |
| `paths.stateRoot` | Admitted installation root, initially `.tracker/data` |
| `paths.artifactRoot` | Admitted installation root, initially `.tracker/data/artifacts` |
| `paths.browserProfileRoot` | Admitted `<stateRoot>/browsers`, or the isolation default `.tracker/data/browsers` without an admitted pair |
| `paths.duoCredential` | Retained deployment fact in accepted configuration snapshots; no credential reader or picker |
| `paths.duoExtensionDir` | Absolute `fast-duo` source folder with `workflow-manifest.json` |

The first four paths and extension path are ordinary settings. State, evidence, and browser roots are fixed. `paths.browserProfileRoot` remains in serialized settings and accepted command history; new edits refuse, and the resolver requires the admitted person root. `paths.duoCredential` remains in the strict serialized configuration and catalog because accepted snapshots and their fingerprints retain that deployment fact. New edits refuse as a retired input; it grants no file access, picker or authentication authority. Removing the persisted field requires the complete snapshot forward conversion.

A stopped copy keeps the source's active settings until its first start. For a marked copy of installed Development opened with
`copy-signin.ts --skip-queued-restore`, `scripts/profiles/copy-signin-clone.ts` activates the unchanged saved settings against the copy's
own roots when the active browser root is exactly the one Development uses for that person. It runs after the upgrade, backup and startup
classification and before the workspace opens. An empty registry stops the launch before the CLI can start or resume workspace creation.
The launcher acts only for the copy's sole registered person while they are selected and their sign-up is complete. Several people, a stale selection, a wiped person, an open sign-out or a
held person get the workspace's own refusal. Every guarded start checks admission holds and saved paths before comparing browser roots.
Only a shutdown hold can remain. Saved folders and the tracker must use canonical paths inside the copy. Existing directories along each
path must pass the same ancestry checks as the copy. The tracker can be absent or a regular file with one link. Missing folders are
allowed. The default extension still comes from the installation. Starts without the flag skip this step. Every other outside browser root still fails with `PROFILE_BROWSER_ROOT_REFUSED`.

`ordinary-path-validator.ts` validates the owned unpacked MV3 extension directory and manifest. The native picker accepts ordinary folders, tracker files, and the extension directory; state, evidence, and browser roots are absent from its request schema. `OrdinaryPathValidationError` becomes `invalid-value` before snapshot activation.

`POST /api/v1/settings/path-picker` accepts `NativePathPickerRequestSchema` and returns a selected
absolute path, cancellation, or explicit unavailable result. The native picker owns dialog bounds
and field typing. A selection does not save settings or move app data. The route returns
`NATIVE_PATH_HINT_INVALID` for an invalid hint. Missing picker composition reports `dialog-failed`;
an occupied picker reports `busy`. macOS uses `/usr/bin/osascript`; Windows uses the absolute
`SystemRoot/System32/WindowsPowerShell/v1.0/powershell.exe` with one STA WinForms dialog.
Windows dialog kind and canonical initial directory travel as UTF-8 JSON on stdin to fixed
script code. Both helpers have bounded output and a 120-second limit; abort and timeout close
the helper before releasing the dialog gate. Other platforms report `unsupported-platform`.

## 6. Credential access and storage

`SECRET_SPECS` has three protected-store entries: `ucpathUserId`, `ucpathPassword`, and
`sharepointOnboardingRosterUrl`. Their shared schemas admit an ID of 1–256 characters, a password
of 1–4096 characters, and a roster URL up to 8192 characters, without trimming or coercion.
There is no stored timekeeper setting, Activity pseudonym secret or plaintext Duo credential-file capability.

The runtime input source adds the admitted profile identity to its private snapshot. Its full name
comes from the registered first and last name; initials use the first letter of every word.
Enqueue and Rerun capture the profile ID and session epoch with that name, reject caller overrides,
and keep the private name out of public input and fingerprint projections. Kuali receives the full
name and derives comment initials from it. The bootstrap actor label serves the same full name to Settings.

`requireSecret(name, source)` and `optionalSecret(name, source)` read the supplied
`ProtectedSecretSource` on every call. `createCredentialSecretSource` adapts the independent
credential store without caching its values or checking SQLite audit history for availability.
Missing entries produce `undefined` or `SecretMissingError`. Source failures become
`SecretSourceError`. `inspectSecret` returns `present`, `missing`, or `unknown`; it maps only
`SecretSourceError` to unknown and rethrows other errors. `protectedSecretRevision` returns a
value-free revision. `validateBootSecrets` currently has an empty required-at-boot set.

### Independent private credential authority

`canonical-credential-store.ts` owns three authenticated encrypted records: profile `credentials/protected.json`, profile `credentials/chatgpt-account.json`, and `machine/duo-credentials/<profileId>.json`. Thin protected, Duo and ChatGPT views validate their domain payloads and require domain revision to equal the authenticated frame revision. An absent established frame, head or native key refuses; only an authenticated initialized null frame denotes an uninitialized record.

`machine/credential-keys/<profileId>.json` is the sole external head: immutable installation/person binding, native key metadata, lifecycle and erasure generation, durable Duo counter floors, consumed request IDs and retired identities. Nested key binding must match the actual outer/path binding before native key access. The random 32-byte person key lives in the OS credential store through `credential-key-custody.ts`: service `Relay`, account `<installationId>:<profileId>`, macOS Keychain or Windows Credential Manager. Public catalog errors retain original private source causes and owners.

One `machine/credential-operations/<profileId>.json` owns active creation or erasure. Creation records planned native metadata/digest before native set, authenticates exact encrypted stages and source prefixes, and publishes the head last. Missing or mismatched prepared key custody never regenerates or adopts an unknown key. Abort can settle only its exact authenticated create prefix to finish deletion; the erased head binds the erase source plan digest before native key deletion. Counter floors and retired identities remain external to SQLite.

Canonical head and record reads check current profile access at entry and before returning authenticated values. Read-only namespace traversal retains liveness and private-path checks inside that synchronous operation; it does not repeat the profile registry and pending-operation census for each file. Publication and external-effect boundaries retain fresh current-profile checks.

The common writer uses a short cross-process nonce mutex, authenticates the current head and namespace, checks exact expected revision, stages/fsyncs/replaces, and verifies readback. Same-operation stages retain exact inode/bytes custody. Unknown descendants, unsafe ancestry/permissions/links or unexplained stages refuse. An attempted native replacement with uncertain outcome reports uncertainty and never claims rollback. Actual descriptor/database closure failures are remembered by profile admission, installation parent and native lifetime; successful rereads or safe HTTP/account projections cannot clear that custody or release the listener.

ChatGPT `withLock()` uses one durable cross-process asynchronous operation lease spanning remote awaits, separate from the short writer mutex. Its transaction is revoked on settle and exact callback errors survive successful cleanup. Raw `readAccount()` observation does not mutate credentials. A sign-in completion read serves the account its drained attempt captured. Served account GET reads call `readStatus()` and model-list GET reads call `readAssistantModels()`: both project the stored record and the last observation for the current account, without a lock, provider call or write. The guarded `POST /api/v1/settings/chatgpt-account/check` calls `checkStatus()`: an on-demand bounded models-catalog check that shares concurrent readers, renews eligible access tokens within 60 seconds of expiry, and reuses only a completed result for five minutes under exact revision, attempt generation and availability; a failed result is always checked again. Each reader cancels independently; the final departing reader aborts the shared check. Renewal keeps its existing lease and rotation validation. Profile closure and sign-out still cancel and drain owned operations. Renewal preserves quota state until completed inference proves availability. Temporary renewal failure is unavailable; a terminal refresh denial requires reconnection. Refresh, usage changes and sign-out retain CAS; close/sign-out abort and await owned inference/page/access operations. Actual response, artifact or PDF closure failures refuse sign-out and retain resources. Startup may clear only an exact prior nonce lock under genuine one-shot native workspace initialization, never ordinary PID-as-death cleanup. Unknown old lock/stage bytes remain held. The schema-1 ChatGPT payload is bounded to 64,000 bytes and contains registration plus current session, with no token history; tokens are encrypted inside the canonical frame.

Duo records hold pending/ready enrolled P256 material and exact browser scope. Backend validation requires canonical Base64, EC prime256v1 and matching public/private material. Same credential identity cannot change its key. Both onboarding and workflow use the single backend Fast Duo signer and public request/reply broker. Ready internal keys and their proved counter floors enter only the owned private CDP authenticator; they never enter the extension, HTTP or public state. Native replica signatures remain disabled, so the canonical signer retains assertion authority. Fresh platform enrollment initializes its pending key's canonical counter from the observed CDP count; an existing internal key without proved history refuses instead of adopting a floor. Every signature durably reserves a strictly advancing external counter first. Failed, crashed, cancelled and UNKNOWN attempts burn it; duplicate request IDs refuse rather than replay an allocation. The browser document token remains an exact 32-character hexadecimal `sender.documentId`, while account/operation/arm identities are UUIDs. Scope, account, origin, allowCredentials and current owner are checked before signing and after relevant awaits.

Protected payload schema-5 authenticates the schema-2 current record, value-free history, retired identities and the latest exact request. Entries remain `{valueId,value,updatedAt}`. Only the latest apply/erase request retains plaintext inside ciphertext; history contains marked operations and receipts. Current reads never run old-format migration. Apply checks expectedRevision, schema hash and command/write identity; latest exact replay succeeds, divergent/reused identities refuse, and clear removes the entry while advancing revision. Retired history remains deny-only and cannot revive a value. Documents are bounded to 16 MiB and private requests to 64,000 bytes. Settings apply commits independently before the value-free SQLite audit; failed audit cannot roll back the private commit. Protected values never enter configuration fingerprints or snapshots. The local Settings editor deliberately serves authenticated protected values; unavailable authority is unknown, never an empty default.

`storage/maintenance/protected-settings-upgrade.ts` converts schema-4 protected payloads under
stopped exclusive profile custody after a verified authority backup and browser/process closure.
The conversion removes timekeeper and pseudonym plaintext, preserves marked receipt history and
retired command/write/value identities, retires every removed value ID, and appends one migration
receipt. The scoped writer computes the authenticated conversion before publishing it. Its canonical
replacement uses the existing authenticated revision CAS, exact stage custody
and readback. Current schema-5 records are authenticated without another backup or mutation.
Startup settles recorded legacy Finish operations before converting ready profiles. A stopped exclusive capture
binds an explicit Finish to its exact operation, authenticated credential files, native identities and
runtime lifetime. Finish publication rechecks that opaque proof, its original registration receipt,
Duo evidence and key custody; it consumes the operation before conversion adds a receipt.
Other pending drafts and their owned browser roots remain for application startup recovery before
the dashboard listener binds. Recovery retains its missing-root and owned-cleanup refusals.
Stopped repair of a READY peer may coexist with another profile's pending sign-up. It retains
registration, session-generation and maintenance-operation checks, and grants
no ordinary runtime access. Startup defers profile activation until conversion completes. Ordinary
publication and credential reads remain current-format only.

Pending logout retains its captured credential source through crash reconciliation and native
settlement. Its stopped command-identity lookup authenticates document 4 or 5 without granting
ordinary reads or conversion authority; marked history and retired command IDs remain collision
owners. Even a ready registry prefix is excluded from startup conversion while its logout operation
is pending. Only after native settlement, ready publication and disposal of the stopped logout owner
does the controller acquire a new backed settings-conversion admission. UNKNOWN writes keep the
operation pending and the original credentials unchanged.
Startup attempts boot-observed logout settlement before that conversion, using the same native
process, browser, source and SQL proofs. Busy settlement remains pending. Live shared dashboard
continuation performs no credential conversion; a current-format profile can open immediately
after settlement. A schema-4 credential reader instead requests a restart for stopped conversion.
An ordinary conversion failure refuses only its profile for the current runtime lifetime and retains
its cause for local diagnostics. Successful stopped conversion clears that refusal; uncertain source
closure still stops startup and retains its owners.
Ordinary readers accept only the current schema. Stopped conversion and flat-source inspection own
the previous grammar; retained value-free receipts keep the catalog used by their original write.

Registry document 6 binds immutable installation ID and safe revision, and each row stores its timekeeper initials apart from its timekeeper name. Control 7 binds logical registry digest/revision/epoch and operation membership; marker 11 selects the current tuple and external browser-root registry. Startup under stopped exclusive custody upgrades document 3 at marker 8 forward once, seeding each row's timekeeper initials from the letters of its timekeeper name; its control intent `registry-initials-upgrade.json` lets a stop at any step finish the same upgrade, and the conversion refuses while a publication, restore journal, control upgrade or account deletion is pending. Document 4 at marker 9 then upgrades to document 5 at marker 10 the same way (intent `security-key-only-upgrade.json`): stored sign-up and re-enrol operations drop their Touch ID attempts and ceremony mechanism fields, each completion drops its Touch ID receipt, and an open operation still holding a live Touch ID attempt refuses with `security-key-upgrade-touch-attempt-in-flight`. General persisted inode/device continuity and recertification are absent. Byte-identical closed replacement keeps logical ownership; a fresh open validates the current file. Exact operation sources, stages and open descriptors retain physical checks.

Stopped control admission converts document 5 at marker 10 before opening the workspace.
It checks the registry and operation digests, installation, revision, generation and verifier
membership. More than one ready person refuses with the count. Before publishing a registered
installation's conversion, stopped maintenance verifies a credential-free SQL authority backup
for each registered person against the bound source database's identity, generation and content
fingerprint. It checks that the state and artifact roots remain the same and unused.
The authenticated `login-removal.json` evidence binds the control source, root identities,
verified person backup manifests and completed control archive identity. Before person backup,
`control-upgrade-archive.ts` checks each retained operation group against its receipt, before
files, authority manifests and exact member bytes and identities. Foreign, incomplete, changed
or unknown entries and interrupted stages refuse. Login conversion rechecks that identity before
journal publication, on resume and through final readback. An empty installation follows its own
control proof, with any completed flat-start archive verified against the recorded source.

Stopped admission accepts `.login-removal.stage` only when every byte matches the expected
authenticated evidence. It refuses retained verifier stages and authenticates each profile's
stopped-store witness with the captured seal bytes before publication and again during readback.
Missing or changed evidence and conflicting journals stop recovery and preserve the evidence.
When stopped login conversion allows first enrollment, it checks for an authenticated pin with a
null current entry, a pending first enrollment for the exact store, and no replacement or upgrade.
Any retained witness must match the pending image, and any enrollment record must name the same
person. For that exact interrupted enrollment, conversion refuses with
`stopped-store-witness-missing-initial-enrollment-interrupted` or
`stopped-store-witness-stale-initial-enrollment-interrupted`, retains the original cause, and
leaves the evidence in place. Conflicting evidence keeps its original refusal.
Recovery accepts only a matching prefix of the planned changes. It removes local login fields
from setup operations and registry rows, updates continuity evidence, moves the existing
`profile-pepper` to `authority-seal-key` to preserve stopped-store seals, and removes
`profile-verifiers.json`. Marker 11 publishes last. Verified readback precedes removal of the
control journal. Person IDs, databases, protected credentials, native keys and Duo records stay in place.

A marker-10 restore keeps its recorded document, operation inventory and original seal through
session invalidation. Startup can capture a new restore for a registered READY person with saved
credentials when the authority database is missing or unopenable and login conversion has yet to
capture its backups. The finite stopped lease binds the predecessor registry, original seal,
exact lost-store witness, canonical credential head and native browser closure. Its verified
same-person backup must match the pinned evidence. Startup settles that restore before taking
the conversion backup under a fresh stopped operation. A failed proof preserves the source.
Stopped startup finishes a registry publication only when the intended
document or operation is already on disk and the prior or published witness matches. A captured
draft abort requires the recorded erasure evidence. A captured deletion must match the remaining
files, credential custody, verifier change and browser closure before erasure continues.
Competing journals stop with `profile-login-upgrade-conflicting-journals`. A new personal
signup still in its marker-10 publication stops with `profile-login-upgrade-personal-signup-pending`.
A workspace setup in its place stops
with `profile-login-upgrade-publication-invalid`. A personal draft
that still needs registration stops with `profile-login-upgrade-unfinished-draft`,
`profile-login-upgrade-incomplete-personal-draft` or `profile-login-upgrade-registration-proof-required`.
Keep the journal and original authority together for review. Startup cannot supply missing
registration proof or create credentials. Marker 5 checks the digest of the entire version-1
signup, including credential initialization, Duo continuity and any Touch ID ceremony.
Pending setup stops with `profile-control-upgrade-operation-pending`.

Browser-root registry schema 2 stores short numeric handles with complete owner bindings. Stopped startup
runs `maintenance/browser-root-upgrade.ts` before ordinary admission. Its schema-1 forward conversion
verifies a private byte-for-byte registry backup and records intent before native browser acquisition.
Verified closure precedes journaled exclusive directory moves and exact source/stage publication.
Recovery accepts only the recorded probe phase or move prefix;
collisions, substitutions and unknown siblings refuse. Ordinary readers accept schema 2 only. The
existing Windows layout-migration custody refusal still applies; fresh installations write schema 2. Captured predecessor account-deletion and machine-control upgrade journals
finish under stopped custody with their original browser documents, paths and file/stage witnesses;
standalone conversion waits for that owner to finish. A captured automatic restore also finishes first:
its exact stopped operation retains the original registry format, paths and browser membership proof
through native closure and authority settlement. Its finite browser port expires with that journal;
conversion follows settlement. Ordinary readers require the current format. The startup-only
marker-10 lost-store admission above can capture a restore with predecessor browser evidence.
Unknown registry publication stages hold before conversion effects. Account deletion refuses retained
browser-root archives containing that person, preserving shared verified bytes and other people.

SQLite precommit proofs cover registry/key/control evidence, registry operations. Fixed-layout claims separately bind their exact external journal. Independent credential head and record publications retain their own authenticated writer checks and do not invalidate those registry proofs.

`storage upgrade --machine-control` uses the stopped three-file forward protocol. Adding `--plan`
takes stopped inspection custody before startup layout or control conversion. A plan reports
`current` or `planned` without taking backups or probing browsers. A pending conversion can
require recovery instead. Applying the upgrade inspects supported settled prior tuples and bound
SQL schemas 8 through 18 and verifies a credential-free SQL backup before canonical
key/frame/control publication. Its receipt binds exact tuple backups, encrypted credential
plans, source fingerprints and the verified SQL archive. Recovery accepts only exact recorded
source-or-published prefixes. The same held operation reads back the archived receipt and
published browser registry, registry, control and marker before reporting success. Unknown
software Duo counter history and unsupported pending journals hold before mutation.

Offline restore replaces SQLite only. It preserves current canonical head/key/generation/floors and credentials, and retains existing source/stage/suspect, settings and UNKNOWN-write proofs. Same-machine native key absence refuses. Same-person restore candidate checks bind immutable IDs, current paths, and verified manifest facts before replacement.

### Private paths on Windows

`storage/private-path.ts` is the shared privacy and flush boundary. POSIX systems use owner IDs
and mode bits. Windows loads pinned Koffi only when a native operation is needed and observes NTFS
owner SIDs, DACLs, file identity and reparse metadata through native handles. Null, malformed or
unsupported ACLs, uncertain identities and all reparse points refuse. Security observations are fresh.
Each native binding reuses one type descriptor for the 8-byte owner SID and DACL headers and decodes
the header bytes again on every read.

Application paths require the current token's owner SID. Private access is limited to that SID,
SYSTEM and Administrators; private directories also require safe inheritable ACEs. The `group-write`
and `owner-write-only` rules permit other principals to read managed data while refusing mutation.
Ancestors may be
owned by those principals or the exact TrustedInstaller service SID. Other principals may read and
traverse ancestors and create sibling directories, but cannot replace descendants or change security.
Inherit-only ACEs do not grant access to the ancestor itself. Unsupported ACE types refuse rather
than approximating their effective access.

New private directories receive a protected inheritable DACL during native creation. Existing unsafe
directories are refused. Private stages verify safe parent inheritance and the created descriptor
before writing bytes. Windows ancestry and private-file readers, lock publication and exact cleanup
retain actual bigint filesystem identities. Readers return raw `Stats` on POSIX and `BigIntStats`
on Windows; Windows metadata stability compares nanosecond timestamps. Ephemeral canonical
observations encode bigint identities as decimal strings without changing POSIX fingerprints.
Native volume serial and 64-bit
file IDs must agree with exact Node observations; unsafe numeric witnesses and unsupported 128-bit
file-ID mappings refuse. Existing persisted numeric witness formats accept only exact safe-integer
representations; capturing a higher identity refuses with `WINDOWS_PRIVATE_PATH_REFUSED` before
persistence. Credential publication, authority seal key, control-upgrade and maintenance witnesses retain this
limitation. Mixed numeric/bigint comparisons require exactly equal safe numeric witnesses.

Both isolated SQLite observers import this same policy. Their source descriptors stay in the child;
parent observations do not claim exclusive Windows source custody.

Windows allows a stopped shutdown backup only under the lifetime lock and offline operation.
The profile must pass the root checks below and the native browser probe. For each of the state,
timeline and dashboard databases, Relay holds the folder and opens the database, write-ahead log
and any empty rollback journal with read sharing only. It rejects writers, nonempty journals,
reparse points and changes to the folder, companion names, file identities, sizes or write times.
Only database and write-ahead log bytes enter the private image. SQLite rebuilds the shared memory
index there. It never opens the original for backup.

Relay repeats custody and source checks before publishing the manifest. Publication cannot replace
another file. Startup can reclaim abandoned stages and finish a verified retirement under the same
offline operation. A failed check leaves the backup pending. The checks sample open handles and
mapped views. They cannot detect every open and close between samples.

Windows refuses live export, restore, schema and control upgrades, layout migration, ready-account
deletion and diagnostic cleanup of staging files. A refused deletion leaves the session and
credentials intact. Ordinary reads, current-schema boot and unpublished signup cleanup remain available.

`proveWindowsProfileClosed` in `storage/browser-root-closure.ts` checks a registered
person under the caller’s offline operation and installation lease. It uses the root check below
for the person’s state and any registered browser directory outside it. Both checks use the same
command and file rules in the table.

The profile check requires closed launch records with no pending native action. It holds metadata
handles for the observed NTFS identities through a fresh browser probe. It then releases the handles
and repeats the root check. The installation, session, person, directory identities and registry
rows must match. Only the probe batch may advance the registry revision and generation counters.
These shared handles preserve identity while the browser opens files. They do not reserve the tree
against new visitors or authorize a later write.

| Observation | Mac | Windows |
| --- | --- | --- |
| Relay ownership | The installation lease and root maintenance operation stay held. | An exclusive admission owns the operation through a synchronous step, its extra checks and the final check, including on failure. |
| Programs | `ps` reports command lines. A root match refuses. | A match in any visible `Win32_Process` command line refuses, ignoring case and slash direction. The query receives the root on standard input. |
| Other accounts and elevated programs | Relay checks what `ps` and `lsof` expose. Missing arguments alone do not invalidate a named process. | For a missing command above PID 4, Relay queries the process with limited rights and checks its ID and creation time before and after the read. An identity mismatch refuses. For a still-hidden command in the current session, Relay requires a different owner SID or proof that the process exited. File and folder checks apply across accounts and sessions. |
| Open files and folders | `lsof` names open files and directories under the root. | A zero-share read probes each file and directory. Restart Manager also checks files. Restart Manager cannot check directories. Sharing checks alone cannot rule out handles limited to reading or changing attributes or changing permissions. |
| Mapped files | A mapped name reported by `lsof` refuses. | Relay scans file-backed views only in processes owned by the current account, including Relay itself. A denied scan blocks backup unless Windows reports antimalware protection level 3. A detected view under the root breaks the clear streak even after both handles close. |
| Links and changes | The root must be canonical. Linked descendants refuse. Maintenance also checks its planned membership. | Each pass compares names, NTFS volume and file IDs, including ancestors. Reparse points, extra file links, duplicate identities, replacements and membership changes refuse. |
| Repeated checks | Relay repeats the census at operation boundaries and gives unresolved descriptor owners up to five reads. | Before and after the step and at each requested check, two consecutive clear passes must agree within five tries. A sharing conflict, mapped view, listed holder or process race resets the streak. An uncertain query or timeout stops the check immediately. A visit entirely between passes can go undetected. |

When a process exits during a command query, Relay checks the process ID and creation time on the
same handle and requires a [signalled process object](https://learn.microsoft.com/en-us/windows/win32/api/synchapi/nf-synchapi-waitforsingleobject).
A final exit code before the signal breaks the clear streak. A failed identity check, wait or
handle close blocks the operation. An owner missing from the
command snapshot or two process opens that both report an invalid process ID break the clear
streak. Access denial alone never qualifies for that retry.

The first process query in a backup scope starts PowerShell and compiles the reader in memory.
The host uses `-InputFormat None` to reserve standard input for the reader’s `Console.ReadLine`
loop. Relay keeps the pipe open and sends the first request only after the compilation acknowledgement.
Reconciliation with no interrupted attempt starts no reader. A failed start defers cleanup and
leaves the attempt in place. Backup still requires a successful census. Reader startup and
each request have separate ten-second deadlines. Every request takes a fresh command and owner
snapshot and checks mappings again. Relay closes the host when the backup scope ends. If the
worker fails to exit within ten seconds, Relay terminates it. An aborted startup keeps its original
failure. During startup reconciliation a failed reader close warns and allows profile inspection
to continue. An explicit or shutdown backup fails on a reader close error, even after publication.
No compiled reader is loaded from a persistent cache.

The Windows probe matches process owners from [Windows Terminal Services](https://learn.microsoft.com/en-us/windows/win32/api/wtsapi32/nf-wtsapi32-wtsenumerateprocessesw)
to process IDs and creation times. It compiles the reader before listing processes and opens the
owners’ handles before scanning any of their mappings. A missing creation time or a failed close blocks the check. It uses [VirtualQueryEx](https://learn.microsoft.com/en-us/windows/win32/api/memoryapi/nf-memoryapi-virtualqueryex)
to walk memory regions and [GetMappedFileName](https://learn.microsoft.com/en-us/windows/win32/api/psapi/nf-psapi-getmappedfilenamew)
to compare file names with the root’s device path. It reads no process memory and requests no file
changes. A limited query can confirm that the same process exited. An uncertain region blocks the check.
If Windows denies a live same-user mapping query, Relay requires a recognized
[process protection level](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/ns-processthreadsapi-process_protection_level_information)
on the same process. Relay checks the process ID and creation time before and after the query.
A missing, failed, unknown or conflicting result blocks backup. Only Windows protection level 3
(`PROTECTION_LEVEL_ANTIMALWARE_LIGHT`) lets backup continue after a denied mapping scan.
These antivirus processes can start or stop between passes. Relay still checks for changes in
the other protected processes and refuses even if they stay the same.

Relay can miss an antivirus process that still has a file mapped read-only. This risk also applies
to the browser profile check during backup. A detected mapping or open file still blocks the pass.
The backup message identifies a denied scan without exposing process details.
Native refusal diagnostics identify only the executable
name from the Windows Terminal Services snapshot and its numeric protection level. Names outside
the accepted executable format appear as `unavailable`. An executable name never grants an exception.

If Windows CI enters the callback with either read-only view still mapped, the Windows custody proof stays unavailable.

A holder can read or change data through a handle or view it already holds. A handle opened
only for `FILE_READ_ATTRIBUTES` cannot do that. Widening its access requires a new open.
The [Windows access rights](https://learn.microsoft.com/en-us/windows/win32/fileio/file-access-rights-constants)
that count are read or list (`FILE_READ_DATA`, `FILE_LIST_DIRECTORY`), write or add a file
(`FILE_WRITE_DATA`, `FILE_ADD_FILE`), append or add a folder (`FILE_APPEND_DATA`,
`FILE_ADD_SUBDIRECTORY`), execute or traverse (`FILE_EXECUTE`, `FILE_TRAVERSE`) and `DELETE`.
The [sharing rules](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew)
apply even when the holder allows others to read, write and delete. The native tests also
require refusal when another process has its current directory inside the root.

`FILE_WRITE_ATTRIBUTES` can change timestamps or make a file read-only, blocking replacement
or deletion. `WRITE_DAC` can grant access or deny Relay access. `WRITE_OWNER` can change who
controls the permissions. Sharing checks cannot rule those changes out. Before publishing,
replacing or deleting data, each operation must recheck the planned identities and attributes,
the owner and the private access rules on the objects and their parents. A failed check or
filesystem operation must stop the step.

Each pass requires a direct local disk volume from
[QueryDosDeviceW](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-querydosdevicew)
and a fixed disk without a network provider from
[Win32_LogicalDisk](https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-logicaldisk).
Substituted drives and network mappings refuse. Relay checks
[data streams](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-findfirststreamw)
on the root and every descendant. Only the unnamed file stream is expected. Any named stream,
including `Zone.Identifier`, or an incomplete search refuses. If a step cannot prove that a
database closed, Relay retains the admission and operation even when the final check also fails.
An ordinary step error releases the operation after the final check.

Windows path flushing opens the exact object for writing with reparse-point handling, verifies its
identity, calls `FlushFileBuffers` and checks handle closure. Failed native handles or security
allocations remain retained through the existing source-closure error. A successful native flush
does not establish rename, journal-recovery or power-loss durability for Windows maintenance.

### Seeded dashboards

Run `npm run dashboard -- --seeded` from any non-production checkout. The command builds the
checkout, prints its URL and serves the everyday scenario without sign-in or a profile copy.
Use `--scenario <name>` to select empty, everyday, needs-you or signed-out. Use `--ref <ref>`
to build another ref in a temporary worktree. The launcher refuses a ref without the seeded-only
`scripts/dev/seeded-serve.ts` entry with `SeededRefUnsupportedError` before it creates the
worktree, so an older ref never starts its installed launcher. Neither single-service mode accepts
the seeded flag.

The launcher creates a fresh temporary store and reserves three distinct free ports for the backend,
lifetime lock and frontend. It passes their validated values to the backend and Vite through
`RELAY_SEEDED_LAUNCH`. Installed ports stay reserved. Ctrl-C removes the temporary store after shutdown.
On Windows, preparation has one stop deadline. Once the seeded server starts, its dashboard
handles the stop deadline. The seeded server does not take the outer launcher port. Launches
that bind that port hold it until the launcher ends. If the final job close fails or you press
Ctrl-C again during shutdown, Relay reports an incomplete stop, leaves the folders in place
and exits with a failure status.

The launcher marks each folder it owns with a file named for its role, `.relay-seeded-store` in the
store, `.relay-seeded-vite-cache` in its Vite cache and `.relay-seeded-reservation` in its
reservation. A disposable profile workspace carries `.relay-disposable-profile`. One check admits
a store before the launcher reserves it or starts a process. The store must be a canonical
absolute path under the temporary directory and cannot overlap an installed profile's application
data. No ancestor up to the filesystem root may hold any of the four markers, wherever the
temporary directory of the launch is. The store itself must be empty or carry the store marker. A
store with another marker or with unmarked content is refused.

The seeded backend is its own composition root, `src/backend/app/bootstrap/seeded-dashboard.ts`.
It holds the lifetime lock and serves on loopback. An empty store serves the signed-out profile
state. For an admitted stopped seed, the backend copies the databases and their WAL files into a
private temporary directory. It opens the copies read-only and removes them on orderly shutdown.
Queue, Run Detail, Notifications, Search, Calendar, Records and Activity include the bound history archive when present.
The backend folds archived spans and retained timeline rows, and serves log search in its own
process. It also serves profile state, shell bootstrap, the event stream, Preflight, Settings,
Account, the workbook library, Explorer, the assistant, notification status and rerun values. It
serves fictitious account data. Account shows UCPath fields as Not set and an empty
Duo list, and ChatGPT as signed out. Pending Duo maintenance holds the Account read and stays
pending on the seed. The backend refuses workbook imports before reading the request body.
It mounts no route that writes the store, starts a browser or starts a run. Preflight reports
sign-in as missing.

Only disposable seed generation constructs credential stores. The serving process checks for pending
credential operations by directory entry and constructs no credential store, browser or worker.
`tests/architecture/app/seeded-root-isolation.test.ts` checks for construction in the root and in
code reached during startup. A plain call reaches the function in its own module, or the export of
the module it imports. A method call `x.m()` reaches members named `m` in the calling module and the
modules it imports. An anonymous function assigned to an object property is reached when its builder
is reached and any reached module calls that member name. A package import is checked only against
the constructor names. An undeclared global matches by name everywhere. The guard follows a function
passed as a value, returned, assigned or held in a local. A class method reached only through
injection from a module the caller does not import remains outside the walk.

A store serves one seeded dashboard at a time. The launcher holds the reservation folder
`<store>.seeded-running` beside the store until both the backend and Vite have closed. Each launch
has a private Vite optimizer cache in the OS temporary directory. On a normal stop the launcher
removes both folders only while their markers still name its launch. A killed launcher can leave
both folders behind. The next launch for that store names the remaining folders in its refusal.
Before removing the named folders, confirm that the launcher, backend and Vite have stopped.
If reservation or cache creation fails, the store
keeps its original contents and any existing marker. Stop the dashboard before removing its store directory.

### Environment and private test inputs

The secure bootstrap does not load `.env` or `.env.providers`. Provider families and their file
writer are absent. `assertNoMigratedEnvironmentKeys` checks parent key membership and refuses
migrated names without reading their values. It reports retired canary names with the remedy
`config/test-data.local.json`. `TIMEKEEPER_NAME`, `HRAUTO_ACTIVITY_PERSON_PSEUDONYM_HMAC_KEY`
and `HRAUTO_ACTIVITY_PERSON_PSEUDONYM_KEY_GENERATION` receive the exact retired protected-setting
refusal with removal as the remedy. Other migrated names receive the Settings remedy.

`workerBootstrapEnvironment` preserves launch bindings and copies `HRAUTO_HOST_PRIMARY_DISPLAY` and
`WORKER_PROCESS_MECHANIC_KEYS`: `PATH`, `HOME`, `TMPDIR`, `TMP`, `TEMP`, `SystemRoot`, `WINDIR`,
`COMSPEC`, `PATHEXT`, `LANG`, `LC_ALL`, and `TZ`. `NODE_OPTIONS` and arbitrary parent bindings are
excluded. Development worker launches add `RELAY_DEV_DEBUG_MIRROR=1` explicitly after filtering;
production worker launches omit it even when the parent has it. Workers read operational credentials from the store themselves.
Windows development children, profile npm installs and browser launchers use `windowsJobEnvironment`
to remove every spelling of `NODE_OPTIONS` before Node can run a preload ahead of job assignment.
The `secrets-single-source` architecture guard owns registered credential and environment access.
`windowsLocalApplicationData()` in `secrets.ts` alone reads `LOCALAPPDATA`, registered as a
direct-identifier `host-storage` authority. It is read only by Windows host selection and reaches workers only for disposable or branch launches. Workers receive the admitted workspace over genuine IPC. Config paths
supplied with an admitted state/artifact pair are derived from that pair without resolving host
workspace authority again; source asset paths remain repository-owned.

`src/models/runtime/environment-audit.ts` pins the exact `SystemRoot` read to `windowsSystemRoot` in
`src/models/config/secrets.ts` under the non-secret `process-mechanics` channel. That channel accepts
only this key and canonical owner; exact reader ownership names the same path. The native path
picker consumes the accessor and validates the returned root before launching PowerShell. The worker's
closed mechanics pass-through remains separately audited.

`windowsProgramFilesRoots()` alone reads `ProgramFiles` and `ProgramFiles(x86)` for the Windows
launcher. The `host-programs` channel permits only those non-secret keys and their canonical owner
in `secrets.ts`. The launcher validates provided roots before locating Edge; neither key is copied
into worker bootstrap inheritance.

The environment registry limits reads of `INTEGRATION_RUN` and `RUNNER_TEMP` in TypeScript
outside tests to `scripts/test/affected-tests.ts`. Both keys are test-only inputs to
[CI scheduling](guards-and-tests.md#2-vitest-selection-and-commands).

`config/test-data.json` owns public subject declarations and safe fixtures.
Ignored `config/test-data.local.json` owns private canary values and private document paths.
`src/models/config/test-data.ts`, `src/backend/app/registries/test-data.ts`, and
`src/backend/storage/configuration/test-data-local.ts` own those schemas and readers.
Unknown, unavailable, or pending subjects block before private input reads or browser composition.
Application settings, credentials, and environment files are not test-input fallbacks.

Private subjects, PDFs, and workbook values for dry runs and manual tests live in ignored
`tests/data/<workflow-id>/`, with one folder per workflow ID. This directory lives only in the
main checkout. Workers in linked worktrees read it by absolute path from the main checkout.
It holds no credentials. The privacy check rejects indexed entries under `tests/data/` before
reading their contents and reports only the directory and the `private-test-data-path` rule.

[Guards and tests](guards-and-tests.md) owns test command and fixture details.

## Branch profiles

`npm run profile -- <branch>` gives a branch its own development-class copy. The installed
staging and development commands still prepare their worktrees. The command refuses `main`
and `production` as copy names. Only installed copies accept `--source-person`.

The machine's application data directory holds `Relay-branches/registry.json`. Each schema 1
entry binds an ownership ID to the branch name, development class, relative folder and four
consecutive ports in the 18000–18999 range. In order, the ports serve the backend, lifetime
lock, launcher lock and frontend. Folder names start with `branch-` and use up to 96 normalized
lowercase ASCII letters, digits, underscores and hyphens. Colliding names are refused. An
exclusive directory lock serializes changes. A rename publishes the validated registry in one
step. Unreadable, invalid or unknown versions stop the command.

The dashboard launcher sets `RELAY_RUNTIME_PROFILE` to `branch:<branch>` and sends the
registered ID and binding together in `RELAY_BRANCH_BINDING`. Backend, worker and Vite startup
check the branch, ID, folder and all four ports against the registry, require both ownership
and disposable markers, and refuse pending removal. The runtime class stays `development`.
Each branch has its own frontend ownership file and browser session.

Creation holds the development lifetime lock while copying its tracker and rebinding the
installation and owner records. Before registration, the command takes the branch lifetime
lock and checks for unfinished profile operations, account deletion and legacy credential
conversion. Finish recovery in development before copying. The command upgrades the copied
stores if needed, admits the copied workspace exclusively and rebases its active settings.
The copy retains the source keychain references. During preparation the command blocks
keychain writes and deletes, even when running as development. An attempted write prevents
registration even if startup catches the error. A refusal removes the unpublished copy.
The disposable clone marker continues to block Duo signing and re-enrolment.
Preview stores, disposable workspaces and library import targets cannot overlap the branch
directory. Repeating the command leaves the copy intact. `--remove` requires the registered
folder's ownership marker and both branch locks. Each marker records the original ID and
complete launch binding. A missing registry row or conflicting marker stops allocation.
Removal marks the row pending and deletes the marker last. If cleanup fails, retry
`--remove`. The pending copy cannot be reused and keeps its ports until cleanup succeeds.

## Installation roots, boot, and maintenance

`applicationDataWorkspace()` selects `%LOCALAPPDATA%\Relay` on Windows and the OS user's
`~/Library/Application Support/Relay` on macOS and other POSIX hosts, independently of cwd and `HOME`.
Its discriminated host facts admit only the authority for that platform. Windows requires a canonical
drive-letter path to an existing folder below a local drive root. The shell and backend use
`windows-local-data.ts` to reject mapped drives and check the resolved folder. Missing values,
drive roots, relative paths, UNC paths, device paths and Win32 normalization aliases refuse with
`APPLICATION_DATA_WORKSPACE_REFUSED` before application state I/O. There is no home fallback, old-state
migration, copy or deletion. Native SID/DACL, NTFS identity and reparse checks still govern actual
Windows storage admission. Source and bundled entrypoints
use that workspace; repository paths select code and assets. Explicit private test workspaces remain
separate from operator data. `rebuildRuntimeIsolation` defines the inner `.tracker/data` state root,
its `artifacts`, `browsers`, and `locks` directories, backend port `3938`, lifetime lock port `3939`,
frontend port `5174`, and browser session namespace `hrauto-rebuild`.

Installation admission stores control under `.tracker/control`. Its private `locator-records.ts`
reads the installation ID and generation zero from `locator.json` schema 3 and derives paths from
the admitted workspace. `root-ownership.ts` checks the `.runtime-owner.json` markers and the
`.runtime-source-fence.json` fence that prevents reuse of a departed source.
Established missing, foreign, or malformed authority refuses without an empty replacement.
The installation coordinator runs preflight before one-shot startup cleanup and lease admission.
`startup-control-recovery.ts` captures and removes stale lock and stage files under the exact
startup lifetime.
`installation-adoption.ts` owns fresh adoption and empty-registry initialization.
`profile-control-preflight.ts` checks boot formats and runs approved stopped format conversions.
`flat-start-clean.ts` owns the durable deletion intent and its cursor.
`registry-file-witness.ts` observes the registry and its roots, including Windows security
metadata. `profile-registry-proof.ts` holds dashboard and operation-local read proofs and
invalidates them around installation mutations. Stopped control receipts, their retained file
witnesses, and source and staged publication checks live in `control-upgrade-receipt.ts`,
`control-upgrade-files.ts`, and `control-upgrade-source.ts`.
`control-upgrade-inventory.ts` uses one registry document for profile membership and source evidence.
Each browser plan or credential publication check reads one receipt. Browser plan writes read back
the new receipt before returning.
`RuntimeAdmission` is the single storage-capability facade. Its private profile access capture binds a
registered profile's setup or ready state and current session generation. `profiles.admitProfile(profileId)`
issues setup or runtime access, `profiles.admitProfileSettlement(operationId)` binds the matching durable logout
operation, and `profiles.admitStoppedProfile(profileId, operation)` requires the current ready profile and binds
it to the exact live native maintenance operation. `profiles.admitStoppedProfileBackup(profileId, operation)` binds a READY saved current-format person to that operation independently of the active session; it grants stopped read-only backup custody. Each validates its registration before opening
profile paths or a database. `assertLive()` proves held custody; it does not authorize ordinary data access. SQLite
repository reads and writes, credential metadata reads, and artifact callbacks check current readable,
writable, or credential access. Root ordinary runtime access refuses while stopped maintenance is
active or shutdown is closing. Worker ordinary access also requires connected IPC. Explicit close,
drain, and restore paths retain their held custody after ordinary access is revoked.

The kernel-held lifetime listener owns process exclusion. Bootstrap binds the dedicated configured
loopback `lockPort` before installation admission and holds it through shutdown. A busy port refuses
with `RUNTIME_ALREADY_RUNNING`, except that a starting dashboard and the quit-time backup finisher wait
up to ten minutes while the port is busy, `.tracker/data/shutdown-backup.pending.json` exists without
its `stopping` mark and no dashboard serves on `backendPort`. Workers receive the listening handle over IPC before storage
admission. Each worker retains its copy through parent disconnect and its write-safe drain. Controller
close waits for each owned child process's actual `close` event before closing the listener. Standalone
and offline commands acquire the same port. Existing source-byte, closure, credential, profile-creation,
erasure, and restore witness checks remain in force.

`acquireEntrypointAdmission` adopts or initializes the genuinely empty default installation before
serving it. It verifies an existing native database read-only; initial authority creation uses a
path-bound initialization capability while adoption remains pending. An established installation
with a missing database does not become fresh merely because owner markers survive.

The controller's private `registry-publication.ts` publishes registry and profile operations
synchronously through their atomic files and journals. `machine-registry.ts` routes replay and
supplies the operation-bound nonrecovering reads. Onboarding Finish, incomplete drafts, and
account deletion have dedicated owners in the same installation folder. Worker machine-control
admission is read-only: it checks current locator, registry continuity, operations and erasure
evidence, and refuses pending publication that needs controller repair. Browser factory, login, and driver operations recheck their required `assertCurrent`
callback around actions, awaits, and results. Session close and capture restoration can still use their
owned resources after revocation. Releasing a parent admission revokes its derived profile children.

`secure-env-bootstrap.ts` accepts only `cli` and `test-target-document-number` runners and awaits
the selected runner. Production dashboard bundle validation precedes installation admission.
Dry-run scenario manifest availability is checked before runtime admission. Normal runtime commands
check migrated environment names after admission; storage and test-data commands bypass that check.
The bootstrap retains admission through runner shutdown and releases it in `finally`.

### Authority table inventory

The current profile database has these registered authority tables. The change log, run reference
index, and full-text search tables are derived and have separate registrations.

- `artifacts`
- `assistant_actions`
- `assistant_applied_edits`
- `assistant_attachments`
- `assistant_chain_steps`
- `assistant_chains`
- `assistant_chats`
- `assistant_conversations`
- `assistant_messages`
- `assistant_model_preference`
- `assistant_proposal_rows`
- `assistant_proposals`
- `assistant_run_watches`
- `assistant_session_claims`
- `auth_leases`
- `command_audits`
- `commands`
- `database_states`
- `database_upgrades`
- `delegation_dependencies`
- `deleted_runs`
- `diagnostic_files`
- `diagnostic_snapshots`
- `dryrun_results`
- `exclusive_session_leases`
- `gate_results`
- `notification_states`
- `notifications`
- `ocr_approved_snapshots`
- `ocr_review_revisions`
- `ocr_source_uploads`
- `run_batches`
- `run_checkpoints`
- `run_delegations`
- `run_evidence`
- `run_failures`
- `run_receipts`
- `run_requests`
- `run_results`
- `run_search`
- `run_state_facts`
- `runs`
- `settings`
- `settings_snapshots`
- `workbook_creations`
- `workbook_library`
- `workbook_library_actions`
- `workbook_library_state`
- `workbook_operations`
- `workbook_payloads`
- `workbook_run_versions`
- `workbook_types`
- `worker_pools`
- `worker_slots`
- `workflow_workbook_selections`
- `write_attempts`
- `write_intents`

### Current authority schema and boot states

Each spreadsheet stores one current content revision, an immutable creation record and operation receipts.

Fresh workbook storage contains one General type seed. Incomplete-profile inventory reports that row and treats only its exact initial payload as pristine, alongside either bare authority or authenticated Settings initialization. Extra or edited types and workbook masters, creations, operations or named versions remain activity that blocks withdrawal.

The supported READY bound-profile upgrade sources are schemas 8 through 65, as listed in `UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS`.
The existing stopped READY issuer, exact source/credential binding, backup and source-closure checks govern that upgrade.
Preference writes require the operator-only command, request-local trusted profile/epoch/account/catalog preparation,
exact expected revision and command/audit authentication.
Same-command replay returns its authenticated historical result and never rewinds a newer preference. With the trusted producer absent the command is unavailable.

Each schema bump moves the previous current version into `UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS`
and adds its forward migration. The version-list and migration tests check that these stay aligned.

`src/models/config/authority-schema-versions.ts` defines `CURRENT_AUTHORITY_SCHEMA_VERSION = 66` and
`AUTHORITY_APPLICATION_ID = 1217249861`. `AuthorityDatabase` accepts only that current native layout.
An existing database must match its application ID, `user_version`, metadata, and registered shape.
`AuthoritySchemaVersionError` reports unsupported versions. Existing databases do not migrate during
ordinary startup. Ordinary writable opens and stopped upgrades use SQLite existing-only mode,
including when a source disappears during opening. Only `initializeProfile`, after its issued setup
admission check, creates the absent canonical profile database and its current baseline.
Schema 56 admits durable Assistant turn queues and stored reply navigation. The stopped upgrade
preserves existing chats and messages. A chat with no queue history starts with an empty queue.
Schema 59 promotes each spreadsheet's selected content, preserves its Sync key witnesses and
retires the named snapshot and revision history tables. The stopped upgrade refuses unsettled
workbook operations. Terminal run references and settled workbook operation receipts keep their
original bytes.

Schema 60 records why a run was paused. The stopped upgrade marks existing pauses as operator
pauses so they stay held after startup. It also marks pauses embedded in retained terminal
snapshots, including those in isolated history. The upgrade restores the terminal snapshot's
immutability trigger in the same transaction. Result payloads and command audits keep their bytes.

Schema 61 adds the immutable `workbook_run_versions` table. When upgrading from a schema older
than 59, Relay verifies and captures the workbook versions used by nonterminal runs before
migration 59 removes old snapshots and payloads. Migration 61 stores the captured bytes in the
same transaction. An unavailable version or unreadable keyed reference refuses the upgrade with
`workbook-no-versions-historical-reference-unresolvable` and identifies the affected runs. Each
carried run can read its captured version and can write only while the spreadsheet still holds its
version's promoted revision. Stores with the published schema 59 or 60 receive an empty table.
An early layout containing `workbook_run_versions` at schema 59 or 60 fails native schema admission
with `authority-native-schema-shape-mismatch`.

Opening an imported history archive older than archive format 3 deletes its notifications whose
publication event carries the retired `integrity-check` concern. One unreadable notice still refuses
the whole notification list.

Schema 62 deletes stored notification-health rows whose concern is `integrity-check` and
notifications whose publication event carries that concern. Stopped upgrade and backup inspection
validate the published predecessor records before cleanup. The dashboard health pass skips the
active database integrity scan. Startup still repairs SQLite damage from the newest verified
backup without a dashboard notice.

Schema 63 adds the Open assistant keyboard binding to retained settings snapshots and moves
settings initialization records to the new settings schema. The conversion preserves saved overrides
and leaves Open assistant unassigned where another action already uses Command-J.

Schema 58 admits the original write intent and confirmation publication IDs on a checkpoint that reuses a committed write. The stopped upgrade preserves existing checkpoint and receipt bytes.
Before an upgrade from a supported split-log schema, stopped backup sealing verifies the copied log pair against the predecessor authority. Ordinary backup sealing checks the current schema.
Schema 64 marks stores whose finished-step records may carry Queue facts. It changes no table and
adds no fact to an earlier run, and it keeps an older build from opening records it cannot read.

Schema 65 stores workbook payloads and retained run versions without a hidden SQLite row ID.
Only the digest or version ID identifies a row. A repeated digest must carry identical bytes.
The change log captures both keys on updates. Admission checks changed versions by ID and finds
every version sharing a changed or removed digest through an index. Whole-store inspection and
stopped upgrades still validate all retained versions and payloads. A reused payload must match
its digest and canonical bytes. SQLite and the decoded version must agree on the digest and
library ID, regardless of field order. New versions must name each of those fields exactly once.

Isolated history normally carries workbook operation receipts only. If an archive also contains
retained workbook tables, its schema 65 upgrade validates the payloads and versions and rebuilds
both tables before advancing the archive header.

Schema 66 adds `commands_target_write_attempt_idx` on command family and the target write attempt ID.
Save checks use it to find decisions that name the same attempt from another run. The upgrade
preserves command order and stored evidence. Isolated history copies the same index from the native store.

When another connection changes the database without advancing the log, the reader checks the
whole store. A contiguous log still permits scoped checks. If a writer bypasses capture for some
changes and logs others between reads, the log alone cannot identify the omitted changes.

Stopped inspection recognizes schemas 1 through 65 and the current layout. Ordinary readers use the current layout. Stopped inspection projects the absent pre-v15 pause column as null only
after validating the predecessor's registered schema, including run/search/timeline/result owners.
The native layout includes the pause scalar and its JSON-equality triggers, plus immutable OCR source uploads, review revisions and approved snapshots. The forward v18 migration adds library catalogue state, immutable named snapshots and action receipts under the same verified-backup upgrade boundary. The v19 guard checks every captured workbook reference in runs and retained start plans, including terminal runs and consumed plans, against the current derived output-schema hash. A mismatch refuses with `workbook_reference_schema_upgrade_unproved` before migration effects and preserves retained references, proofs and the source schema; it never rehashes or rebinds evidence. The v27 migration moves the assistant effort preference to light|medium|high|xhigh|max: a stored `low` becomes `light` in the preference, its commands (request digest recomputed) and their audits, with the audit and preference triggers dropped and recreated around the conversion. The v29 migration drops the empty `assistant_grants` table; a store that still holds a grant, an assistant action, or a command or audit carrying `assistantPermission` refuses the upgrade with `assistant-grant-history-unsupported` and keeps its version. The v30 migration marks every library state and recorded library action result unpinned with no manual tags, with the action-journal update trigger dropped and recreated around the conversion; stopped inspection of an earlier store reads its states as unpinned and untagged. The v31 migration adds the `authority_changes` log, the `run_references` link from JSON run ids to their source rows, their capture triggers and the indexes the scoped store check reads through; it backfills the links and rewrites no existing row. The v35 migration adds the assistant send shortcut (`preferences.sendShortcut`, `enter` by default) to every stored settings snapshot and moves settings rows, settings-initialization commands and their audits to the current settings schema, with the snapshot and audit triggers dropped and recreated around the conversion; stopped inspection of an earlier store reads its settings rows through the same conversion. The v36 migration adds a nullable `sync_json` column to `workbook_library_state` holding the last finished SharePoint sync of each entry (its link, finish time, result and failure catalog code); every existing row starts with no recorded sync, and stopped inspection of an earlier store validates no sync record.

The v42 migration removes the unused panel mode from saved settings and native and imported settings snapshots. It advances the preferences fingerprint and, where the saved override changes, the matching saved settings, active generation and settlement fingerprints. Historical commands retain their original requests under the schema hash that admitted them.

The v45 migration adds Full access to native and imported settings snapshots with an off default and advances the settings-initialization schema hash. Sparse saved settings and their authenticated command history retain their values. The assistant reads the owning store's saved permission at each start boundary.

The v46 migration builds the run-search FTS5 trigram index from the existing search projection in the person database and imported history. Projection triggers update the index in the same transaction. The index uses the projection's OCR digests and enables FTS5 secure deletion.

The v48 migration assigns the first available numeric suffix to repeated version names in each workbook catalogue. It preserves version identities, the version in use, immutable snapshots and recorded action receipts.

The v51 migration raises the per-message attachment ordinal limit from four to ten. It preserves existing attachment bytes, message membership, indexes, and change-log triggers.

The v49 migration indexes the confirmation instants of durable write intents for Activity in the person database and imported history. It preserves the retained write intents and their evidence.

The v25 migration adds `workflow_workbook_selections`, one ordered last-used source selection per workflow in the owning person database. An absent row means no selection has been recorded; no default or historical run seeds it. Sources retain library and worksheet identities without foreign keys, so removed sources stay stale and history clearing preserves selections. Its repository records the accepted command, used time and revision; the confirm path persists selections for accepted starts. Before adding the table, the migration refuses unreceipted operator workbook operations whose identity begins with the exact `library:` prefix, using `workflow_workbook_selection_pending_library_operation`. It preserves pending ordinary run operations, completed library actions, workbook mappings and all write evidence without replaying them. A registered schema 25 marker binds the captured `run-reference` workbook-write source grammar into its plan digest. That source retains immutable version, worksheet, key, required fields and explicit writable fields; only selected-row patches with exact version CAS are admitted. Its storage apply and replay use the captured key and writable fields, while predecessor operations retain historical type semantics. The existing stopped exclusive transaction, verified pre-upgrade backup and strict current readback own this upgrade.

The v21 migration updates only the completion-immutability trigger: an authenticated aggregate refresh may replace a done or failed current completion while retaining its exact prior result and receipt rows. Failed predecessors require matching retained failure evidence; unrelated completion changes remain refused.

The v22 migration deletes every run approved before envelopes carried a build id, through the native run deletion.

The v23 migration adds `timeline_worker_claim_idx` for indexed worker claim reads.

A store from an unpublished assistant numbering holds `assistant_conversations` at schema 23 to 25, or is at 26 to 29 without `workflow_workbook_selections`. It is refused with `STORAGE_PROFILE_FORMAT_UNSUPPORTED` (`assistant-unpublished-schema-numbering`) before opening, upgrade backup or automatic restore. Their version numbers are never reinterpreted as the published migration sequence, and the source remains unchanged.

The v26 migration adds the assistant history tables `assistant_conversations` and `assistant_messages` (`assistant-history.ts`): at most 20 chats per profile, 200 messages per chat, at most 2,000,000 UTF-16 units of titles, drafts and message display text across a profile's unexpired chats, and a fixed 30-day expiry. An accepted turn keeps one slot for its reply; a write that would exceed a bound is refused and rolled back. Expiry fences an accepted send and its settlement whether or not cleanup has run. Settlement may change only a `sending` turn's delivery, code and update time; every other message field is written once. A stream or transport loss after the Responses POST settles as `delivery-unknown`; provider refusals and complete but invalid responses settle as `refused`. Startup settles every unfinished send as `delivery-unknown` before the history routes serve and reclaims expired chats, then hourly; a failed hourly reclamation emits `ASSISTANT_HISTORY_CLEANUP_FAILED`.

Assistant chats and once-consumable actions use two profile-owned authority tables. Proposal commands require explicit operator confirmation. Session starts use a scoped claim. A session that prepares a dry-run transaction requires the saved Full access preference and rechecks it before command admission.
The private profile-token composition issues chat custody and revalidates the person, session epoch,
manifest and canonical action binding before consumption and at the asynchronous effect boundary.
Subject-dependent, protected and unbound private/freeform actions remain unavailable until their
actual owners are connected.

Startup gives each registered person one standing for the runtime lifetime
(`src/rules/storage/person-startup-standing.ts`): `unchecked`, `open`, or `held` at one step with the
refusal code chosen where the hold is written. Opening a held workspace returns that
code and startup continues for everyone else; unproved closure and unavailable maintenance or browser
custody stop startup instead. Empty, corrupt, unavailable, or incompatible existing authority does not
become a replacement database. The storage doctor names a degraded authority's cause from its
inspection error with the ordered `STORAGE_HEALTH_CAUSE_RULES` in `storage-doctor.ts`, using the closed
codes in `src/models/storage/storage-status.ts`: `authority-empty`, `authority-not-sqlite`,
`authority-schema-newer`, `authority-record-invalid`, `authority-schema-mismatch`,
`authority-migration-locked`, `authority-foreign-key`, `authority-invariant`, `authority-locked`,
`authority-corrupt`, and `authority-unavailable`.

Registered-person dashboard startup can reuse a full inspection recorded in a private authenticated
receipt. It verifies the live stopped operation and the exact pinned SQLite image, then matches the
receipt's build, installation, person, schema and operation versions. An absent, unreadable or
mismatched receipt triggers full inspection. Current control evidence still decides whether startup
must continue an operation, and readiness-row proof comes from the admitted image. Two places issue
the receipt: a startup full inspection, and the quit-time backup after its single full source inspection.
Explicit upgrades and backup verification use their own proofs.

`storage upgrade --plan` requires exclusive installation admission and stopped runtime locks. A plan inspects an existing authority without creating a backup or applying a migration.
`upgradeStorage` reports `planned`, `initialized`, `upgraded`, or `already-upgraded`, with
`credentials: "unchanged"`. It initializes absent current authority, verifies existing current authority,
or upgrades a source in `UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS` under stopped exclusive custody. The schema 1 path first adds the
stream-head index. Schemas 1 and 2 then rebuild `worker_pools` with `desired_workers >= 0`.
Migration 4 adds the workbook library and immutable version history, and protects imported artifacts’ workbook provenance. Migration 12 preserves existing OCR extraction content and artifact IDs in explicit `unbound-source` envelopes. New source-bound reading versions append under their canonical extraction IDs; ordinary readers accept only the current stored envelope.
Migration 13 keeps one mutable workbook master, preserves immutable creation evidence, and converts retained revisions to explicitly named migration versions. Run writes and Sync use durable operation receipts.
Migration 6 removes `workers` from retained start plans. Current readers reject that field; stopped
upgrade validates the schema 5 choice before removing it.
Under restore admission, the service rechecks the source fingerprint, creates a stopped-authority
backup, and verifies its manifest. The migration rechecks the source and backup inside one exclusive
SQLite transaction, then applies the required migrations. The settled record carries the verified backup
and canonical plan digest.
The record's `backup_digest` matches the backup SHA-256. A failed migration rolls back its database
changes. For pending diagnostic stages it reclaims through `diagnostic-maintenance` and verifies
unchanged authority generation and content fingerprint. A missing referenced publication,
digest-only evidence or conflicting attachment keeps every stage for that digest in the retained
count and raises the capacity warning. Cleanup can still remove unrelated orphans. When cleanup
retains a published artifact, it verifies the stored ID, digest, byte length and media type, syncs
the file and directory, then rechecks the file before unlinking each redundant stage.
Shutdown, logout settlement and applied profile upgrades check for abandoned diagnostic stages
before the strict file inventory. Shutdown waits for its own writes. Logout refuses an owned write
that remains active after cancellation. A writer on another admission
blocks repair without delaying a stop that has no stages. A candidate requires supported exclusive
maintenance, an empty process lock directory and no active writers. Shutdown checks the database
file identity and reads references from the open connection. Logout verifies the settled database
identity and content fingerprint before cleanup and again at completion. Applied upgrades, including
startup with a pending logout, compare the fingerprint from before the browser probe with the
snapshot used to look up references. They check it again after inventory.
An ordinary stage can lose both names only when it and the publication are the only two links
to the same verified file and no reference or pin protects it. Relay removes the publication
first and syncs the directory. If interrupted, the next cleanup can still identify the stage,
verify that the publication is absent and check its references again before removing it.
Upgrade plans leave the files untouched.

Supported registered person schemas also upgrade automatically before dashboard runtime admission.
`upgradeReadyProfileStorage` separately handles an already READY, saved profile bound to supported schema 8, 9, 10, 11 or 12.
It acquires the actual machine workspace's restore admission before privately issuing a stopped
purpose from that same exclusive machine and registered runtime claim. Issuance verifies native
source binding, anchored key/erasure-head evidence, fixed control and physical ancestry, and the
shared all-stopped process/resource/copy inventory. The READY-only issuer defers its two exact
storage readers and revalidates custody after each await; the setup issuer remains synchronous.
The inventory proves retained backups by manifest membership: each manifest parses and binds this
profile and source, and its backup and log files are private, single-link and of the recorded size.
It does not re-read retained backup content. The new pre-migration backup and its readback are fully
verified, and automatic repair verifies each candidate's content and restores the newest one that verifies.
This purpose admits original-source inspection, its own verified authority backups, and the finite
upgrade from that exact source to the current schema only. It cannot initialize a profile, read credentials, open ordinary runtime storage,
grant generic writes/exclusive authority, delegate nested copies, or admit an in-memory database.
Its source fingerprint is privately bound before issuance and checked again inside the migration
transaction with the actual verified backup. Readback binds the exact source version and current destination. Unrelated business rows, Settings, terminal assistant records and audits remain unchanged; the declared editor records, retired automatic grants and pending automatic proposals are retired, existing OCR evidence receives its explicit source-binding envelope, and schema metadata plus the appended upgrade record advance. Already-current READY
inspection never reclaims diagnostics. Unproved source closure or rollback retains restore custody
and the original failures. `upgradeProfileAtStartup` uses this same engine before HTTP, account or
ordinary profile composition. Launch order is self-repair, schema upgrade, then recovery on the current format.
The startup issuer captures registered ready/cancelling people and pending sign-up databases with
exact operation, credential and file evidence; ordinary runtime issuance remains strict. Stored
unfinished worker/browser/control/auth leases, interrupted runs, pending sign-up/logout, queued
runs, unresolved write fences, checkpoints and pending artifacts carry forward unchanged. Actual
native browser closure, exclusive lifetime/process custody, source binding and a verified backup
remain mandatory before mutation. Migration grants no runtime access and never resumes or submits
work; parked UNKNOWN writes stay parked. The stricter manual and credential-copy paths continue
to require retired durable work. Future Pause/Resume behavior must retain the last completed step;
crash recovery fails interrupted work with rerun from that step and preserves mid-submit uncertainty.
A changed source fails with `source-changed: re-plan upgrade`. Startup completes automatic repair and upgrade through their stopped storage owners before ordinary admission.

Startup repair tries the newest verified backup when a person's database is missing or SQLite
reports corruption opening the database or reading its catalog or profile metadata. The
[stopped-store witness](../decisions/storage-stopped-store-witness.md) must authenticate the lost
source's identity, generation and write evidence. Missing, stale or invalid proof holds that
person with `STORAGE_STOPPED_STORE_WITNESS_REFUSED`. A missing file with SQLite companions, a
backup that cannot preserve the evidence, or corruption after the catalog and profile metadata
are readable holds the person with `STORAGE_AUTOMATIC_REPAIR_REFUSED` and leaves the source in place.

The dashboard publishes notifications before submitting the health records as one transaction
to a storage worker. The worker inherits the runtime listener and waits for permission before
admitting the selected profile. Cancellation before permission stops the worker immediately.
If cancellation arrives during admission, the dashboard waits for the worker to release the
witness lock and report readiness, then sends only a cancellation. The dashboard verifies
child closure in either case. The worker checks that the active person matches the grant.
If the worker exits during admission, the observer keeps the failure. On the next regular
health pass it can start one replacement only after proving that the child closed and
the witness lock is free. It never removes a lock left behind. Under a newly acquired lock
it checks enrollment, the authenticated witness, the absence of a pending transition and
the live generation and schema before marking the failure proved. Only a successful health pass
allows another recovery. A timeout, failed closure, missing proof or second consecutive
admission exit blocks health writes and leaves shutdown uncertain.

The private lock ends when its callback returns, even if the returned promise is still pending.
The lock owner checks the file identity and bytes before release. The unlink operation uses
the path, so it can target a replacement installed after the final check. The observer leaves
a surviving lock in place even if its bytes match and the worker has closed.

The error's causes carry the worker's exit code
or signal and up to 16 bounded cause tokens from the worker, without messages, paths or record data.
For a runtime control refusal, the dashboard shutdown report keeps the fixed `runtime-control`
origin and `RUNTIME_CONTROL` code and omits the refusal detail.
The worker writes on its own connection. Other dashboard writes can acquire the SQLite write lock first.
The observer waits for witness settlement and worker closure before advancing its sample.
A lost reply leaves the outcome unknown. The observer does not retry the transaction.

A live writer reuses SHA-256 prefixes and up to 8 MiB of encoded restore rows per connection.
Reuse requires the authenticated prior publication and digest, the same SQLite data and schema
versions, and a contiguous change log from the committed cursor. Changed tables are sorted again.
Oversized tables use the private SQLite index. The writer installs the new cache only after
witness settlement. Offline proof still reads the full source.

On macOS the writer checks the device IDs of the control and machine directories and the
database and WAL files. It requires WAL mode with full synchronization and a WAL on the database
volume. It fully flushes the lock nonce and the control directory after each pin rename, first
before SQLite commits and then before reporting success. When the volumes differ it also fully
flushes the WAL after commit and the machine directory after witness publication if that directory
is on a separate volume from control. Intermediate writes use barriers. A failed barrier requires
a full flush. If macOS cannot confirm a required full flush, the write reports failure.

An exactly missing `run_search` projection is recreated from the current DDL and
rebuilt in one stopped transaction that must leave every other row and the authority generation
unchanged; a failed rebuild is `STORAGE_PROFILE_PROJECTION_REPAIR_FAILED`. A record that fails its strict
parse, or a layout, invariant or foreign-key mismatch over intact SQLite, is version skew
(`STORAGE_PROFILE_FORMAT_UNSUPPORTED`, or `STORAGE_PROFILE_NEWER_VERSION` for a newer schema) and
never restores. A refused inspection, repair, upgrade or crash recovery holds only that person:
opening that workspace returns the hold's code and startup continues for everyone else. Unproved
closure and unavailable maintenance or browser custody still stop startup.

### Fixed application-data startup

Before taking the launcher lock or building, production starts through `relay.cmd`,
`npm run dashboard:prod` and `scripts/dev/relay-start.ts` require a clean
[production worktree](../../scripts/release/README.md#move-production-to-its-own-checkout).
HEAD must be detached at a dated release tag reachable from the local `origin/main` ref.
`serve-release` also requires the approved tag, exact commit and tree, with local `origin/main`
at that commit. It rechecks the pin across the build and generation handoff. This launch keeps
IPC custody through the matching smoke acknowledgement. A lost verification channel before
completion requests graceful shutdown. The [release procedure](../../scripts/release/README.md)
owns approval and publication.
`ProductionCheckoutError` identifies the checkout and HEAD. The check leaves stop commands,
other profiles, the `Relay` data directory, credentials and ports unchanged.

Bootstrap holds the lifetime listener before the supported forward conversion. The finite source
reader admits only the known default pair at generation zero. Existing stopped machine-control and
flat-store conversion run through their current owners. Supported registered schemas 8–14 then receive
the automatic backed-up W11a upgrade before current-only layout qualification. Registered ready/cancelling people and initialized pending sign-ups need a verified current SQL backup and genuine native closure before paths change.
Current-only layout source admissions preserve unfinished durable work and ordinary output files and
cannot authorize schema migration; manual upgrade and credential-copy admissions retain their strict
retirement and copy refusals. Unsupported source layouts, unknown members, unsafe links, unresolved
atomic publication prefixes and conflicting installations refuse.

`maintenance/fixed-layout-plan.ts` defines the strict journal schemas and checks tree membership.
`maintenance/fixed-layout.ts` checks binding order and issues bounded person activation claims. The external `.tracker/fixed-layout.json`
records source/target/install identities, file and directory identities, four binding rewrites, and
verified per-person backup/configuration plans. The private `fixed-layout-publication.ts` moves
the data directory, publishes the permanent source fence, moves control, then replaces only the
recorded bindings. The lifetime owner consumes its issued publication proof and transfers the same held
listener after source admissions and operations close. It never releases and reacquires the port.

Configuring startup issues only exact-person layout admissions. One SQLite transaction publishes the
planned active configuration, rewrites retained browser-session paths and binds them to equivalent
new configuration snapshots, and records any saved
browser-root/default-output changes through ordinary command, audit, and settings repositories.
The signed store witness and control pin may advance together by one generation for the planned person.
Both must authenticate and match the live database. All other frozen files outside the planned rewrites retain their original identities and bytes.
Command identity checks authenticate protected history through the exact stopped layout admission.
Retained run snapshots remain immutable. Named output publication binds their former person root to
the completed same-person layout plan before resolving the moved physical destination; external
output folders retain their recorded locations.
Planning establishes the same published host display used by dashboard composition before capturing configuration.
External output choices stay unchanged, while output paths inside the moved tree rebind to the same relative folders. Effective defaults become explicit settings; other history,
credentials, keys, counters, unresolved writes, and original snapshots remain preserved. A never-initialized
pending sign-up receives only the ordinary empty-overrides settings initialization, with journaled
command/audit identities. Publication is checked
against the verified pre-move backup. A failed or interrupted publication resumes from its exact
recorded state on the next startup; normal admission waits for completion. Completed layout evidence
does not compare later mutable person data with the migration snapshot.

There are no relocation commands, HTTP routes, client methods, assistant actions, or Settings plans.

`admission.ts` opens stopped machine-control upgrades and binds the issuer that checks each
inventory claim during browser preparation. `stopped-control-upgrade.ts` binds conversion to the held
lease and operation. Inspection permits planning and refuses direct access to inventory claims.
Private modules prepare browser custody, verify backups and publish the conversion.

Stopped machine-control conversion verifies retained backup and receipt bytes on capture, checks their
nanosecond metadata, membership and physical ancestry during the held operation, and fully verifies
the bytes again before publication. Changed content, identity, permissions or ancestry refuses.
`same-person-restore-candidate.ts` retains restore identity and manifest checks.

Startup owns automatic same-person repair before ordinary admission, providers or HTTP. It selects the newest verified supported backup that preserves current write fences, attempts, evidence, deletion tombstones and generated-file publication records. It checks readable source rows directly. For a lost database it requires an exact match to the pinned digest. It never unions databases. Current runtime roots must match the admitted person.

For backups from schema 57 onward, restore and interrupted replay install the verified timeline
and dashboard databases. The next stopped upgrade uses that pair to take its own verified backup.

The private `authority-restore-evidence.ts` validates the external control `journal.json` restore
record (schema 3). For a lost store it records the pinned witness and either the suspect file
digest or explicit absence. Replay checks that proof before replacement and rotates the witness
epoch before journal removal. The journal binds stage, quarantine and manifest bytes, the current
canonical credential head, retained files and browser membership. `authority-restore-lease.ts`
settles the exact held restore operation and retains an on-disk repair record with the backup time.
Replacement advances the session epoch once, revokes old runtime authority and preserves the
authenticated profile selection. Startup resumes only its exact interrupted prefix and verifies
the original manifest and preserved evidence again. Unknown prefixes remain held. No restore
command or picker exists.

`profile-control-formats.ts` owns continuity formats and predecessor conversions.
`profile-registry-evidence.ts` reads the logical registry and operation witnesses. Settled schema-6
control converts once under stopped exclusive custody to logical control 7 and marker 8, then to
registry document 4 and marker 9. The conversion checks old physical completed-restore entries and
removes them from current control.

### Isolated library import

`npm run profile -- <staging|development> --source-person <uuid>` uses `importIsolatedProfileData`
in `storage/maintenance/isolated-library-import.ts` to seed one staging or development person from
the newest backup for the selected production person. `importIsolatedWorkbookLibrary` in the same
module imports only the workbook library.

- Open the isolated dashboard first. Its blank workspace has its own installation and profile IDs.
  The import never creates a person or changes either identity.
- Call it from the copy's own staging or development controller with its lifetime lock held, after
  stopping its dashboard: acquire the copy's exclusive entrypoint admission, admit the workspace
  and open its `state.db` through `AuthorityDatabase.open` with that admission. Pass that admission and
  database with
  `{ source: { manifestPath, binding: { installationId, profileId } }, destination: { installationId, profileId } }`.
- The source is a version-4 backup manifest, checked against the named source binding with the same
  identity and inspection checks restore uses.
  The verified read-only copy admission holds the backup file and refuses one with a second link. The
  verifier checks the backup's size, SHA-256 and empty write-ahead log and reads from a private
  snapshot. For a supported older schema, the import makes a separate, writable copy of that
  snapshot, runs the registered authority migrations and verifies the resulting current schema before
  reading it. The temporary upgrade copy is closed and removed after use, including after a failed
  migration or read. If closing or removing the copy fails, the error includes any migration or read
  failure. The backup and its `-wal` and `-shm` files stay untouched.
- It refuses (`IsolatedLibraryImportRefusedError`) when the store was not opened by this exclusive
  admission or is not its `state.db` (`destination-store-unbound`), when the admission, open store and
  named destination differ, when the controller holds the production lifetime lock, its workspace lies
  inside the production application data or the destination shares the source's installation
  (`destination-not-isolated`), when the source differs from its binding, and when a source workbook
  type differs from the destination's type of the same ID. It refuses a schema newer than the build
  with `source-schema-newer` and an older schema without a registered upgrade with
  `source-schema-upgrade-unsupported`.
- The profile import carries runs, timeline events, notifications and related run records in a
  read-only history archive. It records unfinished source runs as discarded so they cannot resume
  in the copy. Settings, assistant state, credentials, browser sessions and queued work stay behind.
- The library import carries each local workbook's current content and workbook types. Each source
  entry lands on a library ID derived from both bindings and the source entry, so a repeated call
  refreshes the same entries. Library journals, tags, workflow output workbooks and SharePoint links
  stay behind.
- Run it again to update a copy. It creates entries new in the source and refreshes an imported entry
  only while its journal and library revision show nothing but the import's own writes and it has no
  pending operation. Entries the copy created, and imported entries the copy edited, removed, acted on
  or still has pending operations on, are left unchanged and counted as `keptLocal`; their pending
  operations stay queued. Entries removed from the source stay in the copy.
- Workbook writes share one store transaction. The profile import publishes the history archive
  after source verification and the workbook transaction finish.

## Settings and readiness readback

`GET /api/v1/settings/editable` serves saved, effective, active, and default ordinary values, provenance, host facts, deployment paths, and independent protected-store readback.
The browser consumes these projections and does not read SQLite or reconstruct settings authority.
The current-year annual date editor serves only `annualDates.FY<year>.jobEndDate`, selected through
the injected clock, without an invented default or clear action.

`createPreflightAuthority` in `src/models/preflight/preflight.ts` selects checks from the registry
and requires an exact match between checks and runners. `src/models/preflight/runner-execution.ts` uses the injected monotonic
scheduler to enforce deadlines, aborts expired detectors and awaits settlement. Non-cooperative work stays owned until it settles;
late results do not become passes. Reports bind config and descriptor fingerprints.
`dashboard-runners.ts`, `runtime-runners.ts`, `workflow-runners.ts`, and `worker-admission.ts` compose
the registered dashboard, workflow, and worker checks. Missing operational credentials and stale
fiscal values are evaluated for the selected capability rather than fabricated as healthy.

`GET /api/v1/preflight` reads current readiness. `POST /api/v1/preflight/rerun` applies loopback
request admission, a 4096-byte JSON bound, one active request until settlement, and six starts per
monotonic minute. `report-service.ts` binds selections and expected fingerprints, keeps exact
command replay, refuses divergent replay, and caps the command namespace at 256 identities without
eviction. Its last-completed report cache separately retains at most 256 selections with oldest
entry eviction. Dashboard report evidence expires after 60 seconds or a config change.
`storage doctor` is a read-only storage inspection; it does not repair authority or substitute an
empty inventory. Run from the CLI, it inspects each ready person's store in turn and `--json` prints
`{ profiles: [{ profileId, report }] }`; the Settings storage section reads the selected person's report directly. Protected presence comes from the exact constructor-owned profile store through a passive fixed-name/boolean observer. It authenticates the complete current envelope, key and external erasure head across both observations and refuses missing, pending or repair-needed authority without rewriting bytes. It never creates a credential store or an empty baseline for inspection. [Execution and sessions](execution-and-sessions.md) owns workflow admission and
worker readiness details.
On Windows, Relay refuses a state backup if any `-wal`, `-shm` or `-journal` entry exists beside the
copy, even when empty. It checks again before publication completes and before retiring older copies.
On macOS and Linux, `backup-service.ts` removes only its own empty inspection WAL and shared-memory
file and refuses a nonempty WAL. Relay never removes live database companions during backup.
`storage-doctor.ts` reconciles exact run/root, attempt, path, and terminal identities in one inspection; malformed authority withholds absence classifications and never selects a substitute database or row.
A run's terminal run span closes its stream. A native `run.requeued` reopens it. The doctor also
accepts a late failed task end from the failed claim's process. A `delegation-refresh` reopens
the stream when the closed run end matches its retained settlement and the refresh has an applied
audit from that settlement. A `run.claimed` must match its retained claim fact. Later task spans
and observations must belong to a claim recorded after the refresh and before the next claim.
Delegation join spans use the matching step facts written under that claim. Other event kinds
after the refresh stay flagged. The next run end must match the next retained settlement,
including its worker and failure, and a run end without a claim needs the applied cancellation
audit. Start readiness reads refresh evidence only when a native event follows a terminal
span. On macOS and Linux the writer's image comes from a SQLite online backup that verifies the
device and inode of the main database, WAL and shared-memory descriptors used by the pinned read.
The custody check allows peer writes and checkpoints to change WAL size and timestamps.
Windows uses the independent, descriptor-verified file copy. On the live path the worker
reads the resulting private image and eligible preserved
copies without copying them again. It authenticates the file and directory identity and keeps the
independent copy path for a preserved database with a nonempty WAL. The main process checks
live source custody and releases the images after the worker settles. The worker matches the current image against a verified byte digest
from the writer or the last accepted readiness inspection. For changed images it compares content
with rows verified at startup or by the worker. Row reuse requires a contiguous change-log interval
and a proved validation scope for every changed row. A gap, schema change, or change outside that
scope runs complete validation. Native SQLite integrity and the FTS check run on changed images.
The worker can prove composite invariants, reference and search coverage from unchanged source rows and an identical
reference table. It reuses a reconciled span result only with matching digests for every span input table
and no preserved database in either observation. The credential, source, and preserved-directory checks
run on every request. The `authority.health` remediation
names `storage doctor` and `storage repair-span-root`.

## Fiscal dates

`AnnualDateEntrySchema` requires `jobEndDate`; `kronosDefaultEndDate` and
`kronosDefaultStartDate` are optional. `UsDateSchema` checks `M/D/YYYY` or `MM/DD/YYYY` text shape.
`requireAnnualDates(config, clock)` selects the current `FY<year>` and throws
`FiscalDateNotConfiguredError` if absent. `assertNotPast` also validates real calendar days and leap
years and refuses `jobEndDate` before `clock.todayLocal()`. Today is valid. Kronos reporting dates
may be in the past and receive no staleness comparison.

The map defaults to `{}`, so a consumer requiring a date refuses until the current year is configured.
A schema-shaped date is not proof of a real calendar date; fiscal consumers use `requireAnnualDates`
instead of reading the map directly.

## Not built yet

- The Settings dashboard reads person-scoped Settings and storage readiness through the served client. The protected-settings projection exposes fixed-name presence booleans.
- ChatGPT OAuth and Responses OCR are wired to the selected dashboard diagnostic and worker provider registry. Account access and workflow cutover still require their live checks and operator sign-off.
- Profile encryption keys use the OS credential store; encrypted credential records remain independent private local files.

### Profile storage admission

Dashboard startup inspects registered ready/cancelling people and initialized pending sign-ups under genuine exclusive installation and
maintenance ownership before ordinary admission, HTTP or credential consumers. Supported SQLite
schemas 8–14 receive a verified same-person backup and the stopped forward migration, followed by
current-schema health readback. Current stores are inspected without another backup. Missing,
corrupt, foreign and future databases refuse with `STORAGE_PROFILE_UPGRADE_REFUSED`; they never
initialize empty storage. Only a genuinely not-yet-created sign-up with its planned credential
operation and no key/database is left for ordinary setup creation. Pending setup and logout remain
owned by their existing continuation protocols after upgrade and layout conversion. A pending logout
settlement is matched to the verified pre-upgrade image, with its continuation recorded atomically
in the upgrade journal. Before-image commit intent becomes prepared on the new image; an already
committed result keeps its result and request identities. Publication resumes from the current
verified image if startup stops between the SQL commit and operation publication. Layout continuation
uses its exact completed activation plan and verified backup in the same way. Opening a current workspace never schedules an app restart or upgrade.

The migration purpose binds immutable person/installation IDs, exact source and sidecar evidence,
canonical credential-head metadata and source fingerprints. It cannot read credentials or grant
ordinary writes. Failed native or descriptor closure retains the actual owners and lifetime listener;
no successor admission or automatic retry is permitted while closure remains uncertain.

Fresh machine bootstrap owns the registry, authority seal key and installation-control evidence without a root database or selected profile. A supported pre-profile flat store starts clean through the verified startup migration below; unsupported unbound state remains refused. An eligible dashboard state read can create one unnamed workspace under the profile lock after proving an empty registry and compatible operation custody. Creation uses the canonical credential key and an authenticated initial empty document. Publication uses the existing operation and registry journals and checks the exact initialized records before adding the workspace. The registry records workspace creation separately from a completed Duo onboarding. An interrupted creation can continue only its own recorded operation. If the blank workspace row is already published, stopped startup checks the exact registry witness, publishing operation and authenticated empty credential state before retiring the operation. Missing or changed evidence holds the operation before settings admission. A named draft or ambiguous store remains subject to its existing refusal and recovery. Canonical database metadata binds immutable installation and profile UUIDs before writable configuration or repository construction. Ready storage claims require canonical binding.

Admission identity has one owner in `storage/admission/admission-identity.ts`; only the token-protected `RuntimeAdmission` constructor registers identities. Profile children depend on genuine installation custody and actual captured person/session epoch. Ordinary mutation transactions admit current selection and session epoch before BEGIN and revalidate that same owner before COMMIT. Open-database liveness checks retain cleanup and inspection custody after revocation; they do not refresh stale effect authority. Setup remains bound to its exact current Signup2 operation. Publishing Finish permits only its existing exact publication-read callback, not ordinary setup credential access. Flat runtime callers remain refused.

Fresh machine initialization creates the fixed private process-lock directory before publishing its installation locator. The dashboard validates that directory before profile composition. An existing installation with a missing, symlinked, wrongly owned or non-private directory refuses without recreation or permission changes.

Worker bootstrap acquires genuine machine admission, captures selection and takes exact profile-database process custody before issuing a child or opening SQLite. Protected access, worker effects and browser actions repeat current-owner checks. Unproved closure propagates retained `RUNTIME_CUSTODY_UNCERTAIN`; actual child CLOSE, not only exit or a closed browser context, controls native release.

The dashboard opens the sole ready person on a local state read. A held person remains
unavailable. A new browser obtains a session only through the loopback guard, and a mounted
runtime is revalidated before reuse. Stale credentials cannot select a person. Erase Relay data
revokes access for all browsers. Startup settles any interrupted session closure before opening the workspace.

Account erasure resumes only the recorded deletion. It rechecks the registry, browser closure,
remaining files and credential custody before advancing. Any retained stage must match the exact
next journal state. Once erasure has advanced, recovery requires proof that the native key is
already absent. A changed source or uncertain closure retains the deletion record.

Registry publication spools each selection change through the existing local timeline log with a closed reason code, fixed caller path and old/new generations. It records the attempt before the registry write and settlement after it, without profile IDs or credential values. An unavailable log refuses the transition; a failed publication retains its existing recovery evidence.

Session settlement retains all three canonical records and the native key. The controller first blocks operator access and holds new-run admission for the active runtime generation, then cancels and awaits command and worker drainage, actual owned-child CLOSE and account closure under the current profile capability. UNKNOWN writes remain held and prevent settlement. A process-local drain proof binds the original profile epoch and exact native custody snapshot. The native database owner proves the logout source before Assistant revocation. Synchronous settlement refuses a missing, pending or changed proof, rechecks the source and publishes the revoking operation before advancing the epoch. A failed drain retains custody and leaves the epoch unchanged. The exact metadata prefixes normalize selection clear and cancelling state; stale epochs, another person or substituted source refuse. The controller then owns one stopped settlement operation. Its prepared→commit-intent→done evidence captures requests/time/IDs once and brackets one native SQL transaction with exact before/after images. Recovery reuses existing canonical receipts and preserves UNKNOWN fences; any third image holds. Native writer close precedes ready-row publication and operation removal. Stopped inspection copies come only from the fixed-source snapshot factory; generic copy delegation is refused. A subsequent dashboard activation issues a new runtime generation, so the previous generation's admission hold does not become an orphaned hold when the workspace reopens. Settlement alone never erases or restores credentials.

Dashboard HTTP and SSE producers, timers and notification observation drain before settlement revokes
the profile epoch. Final subscription diagnostics finish under that original authority. Reconnecting
subscriptions receive `PROFILE_SESSION_STALE` during the transition and after settlement.

Cold continuation requires an immutable pending-operation/source observation captured during genuine one-shot native startup. The observation is retained by the root lifetime across maintenance leases and its verified fixed-layout transfer.
A second composition on the same live controller cannot manufacture that fact. After new-controller closure proofs, readonly source snapshots and the same stopped settlement protocol handle exact metadata/SQL prefixes. Old ordinary handles remain revoked; stopped access grants no general epoch bypass or credential effects.

Settled worker reservation IDs retain allocation provenance. Closure authenticates the exact origin,
revision and canonical retirement command. Remove-worker retirement requires
`retiredAt == auditedAt == completedAt` and `admittedAt <= proof.checkedAt <= completedAt`;
plan-excess retirement requires `retiredAt == proof.checkedAt`. Pending or UNKNOWN commands and
verification or recovery holds continue to block closure.
A fresh additive Run allocation may retire without a lease only when its original controller retains
positive proof that the refused Spawn unwound before entering the spawner. The private capability
binds the exact allocation, admission, supervisor and audited refusal; a missing process or record
cannot issue it. Explicit drainage settles only that unchanged final member through an atomic
ordinary Plan retirement, retaining the refused Spawn and audit. Capability consumption follows the
outermost COMMIT. A crash before retirement loses that authority; completed retirement remains
read-only history. Spawn attempts and unknown outcomes retain uncertainty.

Automatic profile restore requires the exact workspace-bound `OfflineMaintenanceOperation` issued by the genuine root lifetime. Startup recovery issues that operation before admission and passes the same object into the exclusive installation lease. The automatic path consumes it once and retains it through validation, source IO and owned closure. Copies, foreign roots and expired operations refuse before effects. Older runtime lock artifacts produce `RUNTIME_OLD_BUILD_ARTIFACTS` without interpretation or deletion. Current credentials, native keys, counter floors and machine evidence stay outside the SQLite payload. Whole-machine rollback without an independent retained witness refuses before staging. Replay accepts only the captured prior or exact one-epoch successor registry/control pair and reuses that successor without advancing twice.

Source snapshot removal, isolated binding and copy database closure, authenticated source/control descriptors, stopped backup descriptors and actual restore/process-custody close paths are owned closure boundaries. Failed closure raises `AuthoritySourceClosureUnprovedError` from the pure `storage/source-closure.ts` and retains the exact failed resource privately for the failure lifetime. When work and cleanup both fail, Relay checks both `error` and `suppressed` on the disposal error as well as causes and aggregate members. A validation failure alone remains ordinary when database and snapshot cleanup succeeds. An uncertain close never authorizes exclusive admission release or automatic retry.

### Account deletion

A fresh installation opens an empty workspace on its first eligible profile state read.
An interrupted closure blocks opening until settlement completes. Preserve unfinished setup
evidence and report any refusal. After confirmed erasure the next eligible state read opens
a fresh workspace. A lost reply never authorizes repeating the erasure.

The confirmed `POST /api/v1/profile/delete-account` command requires the confirmation's
`expectedProfileId` and `expectedEpoch`. The server compares both against the session-authenticated
selection before acquiring its transition lock, with no intervening await. A mismatch refuses before
draining work, detaching or erasing data. The command stops work and awaits native settlement.
The route checks maintenance custody, retained upgrade archives and native process support
before closing any open Duo re-enrolment. If any of these checks fails, Relay
leaves the pending re-enrolment and its browser open. After closing re-enrolment, the route
rechecks the session and drains work. The Assistant disconnect proves its resource closure,
then holds credential custody while stopping the log writer and preparing any provider revocation,
including discovery. It then rechecks native custody, session owner, confirmed epoch, protected
registry and retained upgrade archives. A refusal before intent publication leaves an active
Assistant connection and the session epoch intact. The `account-deletion.json` intent binds the
installation, operation, person and confirmed epoch. Relay publishes it and starts any required
revocation or local credential clearing without yielding. The workspace epoch advances after successful
disconnect and account closure.
The same checks and intent publication run when no Assistant session exists. Only that live attempt can replace the
intent with a full erasure plan after native settlement at the next epoch. The plan captures exact
file and directory membership, native key metadata and prior and next registry and browser
documents. Stopped custody and process closure precede erasure.
Unresolved or parked writes refuse before erasure, preserving their UNKNOWN/no-retry evidence.
The refusal is `PROFILE_DELETION_SAVE_UNRESOLVED`. When no worker holds the save's run, it comes
before Relay pauses or stops any work.
The operation deletes the native key, the person's managed tree (including local backups, artifacts
and browser profiles), and canonical machine credential files, then removes only that person's
registry and browser rows. External exported files and remote Duo registrations are outside
local erasure. A retained installation-control or browser-root upgrade backup for the person
refuses erasure during plan capture and replay, preserving the shared archive. Startup resumes
only a published plan's exact captured prefix. Stopped recovery can retire
an abandoned publication stage only after validating it against the current source and any
retained intent. Changed or unknown
members refuse.

A full disk or a stop can cut a file off while Relay writes it. Startup removes a cut-off file only
when its bytes begin exactly as this deletion writes them:

| File | Startup |
| --- | --- |
| Intent stage without an intent | Removes it and opens the workspace |
| Intent or plan stage beside an intent | Removes it and settles the intent |
| Erasure progress stage | Writes it again and continues the erasure |
| Registry publication of this deletion that changed nothing yet | Removes it and repeats the step |

A complete record of another installation, person or operation refuses, and so do unexplained bytes.

An intent without a plan proves that erasure did not begin. Dashboard startup settles the logout,
then attempts the plan once. When the plan is published, startup finishes the erasure. When that
attempt fails, the same startup withdraws the deletion. It first verifies the intent, registry row,
workspace binding, credential head, native key and Duo file. If any of them is missing or changed,
startup refuses with `PROFILE_ACCOUNT_DELETION_REFUSED`. A withdrawal
removes the deletion's own unpublished stage to free its space, writes `account-deletion-notice.json`,
returns the profile row to `ready`, removes the logout operation, clears the local Assistant sign-in and removes the intent. The notice records the decision, so a
later start finishes an interrupted withdrawal and never returns to the deletion. Startup sends no
provider request. Other entrypoints refuse while the intent exists.

A logout that fails before it is committed can leave its database open, so the same startup cannot
withdraw. That startup records the decision in the notice and refuses. The next startup skips the
logout, withdraws and opens the workspace. Startup records the decision only when the logout
operation is readable, belongs to the intent, has no settlement or a `prepared` one, and no registry
publication is pending. Otherwise it records nothing and the logout runs again.

At `commit-intent`, the next startup can withdraw the deletion if the stopped database matches
the logout’s `before` fingerprint and differs from its `after` fingerprint. Relay verifies the
database owner, source file, registry, session and stopped-store witness before withdrawal.
An idle logout can have identical fingerprints. In that case Relay records withdrawal only if
SQLite still has the original transaction open after the failure and Relay rolls it back.
The next startup checks the notice and the stopped database against the logout before opening.
A lost commit acknowledgement or a rollback on a later retry cannot prove the original outcome.
Relay stays closed while settlement fails. A logout marked `done` must finish publication.

Startup settles the deletion before it makes up a noted quit-time backup, so a deleted person leaves
that note and a withdrawn deletion gets its backup.

The intent records the Assistant disconnect as `not-needed`, `local`, `unconfirmed` or `confirmed`.
`local` means that Relay cleared a stored sign-in that had nothing to revoke.
Relay can clear a lapsed Assistant sign-in before a late busy check refuses deletion. It keeps
only the resulting credential revision for retries of the held command in the same profile and
epoch. If that revision still matches, the retry records `local` in the intent. If startup then
withdraws the deletion, the notice asks the operator to sign back in to the Assistant.
A replacement account changes the revision, so Relay discards the earlier reminder and records
the replacement account's own disconnect result.
Relay writes `unconfirmed` before it sends a revocation. The workspace shows the notice until the
operator dismisses it with `POST /api/v1/profile/account/deletion-notice/dismiss`. A new deletion
uses a new operation and removes the earlier notice.

The command checks custody, retained archives and native process support before it stops work or
records an intent. It then reports deletion only after journal removal. When it fails after the
intent was recorded, its reply carries `deletionRecorded: true`. When Relay cannot read whether an
intent exists, or the intent is gone after a failure, the reply carries `"unknown"`. Settings → Account
issues the typed command once per confirmation.

### Private onboarding custody

Show setup browser opens one draft-owned full bundled Chromium window on macOS and Windows on the Relay Fast Duo extension's
existing setup page. The sign-in action opens a separate tab in that same context, acquires the
original protected Details only after verifying the exact UCSD SSO document and form controls,
then submits that pinned POST form once. A direct HTTPS `duosecurity.com` landing opens the tab without
acquiring credentials; the flow verifies the landing independently of its starting URL. Navigation and pinned
submission timeouts have distinct closed diagnostic codes. Successful opening is reused in that context;
a failed portal opening can be retried in the same tab. Login does not prove either enrollment method or MFA completion.
The provider sends a closed recovery hint through the existing extension broker. Manual sign-in
advice requires a known sign-in timeout on a trusted URL. Untrusted pages say not to enter a
password and to close that tab; unknown refusals never suggest signing in there.
An active attempt's lost stop acknowledgement retains uncertain custody until that exact attempt's
startup, reporting, UNKNOWN retention and callbacks settle within its closure deadline. Only the
same owned browser's complete context, page, process and callback closure plus profile deletion
can then supersede that stop failure. Other failures refuse replacement; reopening never retries
or confirms an enrollment.
Failed browser cleanup records its bounded phase in the private Duo diagnostic log. A native probe
that settles after the closure deadline cannot remove the profile or permit replacement.
Only a Playwright target-close poll failure whose worker did not close before its context may
settle with context closing. Other poll failures retain their causes even if closing overtakes their
asynchronous handlers. Closing status alone never proves closure: the context event,
tracked pages, settled callbacks, native exclusion and profile cleanup are still required.
An unproved setup-browser closure holds setup recovery with `BROWSER_CLOSURE_UNPROVED`; reads and commands
retain that refusal without reacquiring the held file locks. The dashboard preserves the draft and
asks the operator to close and reopen Relay. Proving the old process and its exact browser root unused is required before
cleanup. A draft without a proven settlement path stays protected.
The provider carries uncertain browser-close results and their original cause through Cancel and
Finish drains; an absent cause does not turn uncertainty into available authority.
Show and Open focus the selected page and its owned Chromium window, restore a minimized
window and activate its exact process through AppKit or Windows foreground APIs. Return to Relay
uses the original app/window captured before launch; the extension cannot supply a native target.
Close setup tab removes only that extension tab. Focus failures never establish enrollment proof. Failed attempt initialization must settle before closure; it is retained as a failure
without preventing proved worker and browser cleanup. Reopening never rearms the failed attempt.
The first attempt failure retains only its closed `kind` and `causeTag` values. The existing debug
event writer records the same facts as a pinned Duo failure correlated to that attempt in the
draft profile timeline. Raw exception messages, stacks, credentials and account values are excluded. Interception, forwarding, backend receipt, reply, scoped refusal, abort and timeout stages use the same writer. Abort and timeout retain UNKNOWN, including before scope binding, and never permit another capture.
The extension UI receives public draft status and exact attempt commands, never login credentials.
Before enrollment capture is armed, verified native Duo documents may query capability support or
pass a sign-in request to the captured browser implementation. This path exposes no software key,
enrollment, persisted credential, counter reservation or readiness proof.

`profile-onboarding.ts` issues exact operation/generation/method attempts. Software FastDuo readiness
requires native pending-key acknowledgement and ceremony plus either exact scoped operator CONFIRM
or an observed exact-credential request; an unobserved portal acceptance remains false. The security key is the only Duo method:
the extension answers Duo's platform availability check with false, refuses platform enrollment, and workflow logins sign only
with the stored usb key. Public method states display these receipts; they do not authorize publication. Each SIGN uses a
distinct durable reservation nonce.

Setup uses the broker-verified top-level Duo page. Same-origin child frames are not
additional enrollment targets. Credential IDs remain canonical
base64url in Duo custody and convert to standard base64 only at the Chromium protocol boundary.
Actual provider failures still retain their error and block Finish through the existing custody checks.
The first open of a credential store retires any stored transport `internal` row and its head counter.

Settings → Account starts a `duo-reenrol` operation beside the active session. An unnamed
workspace with Duo not yet set up needs both saved UCSD fields and an authenticated empty Duo
record. The first operation binds its draft account to the current session generation and protected
Settings revision. Changing that revision requires cancelling the draft and starting again.
Relay accepts a revision-zero empty record only after authenticating the file. A missing or damaged
file blocks enrollment. Replacement still needs a ready key or the receipt
for removing the last key.

The draft owner stages the proved security key. Workflows can use only the existing ready set.
Commit checks the ceremony and confirmation. For a first key the authenticated intent also covers
the operation, session generation, protected revision and a digest of the draft and its attempts.
Only one completed attempt may follow closed retries. Its generation, account, browser scope and
credential must match the staged key. Duplicate attempts and unresolved outcomes block publication.
Relay publishes the key, marks the same workspace
ready for Duo and then removes the journal. Stopped recovery checks the same proof before completing
an interrupted publication. If startup holds the workspace and retires its selection, exclusive
registry publication records a digest of the exact recorded first-key operation atomically with
the retirement. Only stopped reconciliation at that immediately succeeding unselected generation
can use this evidence. A later selection change clears it. The authenticated credential and
publication proofs remain required. Cancellation leaves the workspace and its history intact.

The commit fence proves the profile idle and sets an in-process commit hold in one authority
transaction; the intent, head and record then publish under that hold, and the hold clears only once they are proved. A failure
after the intent gets one validated reconciliation, never a retry, and the result is reported uncertain; a recorded intent keeps
every session of that profile stale until boot reconciles it under stopped custody or holds that person. Erasure refuses while a draft is open; cancel and the internal close their callers run first abandon an uncommitted draft by
discarding only its rows. Boot proves every uncommitted draft's setup browser closed, closes its attempts and marks it aborted, so it
can never be started, shown or committed again. Boot discards the rows and the operation at once for the profile it selects;
otherwise the next workspace open uses the recorded uncommitted abort for that profile before the ordinary protected
credential read and before the session is returned. Both discards hold the credential writer lock, refuse any re-enrolment
stage not named for the draft account, and authenticate and validate the protected record against the current owner and key
before they remove or publish anything. A protected record that is missing, damaged, bound to another owner or key, or at
another revision refuses with `DUO_CREDENTIAL_UNAVAILABLE`; one that still needs conversion refuses with
`CREDENTIAL_CONVERSION_REQUIRED`. Each refusal keeps the aborted operation, draft rows, stages and credential head for a retry
once the record is valid. A failed discard blocks opening until the next attempt. An uncommitted draft does not refuse a stopped repair claim on
its profile; a recorded commit intent does.

Draft Duo publication resumes only its authenticated prior/next intent, including stopped recovery.
Under the registry mutation lock, setup refuses a new operation if a registered person or a
sign-up operation already exists. Finish and restart check the same boundary before publishing
a new person. They can continue the original operation for that person.
The native onboarding Finish intent binds the registry change to database, key, protected credential
and Duo evidence. Recovery validates the same evidence before completing an interrupted Finish.
Finish recovery retains the exact Finish identity and immutable method receipts; it does not repeat
enrollment or create a replacement generation. Whole-draft cancellation drains provider custody,
retains its authenticated original encrypted apply as an explicitly owned transaction source, and
uses canonical credential erasure. An exact draft-erasure intent retains journal/anchor custody until the final abort intent takes over; first-anchor recovery requires the authenticated absent prior anchor and exact expected next journal. The durable abort intent owns full membership proof before source,
key and operation removal, in that order, then deletes the remaining profile directory and erased local Duo document. Dead-writer recovery authenticates the exact retained abort source before separating it from a writer's staged document; the source is never discarded as a stale temporary file. Unknown copies, effects or closure retain HOLD.

Stopped incomplete-profile reclassification requires the exact original apply, key and never-Duo
witnesses plus fresh canonical SQLite counts including deleted runs, write attempts, receipts and
artifacts. It withdraws registry publication into a private draft while preserving the same
database and key during withdrawal. The resulting unfinished draft is removed by startup recovery. Eligibility requires genuinely empty storage or
exact authenticated unsaved revision-one initialization, with every snapshot bound to the initial
or current-active endpoint. Unbound or intermediate snapshots, saved or advanced settings, business,
deleted, UNKNOWN, write, control, diagnostic or artifact history refuses, as does missing, corrupt or
unsupported authority. This is not a generic legacy owner claim or an automatic startup conversion.

A pre-profile native6 flat store at the pinned installation root is migrated at dashboard startup,
before profile runtime composition. It does not become a profile and none of its runs or credentials
are carried into sign-up. Runtime admission retains flat detection only for this migration and the
stopped backup command.

Startup proves native browser and OS process closure before archiving or erasing anything. The
stopped raw-byte archive excludes recognized credential, browser/auth and runtime containers;
those sources remain intact until the archive and its exact source membership verify. Backup or
verification failure stops startup with `PROFILE_FLAT_STORE_MIGRATION_FAILED` and preserves all
source data, including credentials. The archive lives outside the removed state at
`.tracker/control/storage-backups/<installationId>/`. Its historical rows stay opaque and are never
adopted into a new person.

The finite start-clean reader accepts the known plaintext native6 credential layout. Encrypted,
key-bearing or unknown layouts refuse before browser preparation or erasure; no native key account
is inferred from old HR data. Registered-person credential/key erasure stays with its canonical owner.

After verification, schema2 `flat-start-clean.json` binds the archive operation, source digest and
membership, planned private authority seal key digest, recorded probe timing and deletion cursor.
Each unlink or empty-directory removal first records the one pending member. Recovery accepts only
that member's exact present/absent outcomes: prior members must be absent and later members must
remain unchanged. New files, changed evidence or a substituted archive refuse. Fresh native and OS
closure precede recovery, even after the old database is gone; the saved operation supplies timing
and the physical census uses the remaining exact membership. An uncertain resource close retains
its actual admission and lifetime.

Empty registry publication reuses the exact prepared seal key and verifies every existing publication
prefix. A reset that already published marker 10 finishes its empty document 5, verifier file,
key and continuity witness in that order. The reset retains the original registry digest in
`flat-start-clean-complete.json` before stopped login removal begins. The receipt must match
exactly one published key throughout the move from `profile-pepper` to `authority-seal-key`.
Normal bootstrap then uses current registry readers and an eligible state read creates a fresh workspace. Installation markers,
artifact-root identity and the empty fixed process-lock directory stay in place. Ordinary document
and report roots outside the erased state are preserved.

Backups are automatic. In-session retention stops without deleting any backups if a database or manifest is a symbolic link or has multiple hard links.

All Windows dashboards await the backup in the backend because its Windows job
ends with the backend. The existing stop deadline applies. Where storage custody is available, a
deadline that interrupts the backup leaves the pending record for startup. The next start retries the recorded people under the lifetime lock.
Windows holds the state, timeline and dashboard files and their present WALs and journals together
during the manifest move. Relay checks the identities of all three copies and rules out SQLite
companions before publishing the manifest and again before clearing the attempt note. A Windows
backup counts only when its final manifest exists and its attempt note is gone. Relay checks the
source files, stopped-store witness, startup receipt step and final manifest identity before removing
the note. Discovery, retention and retirement replay all exclude attempts that still have a note.
The Windows session scheduler rechecks file identities and companion absence even when it reuses
a previous hash check. If a copy changes or gains a companion, the scheduler stops that check
without retiring an older backup. This applies to the state file under any permitted name and to
both logs. Missing or unclaimed session members, directories and hard links stop retention.
Windows removes each file through a handle matched to its recorded identity. Shutdown retention
rechecks every remaining backup before renaming a manifest for retirement. Before each removal,
including the retirement marker, replay checks the keepers and checks for companions at every
retiring database path, even when a previous attempt already removed the database.

If Windows moves a database but Relay cannot verify its destination, Relay keeps the attempt note.
Startup enters a fresh Windows backup scope for the profile before each cleanup pass, including
the pass after repair. If the Windows file check finds a busy file during attempt recovery,
Relay warns, keeps the attempt note and temporary folder, and continues store inspection.
Other cleanup errors can lead to repair or a hold for that profile. Startup stops if Relay
cannot prove source closure or required maintenance custody is unavailable.
Startup checks recorded identities throughout the authority backup folder before clearing the note.
If a member moved to an unexpected name, Relay warns and keeps the note, the displaced file and
any replacement. This also applies when the original destination is empty.
After a crash, startup moves a matching unfinished manifest back to its temporary name without
replacing any file. The manifest must match the recorded identity and name the exact shutdown or pre-upgrade
copy. A pending note hides both kinds. Pre-upgrade copies end in `.sqlite` without the
`.shutdown` suffix, so shutdown retention skips them. Windows still refuses upgrades.
Startup clears the note only after it finds the same manifest at its temporary name and
each declared database at its exact path with its recorded identity, one link and no SQLite
companions. If a file is missing or replaced, Relay warns and keeps the note and remaining files.
The backup still does not count. Startup retries the recorded people.

Crash recovery trusts Relay’s private attempt notes against accidents and crashes. It cannot protect
against someone deliberately editing those files. Relay removes only matching single-link files in
the recorded attempt folder and the note itself through checked handles. Missing or damaged notes
and hard-linked leftovers trigger a warning. A hard link blocks whole-profile custody, but Relay
can still check other private attempt folders individually. Until Relay proves custody of the whole
profile, it cannot safely save a warning marker. It warns once per attempt in each process, so a
fresh process can warn again. Once Relay has full custody, it saves a marker for the attempt.
Later processes skip the warning while that marker remains.

At shutdown and on retry, Relay reports “Backup could not be confirmed” if the moved manifest
changes or a recognized refusal prevents confirmation. A retention failure after confirmation
reports “Backup made. Clean-up is not finished.” The stop continues after these warnings and
after a recognized “Backup not made” refusal, such as a busy or changed file, and keeps the
pending record. An inconclusive Windows custody check, an aggregate error or an abort fails the
stop even inside a publication error. Every other backup failure fails the stop and keeps the
record, including a failure of machine storage, profile admission or the held maintenance
operation. An unproved close, including a hash stream close, also fails the stop.

On other dashboard launches, after clean application resource closure, the `dashboard` command spawns a detached `storage finish-shutdown-backup <workspace> <profileId>...` finisher and exits; the finisher takes the lifetime lock the dashboard released, obtains stopped exclusive custody and verifies a SQLite backup for each handed READY saved person. An accepted stop first adds the people due a backup to `.tracker/data/shutdown-backup.pending.json`, marked `stopping`, so a stop that skips or fails the backup leaves the record for the next start. A record an earlier quit left unfinished stays unmarked. A start never waits on a record marked `stopping`; handing the people to the finisher clears the mark. A record that cannot be written makes the stop report an error after it finishes. Whoever next holds the lifetime lock completes the record, and only people backed up or no longer in the profile registry leave it. An accepted stop also drops people who are no longer registered. Held and signed-out people stay, and so does every person when the registry cannot be read. The finisher backs up only recorded people and removes the record afterwards, and a starting dashboard that finds the record backs those people up before serving, keeping it if that fails, so an unfinished backup is never lost or counted. Its output goes to `.tracker/data/logs/shutdown-backup.log`. Other compositions take the backup in process before stop resolves. The shutdown backup reuses the stopped source's native authority inspection when the staged copy has the same normalized SQLite image digest and schema. A missing or different digest requires a full inspection of the copy. The copy always passes its own SQLite integrity, file and log checks before the manifest is published. On these platforms a backup counts once its manifest exists. Shutdown backups use the `.shutdown.sqlite` filename class. Each person's backup first removes that person's startup receipt. Relay issues a new receipt for the exact source image it fully inspected before retention on Windows and after retention on other platforms. The new receipt keeps the removed receipt's evidence-plan claim only when that receipt was authentic for the same build and the claim's input fingerprint matches the inspected source image. The pinned source witness is checked before and after that write, so a crash, kill or failed check leaves no receipt. Retention checks each manifest's binding and its copy's bytes and keeps this quit's verified backup. A shutdown pair can be retired only when this quit's backup and at least three verified backups in total are provably newer. A newer copy must have a creation time and authority generation at least as high as the older copy's, with at least one strictly higher. Ties and conflicting order can leave more than three retained copies. Restore inspects a backup fully before using it. Pre-upgrade backups and the pre-erase flat archive stay protected. Retirement first durably renames the obsolete manifest to `.retiring`. Startup and shutdown finish that exact same-person record before full backup inventory: three provably newer verified shutdown backups must remain even if their timestamps are ahead of the current clock. Before deleting any remaining file, replay verifies the remaining log copies and database, then rechecks their identities, the retirement record and the keepers. Replay accepts files already removed by an interrupted deletion. The record disappears only after copy deletion and directory sync.

Shutdown admits each current profile through the stopped backup purpose under the held stopped machine owner, verifies worker, browser, Duo and control custody closed before and after backup, and repeats native browser closure against the exact source. Never-initialized settings and retained ordinary files keep their meaning; parked write evidence is copied without resubmission.

For an accepted quit, the release command clears its hold after it proves stopped custody and
verifies exactly one new shutdown backup for the quit's installation, person and time window.
Verification checks the manifest, database copy and retained logs. An ambiguous quit or failed
verification retains the hold across invocations and blocks another launch through the release
command.

Shutdown pins the source database and its WAL, SHM and journal before the first custody read.
Each person’s backup reuses one full inspection of that source while repeating browser and resource
checks. A changed source refuses the backup. The written copy receives its own full inspection.
Native browser closure precedes copying the source. A private in-memory closure observation binds
the exact operation, admitted source, browser census and directory identities. Backup revalidates
that observation and read-only OS closure at IO boundaries. Copied, foreign, expired or changed
observations refuse. Unproved closure retains actual owners and the lifetime listener. Manual backup,
restore and recovery commands do not exist. Automatic repairs retain their records and logging on
disk without publishing a dashboard notice.

The flat archive copies the original SQLite database and every present sidecar unchanged, along
with recognized HR-managed files. Its schema2 source intent records files, directories and absent
database companions, source modes, sizes and SHA-256 digests. Entire recognized Chromium profile,
credential, key/auth and runtime containers are excluded with exact private member/digest census;
unknown source shapes refuse. Credential-free means excluding Relay's identified credential owners,
not scanning arbitrary HR payload bytes. Unretired, nonterminal and UNKNOWN historical rows remain
opaque bytes: archiving never retires, cancels, adopts or retries them. Registered-person backup and
UNKNOWN-write protections stay at their existing owners.
Every source file keeps its bytes and mode throughout archive IO. Path and descriptor identities
remain transient same-operation checks. Receipt authority is exact operation/source membership and
bytes, with independent copy readback and fresh physical closure before completion; it persists no
inode authority. Empty source directories are metadata only; physical copy directories are exactly
file ancestors. The schema2 receipt is an immutable archive, never a person restore manifest.
A fresh automatic archive acquisition probes again; changed post-probe source refuses with STORAGE_BACKUP_SOURCE_CHANGED
and preserves the first verified archive and source.json. It never overwrites that receipt or
creates a versioned substitute. An exact interrupted copy prefix may resume; missing, extra or
corrupt completed copies and old schema1 receipts refuse.
A genuinely abandoned admission mutex requires current closed process custody and exact backup,
source-record, allocation and recovery-history evidence. Unproved source closure retains custody.
