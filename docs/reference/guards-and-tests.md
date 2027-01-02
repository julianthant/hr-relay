# Guards and tests

This reference describes test selection, runner containment, coverage policy and guard registration.
[Root instructions](../../AGENTS.md#testing-instructions) own agent check schedules and runner authorization.
[The codebase map](codebase-structure.md) owns source and test locations. The assigned brief owns
acceptance scope and the gate schedule. A declared test, scenario ID, or guard is not evidence that
it ran.

Tracked TypeScript files use LF on every platform through `.gitattributes`. The build id and
reviewed-source pins hash the exact checkout bytes; consistent line endings preserve those byte
checks when generation moves between Windows, macOS and Linux.

## Contract fingerprints and build id

`compileWorkflow` computes `descriptor.contractFingerprint` in memory from the declared shapes only: the
workflow-kit version (`WORKFLOW_KIT_VERSION`), id, version, input, canonical input and result schema
hashes, the entry graph, each task contract's id, effect and schema hashes, and the execution sequence
when it differs from dependency order. `taskImplFingerprint` derives a checkpoint's `implFingerprint`
the same way. Task titles, labels and source paths stay outside those declared shapes. No file is
generated and no source is read, so compilation stays browser-safe, and shared code edits never
invalidate Retry, Recover or claims.

The bundled backend uses precomputed workflow fingerprints. `scripts/build/backend.ts` compiles every registered workflow while it
builds and passes the `{ workflowId: fingerprint }` table to the bundle as the `RELAY_WORKFLOW_FINGERPRINTS` define.
`compileRegisteredWorkflow` in `workflow-descriptors.ts` passes each entry to `compileWorkflow` as its precomputed identity, and refuses a
registered workflow the table lacks. Source runs and the browser have no table and compute the fingerprint live.

The app build id (`src/backend/runtime/build-id.ts`) hashes the worker-runnable source under `src/backend`,
`src/workflow-kit`, `src/workflows`, `src/models`, `src/rules` and `src/cli.ts`, the `package-lock.json`
entries those files load (ordinary, optional and peer dependencies with nested resolution, every recorded
platform binary included) and the Node version. `src/dashboard` and frontend-only packages are excluded.
The prebuilt bundle computes its id without reading source or loading tsx. Its id hashes the name of its `dist/backend/`
generation, which is the content hash of every file in it, together with the generation's `build-id.json` and the Node
version. The build writes `build-id.json` before naming the generation. It lists the packages the bundle imports, and
the id resolves their `package-lock.json` entries at run time, so a changed module gives a new generation and an
`npm ci` that changes one of those entries gives the same generation a new id.
A computed `import()` or `require()` specifier in the bundle stops the build by name.
`scripts/dev/secure-env-bootstrap.ts` captures it before loading the application graph; a worker refuses
to start when its id differs from its parent's. A missing source root, an unresolved required dependency
or an unclassifiable import specifier stops startup by name. The id is stamped on each run envelope and
checked only before a write's first effect; it never enters a contract fingerprint or claim, Retry or
Recover admission.

`scripts/build/windows-observer-policy.ts` bundles the canonical shared `privatePathRejects`
implementation as CommonJS for the two isolated Windows SQLite observers. esbuild is a direct
pinned build dependency; Node builtins and Koffi remain external. The ignored artifact and input/digest
metadata live under `node_modules/.cache/relay/`. `npm run build:observer-policy` prepares them; it runs
before the CLI, dashboard, backend, smoke and benchmark commands and from the Vitest and Vite configs.
`npm run build:observer-policy -- --check` rebuilds expected bytes in memory and refuses missing or stale
outputs without writing. Unchanged bytes keep their timestamps.

Only Windows observer calls validate the metadata's confined public source/dependency inputs and
artifact SHA256; the child checks its artifact again before loading the shared native policy. Missing,
stale or changed assets refuse explicitly. There is no runtime build or TypeScript loader. POSIX
children retain plain CommonJS and never read this Windows asset. Restart source tools after changing
canonical policy inputs.

On Windows x64, `node --import tsx scripts/build/windows-runtime.ts <new-folder>` stages the pinned
Node executable, dashboard, backend and Electron entry. The build keeps the external packages in the
esbuild output lists and their locked dependencies. It includes Koffi because the app loads it by
name at runtime. It keeps the tracked sources and configuration for dashboard identity, the lock for
build identity, Fast Duo and the observer inputs, including the esbuild package description.
Offline staging reads each archive by digest from npm’s bundled cacache. A cache miss stops the
build. Online staging uses npm’s bundled pacote to read the cache or fetch the locked URL.
The builder checks the archive against the lock’s SHA-512 digest before extracting
it in a fresh directory with scripts disabled. It checks the package name and version before staging.
The staged Playwright CLI downloads full Chromium into a fresh
`relay/node_modules/playwright-core/.local-browsers` directory at build time.
The build checks the installation marker, revision, version manifest and required assets
before the startup inventory hashes the browser files. The npm lock authenticates the installer
and revision metadata. The browser download relies on HTTPS and has no independent digest in
the lock. The packaged backend uses this local copy through `PLAYWRIGHT_BROWSERS_PATH=0`.
The Windows browser test sets the same value, loads Playwright from the staged runtime and checks
that the worker starts the staged executable.

The trusted Electron entry and the packaged `relay-backend.js` each check the startup inventory
before importing their application code. It covers `node` and `relay`, including Chromium and Fast Duo.
Each entry checks `relay/dist/backend` separately by generation hash. Workers skip the full inventory.
Each backend and worker checks its generation, module list
and observer files. A worker that needs job assignment waits first. Each process checks module paths
and bytes when resolving dependencies, including nested CommonJS loads. The native loaders use
the checked Windows x64 binaries. The backend pins the observer metadata digest. Each fresh SQLite
observer checks its artifact and the Koffi files bound into that artifact before loading the bridge.
A failed check stops startup or refuses the observation. The Windows test reports staged file and
byte counts.

Setup and updates must authenticate the release and protect the installed files through the last
child exit. This includes Electron itself, its resource selection, `app/package.json` and
`app/main.mjs`. Windows loads `node.exe` and its DLLs before the first JavaScript check. The launcher
must control DLL search paths and clear unsafe startup options, preloads and compile cache settings
before Electron or Node starts. A directly launched stub cannot authenticate itself or reverse an
earlier load.

## 1. Test layers and ownership

The [root codebase instructions](../../AGENTS.md#project-overview) own source mirroring and filenames.

`tests/architecture/test-layout.test.ts` checks canonical filenames and existing tracked source
owners. It permits the exact `architecture/`, `mocks/`, `perf/`, `types/`, and `support/` subtrees
to have their own organization. It rejects alternate test suffixes, unmatched source paths, and
helpers that hide test registrations behind a helper-style name. It also requires every `src/`
source file over 400 lines to have a mirrored `<name>.test`, `<name>.integration.test`
or `<name>.<topic>.(integration.)test` `.ts` file, or an entry in
`tests/architecture/support/helpers/untwinned-sources.json` whose reason names the existing test
file that covers it. An entry fails as stale once its file gains a mirrored test, drops to 400
lines or under, or disappears.

| Layer | Owner and selection | Evidence |
| --- | --- | --- |
| Unit | `<module>.test.ts`; Vitest `unit` | Deterministic decisions, schemas, fake task contexts, and DOM wiring with injected ports. A unit test may use an isolated temporary store or folder it creates and removes. |
| Integration | `<module>.integration.test.ts`; Vitest `integration` | Real isolated SQLite, sockets, processes, browser adapters, and composed execution. |
| Architecture | `tests/architecture/**/*.test.ts`; Vitest `architecture` | Repository-wide boundaries, registries, source/AST checks, and negative controls. Some guards also exercise real adapters. |
| Types | `tests/types/`; `npm run typecheck` | Type inference and illegal calls pinned with `@ts-expect-error` and positive controls. |
| State gallery | `tests/smoke/dashboard-states.gallery.ts` | A frame and the state rules for every story; run by the `smoke` job. |
| Performance | `tests/perf/**/*.test.ts`; Vitest `perf` via `npm run test:perf`. `tests/perf/dashboard-benchmark.ts` via `npm run perf:dashboard`. | Fixture performance checks outside coverage, deterministic structural counters, and separately reported host-dependent timings. |

A test that opens a database, including `:memory:`, starts a process or socket, drives a browser,
or executes a composed workflow belongs in integration unless it is a repository-wide architecture
guard or a performance test under `tests/perf/**` in the dedicated `perf` project. A DOM test opts
into `@vitest-environment jsdom` per file. DOM wiring assertions do not establish visual parity.
Compare DOM nodes by identity, as in `assert.equal(document.activeElement === button, true)`: a
failing `node:assert` equality formats a jsdom node without bound and exhausts the runner's memory.
`dom-node-assertions` rejects node-typed arguments to those comparisons.

Use [startOwnedChild](../../tests/support/helpers/owned-child.ts) for long-running test processes.
For a bounded Node command, `captureNode` accepts a staged executable and working directory.
Pass the readiness signal to pending waits and await `stop()` before the next case.
Set `env` to supply the full child environment. Standard streams use pipes. With
`stdio: "ipc"`, the readiness callback can also wait for a child message. Shutdown sends
`"stop"` over the connected channel before group signals, within the same stop budget.
Set `reportForcedStop: true` when the harness requires a graceful exit. A forced TERM or
KILL then counts as a child exit failure even during startup.
With `skipTerm: true`, the child gets the whole IPC stop window before KILL. Without
IPC this option sends KILL immediately. Use `expectedExit` for an exit code or signal
that the test itself asserts. Use `ownedChildFailures` to unpack only aggregates created
by the helper. For workers that the production spawner starts in the parent group,
register `ownWorkerChild` at spawn and await its direct-child stop after pool shutdown
and before closing the database or releasing the profile.
Elapsed time determines readiness and release timeouts, including late rejections.
A single failure is rethrown unchanged. With multiple failures, `AggregateError.cause` and
`errors[0]` hold the original failure, followed by the other failures in `errors`.
Shutdown waits for the direct child's `close` event before releasing files. On Windows it
force-stops a remaining child directly. On POSIX the helper also owns the process group.
It sends TERM, then KILL at the stop deadline if needed, and requires `ESRCH` from a group
existence check. Descendants that leave the group or start a new session are outside its
scope. Missing closure proof or an expired deadline prevents release and fails shutdown.
Signaling, reaping and release share `stopMs` plus a two-second grace. Release gets at most
`stopMs` from the remaining time. In `release(signal, assertActive)`, pass the signal to
cancellable operations and call `assertActive()` after waits before changing files. It checks
elapsed time even when the abort timer has yet to run. Keep folders unique to each case.
The [import guard](../../tests/architecture/tooling/child-process-imports.test.ts) caps direct
`child_process` imports at the recorded count for each existing importer and zero for new files.
Lower the baseline when removing imports and delete entries when their last import disappears.

Shared reusable fixtures, helpers, and executable child entrypoints live under
`tests/support/{fixtures,helpers,processes}/`. Architecture fixtures and helpers may sit beside
their guard owner. `tests/architecture/tooling/test-data-ownership.test.ts` checks shared-data
imports and the recorded deferred-capability exceptions. Shared data stays inert at import:
credential, provider, database, and browser effects occur only through admitted executors.
`tests/architecture/tooling/test-runtime-root-isolation.test.ts` rejects test filesystem mutations
rooted in real runtime paths and requires browser factories to use isolated profile roots.

Add an interleaving case for every new or changed async open, close, or teardown path. Use
`tests/support/helpers/interleaving-harness.ts` and wrap the injected async dependencies at the
path under test. Give each replay fresh state. The harness discovers the dependency calls on a
successful open, holds each call's result in a separate replay, and starts close before letting
the open finish. After both settle it checks for retained resources and names
the failing dependency and call position. If the contract requires a resource to be gone at the
instant close resolves, capture that state in the close callback.

Retain each test that uniquely protects a failure mode. Consolidation requires the same failure
mode, seam, and oracle, with a mapped surviving test that still fails for the defect. Expected
answers remain independent of the producer under test. Tests never rewrite tracked generated files
in place. Generator behavior is exercised in scratch directories so parallel
readers cannot observe temporary corruption or silently repaired inputs.

Only the operator runs `npm run speed:profile` and the other
[bench commands](../../scripts/bench/README.md#timing-window) on the main Mac under Fleet custody of `timing-window`.
A ticket pins speed work with tests in task CI.
The [speed profile](../../scripts/bench/README.md#operator-speed-profile) reports each target
on a private clone or seeded store. The `operator-speed-profile` architecture guard keeps the
command out of workflows, tests, hooks, Fleet configuration and other npm scripts. Task CI
exercises the measurement library on seeded data without enforcing host timing targets.

The dashboard checkpoint (`scripts/bench/dashboard-checkpoint.ts`, described in `scripts/bench/README.md`)
holds the backend memory budget: on the built backend bundle, backend RSS p95 over five timed launches is at most
700 MiB at ready and at most 600 MiB added from ready to peak. A later checkpoint checks both. Checkpoint figures
taken with `--tsx`, including the earlier ones on #2658, #2664, #2665 and #2669, are not comparable with bundle
figures.

Dashboard read, storage doctor and timeline log writer workers use a 24 MiB V8 young-generation
limit. Process RSS also includes the old generation and native allocations.

Vitest fixtures and mock scenes use `America/Los_Angeles` explicitly. Mock browser contexts
use the same zone, so reviewed local dates and times do not depend on the host's time zone.

## 2. Vitest selection and commands

`vitest.config.ts` defines four named projects. `guard-manifest.test.ts` audits exact includes,
excludes, reporters, and single ownership of the test corpus. Every project fails when empty.
Coverage uses the unit, integration, and architecture projects.

| Project | Include | Exclude |
| --- | --- | --- |
| `unit` | `tests/**/*.test.ts` | `tests/**/*.integration.test.ts`, `tests/architecture/**`, `tests/perf/**` |
| `integration` | `tests/**/*.integration.test.ts` | `tests/perf/**` |
| `architecture` | `tests/architecture/**/*.test.ts` | None |
| `perf` | `tests/perf/**/*.test.ts` | None |

Scenario declarations in workflow contracts supply graph metadata. The configured Vitest projects are listed above. Role-derived scenario paths do not prove that a file exists.

| Command | Exact package script or purpose |
| --- | --- |
| `npm run test -- <paths>` | `vitest run --project unit --project integration --project architecture --project perf`. |
| `npm run test:unit -- <paths>` | `vitest run --project unit --passWithNoTests=false`. |
| `npm run test:integration -- <paths>` | `vitest run --project integration --passWithNoTests=false`. |
| `npm run test:architecture -- <paths>` | `vitest run --project architecture --passWithNoTests=false`. |
| `npm run test:coverage` | `vitest run --coverage --project unit --project integration --project architecture`. The staging-to-main release check uses shard reports instead of this package command. |
| `npm run test:perf` | `vitest run --project perf --passWithNoTests=false`. |
| `npm run test:watch` | Interactive `vitest` on unit, integration, architecture and perf. |
| `npm run perf:dashboard` | `node --import ./tests/perf/dashboard-utc.ts --import tsx tests/perf/dashboard-benchmark.ts`. |

Package scripts pass extra arguments through to Vitest.
`scripts/test/project-policy.ts` rejects empty, duplicate, orphaned, and multiply owned listings;
`tests/architecture/tooling/guard-manifest.test.ts` applies that policy to the real corpus and
injected violations.

Vitest uses isolated forks, file parallelism, `maxWorkers: Math.min(4, availableParallelism())`,
`globals: false`, and one `verbose` reporter. Test and hook timeouts remain **30,000 ms**. Worker
arguments include `--no-experimental-webstorage`, avoiding process-global Node localStorage.
The worker default belongs to the root configuration so CLI limits apply to every named project.
Project/file/suite and full behavior or refusal titles remain visible. Short units do not emit
per-assertion progress messages. Multi-stage harnesses may emit stable phase markers.
`development.yml` (`Development`) runs the fast plan on every [working branch push](../engineering/branches-and-checks.md#workflows-and-checks).
The [full-suite runner](#full-suite-runner) covers pushes to `development`.
The fast plan combines lint, static and privacy in `checks`. A coder push selects five unit shards,
three architecture shards and up to two affected integration shards, with no smoke. A landing head
is a pushed merge commit whose second parent is an ancestor of or equal to the pinned
`development` commit. It selects two unit shards, two architecture shards and up to six affected
integration shards. Browser-facing changes on landing heads also select smoke outside that cap.
Path filters determine which suites run, and the plan omits empty shards. Both plans keep every
eligible changed integration test and every test the selector explicitly requires for the changed
sources, even over budget. Other affected files fill the remaining time in order of import distance,
nearest first. A file that does not fit leaves room for a smaller one. The run summary lists files
past the cap and native or serial exclusions. The Staging to Production pull request runs the full suite.

Coder jobs budget 300 seconds each. Landing jobs budget 1,800 seconds of file time each
(`landingJobSeconds`). Three workers took about 17.5 minutes to run 45 minutes of file time
in [a wide dashboard run](https://github.com/julianthant/hr-relay/actions/runs/51488766069).
At that rate, 30 minutes of file time takes about 12 minutes, leaving room for setup and
variation within the 20-minute job deadline. A missing landing time counts as the mean of
positive integration times, or one second if none exist.

Landing runs use the 300-second target to choose up to six shards for the files that fit.
They assign those files longest first to the lightest shard. Each shard gets at most its
rounded-up share of files without a time.
The `development` gate requires checks, docs, every selected proof and
a skipped result for each omitted job. All development PRs use the result from the head push.
`pr.yml` runs only `PR metadata`. It checks names, branch scope and the workflow allowlist on
all development PRs and the closing line on Task PRs.
The seeded dashboard integration test runs in the ordinary integration job. It seeds each registered
scenario into a fresh temporary store and reads it through the dashboard backend. A PR that changes
stored data must update its affected scenarios in the same PR.
Edits and label changes rerun only metadata, independently of any in-progress fast checks.
`staging.yml` (`Staging`) admits `development` and the `main` release sync into `staging`. It defines the `portable` jobs. The gate requires `names` and the final `unit` proof to succeed.
`production.yml` (`Production`) runs its own release jobs on pull requests into `main` and operator
manual starts with a required title. `codeql.yml` supplies the separate required `codeql` check on pull requests into `main` and scans pushes to `main`. A ready staging release selects every suite and collects coverage. The `production` gate refuses failed/cancelled checks and pull request heads other than `staging` or `hotfix/*`.
The workflows share local actions and the typed selection, result and timing policy in
`scripts/test/ci-plan.ts`, retaining explicit budgets.
The root check rules own platform placement and release authorization.
`scripts/test/ci-files.ts` lists desktop forced shutdown, storage closure, backup and restore tests
in `NATIVE_FILES`. Browser process tests that require file isolation belong in `SERIAL_FILES`. `scripts/test/ci-run.sh` lists a project through
Vitest, selects the job's files with that script, and passes the paths explicitly. Local unit and integration projects exclude every
`NATIVE_FILES`, `SERIAL_FILES` and `SERIAL_STORAGE_FILES` entry unless `RELAY_TEST_NATIVE=1`.
`ci-run.sh` sets that variable before it lists, so each slice still selects the same files. Naming
an excluded file on the Vitest command line prints that the variable is required and does not run
the file. `npm run test:pc` sets `RELAY_TEST_NATIVE=1` for its Vitest listing and run.
Selection refuses when a named file is no longer
listed. Files are packed longest first onto the least-loaded job using
the preceding successful run's `ci-timings` artifact, seeded by `scripts/test/ci-durations.json`
when none is retained; unmeasured files count as the positive median, or one second.
Zero-rounded measurements still receive positive work. Native proofs and `SERIAL_STORAGE_FILES`
count their full time and run in separate single-worker invocations. The padded-receipt upgrade
and startup-upgrade fixture run in the storage group: their stopped backups and real native
closure probes require isolation from competing storage files within their existing budgets.
Other native files count half because two workers share them.

| Job | Runner | Jobs | Contents |
| --- | --- | --- | --- |
| unit | Ubuntu | 3 | unit files except `NATIVE_FILES`, plus `LINUX_NATIVE_FILES` |
| architecture | Ubuntu | 2 | architecture files |
| integration | Ubuntu | 30 | integration files except `NATIVE_FILES`, `SERIAL_FILES`, and `SERIAL_STORAGE_FILES`, plus `LINUX_NATIVE_FILES` |
| perf | Ubuntu | 1 | `npm run test:perf` on ready Staging/Production pull requests |
| smoke | Ubuntu | 1 | `npm run test:smoke` on the built dashboard on ready Staging/Production pull requests |
| native | macOS on ready staging release, ready hotfix, and manual release runs | 5 | `SERIAL_FILES` alone, `SERIAL_STORAGE_FILES` alone, then native unit and other integration files |

Full staging runs also include `lint`, `static`, `privacy`, `perf` and `smoke`. [Branches and checks](../engineering/branches-and-checks.md) describes the Staging queue and draft policy.
Each shard downloads the same `ci-balancing` input and uploads Vitest JSON reports as `durations-*`.
Report basenames include the runner OS and selection group, so merged artifacts preserve both platforms.
For a file reported by both platforms, the shared timing map retains the slower observation regardless
of report order. For plans that publish `ci-timings`, CI merges successful groups into inherited timings for the next run. Omitted suites retain their prior measurements. When shard end times spread more than a minute,
also refresh the committed seed from a successful run:
`gh run download <run-id> -n ci-timings -D <dir>` then copy its generated `ci-durations.json` to
`scripts/test/ci-durations.json`. Corrupt reports and download failures fail CI.
A new test file requiring native platform proofs belongs in `NATIVE_FILES`, outside Ubuntu shards.
`LINUX_NATIVE_FILES` names the `NATIVE_FILES` members that pass on Linux (28 files, never a serial or storage file; the READY-bound upgrade proof is four files that share `tests/support/helpers/storage/ready-bound-upgrade.ts`): Ubuntu shards run them because `ci-run.sh` sets `RELAY_TEST_NATIVE=1`, and the macOS native shards still run them. The full-suite runner runs them too. `tests/scripts/test/ci-files.test.ts` pins the list.
Both platforms select from this one list; platform refusals remain failures until their proof is implemented.

### Full-suite runner

The WSL host is a dedicated full-suite runner driven by the Fleet loop, so a failing test that no change selects shows up on `development`. It is not a GitHub runner or a required check and blocks nothing. The loop compares results, reruns newly red files and files Bugs. The [root test instructions](../../AGENTS.md#testing-instructions) still require agents to use GitHub Actions for tests, typecheck and lint.

[Fleet configuration](../../fleet.toml) enables the suite for development merges. Before enabling
a runner checkout, verify a clean `npm ci`, Chromium's shared libraries and a parseable full-suite
result at a `development` SHA on that checkout.

Run the command in the checkout whose HEAD is the commit under test:

```sh
npm run test:pc -- --sha <full-sha>
npm run test:pc -- --sha <full-sha> --files tests/<path>.test.ts tests/<path>.integration.test.ts
```

`--sha` may come before or after `--files`. `FLEET_RESULT_FILE` names the result path. Before preparation, `test:pc` refuses a Node version below the `engines.node` floor in `package.json`, prints both versions and exits with code 2. The command runs `npm ci`, installs Chromium, builds the dashboard and runs Vitest with three workers. It takes `RELAY_TEST_RAM_MB` and `RELAY_TEST_TIME_SCALE` from `scripts/test/test-settings.json`, refuses to run when either key is missing, and keeps test temp in `/dev/shm`. The CI test jobs load the same file into their environment through `scripts/test/test-settings.ts`, so the runner and CI cannot disagree. The host also needs Git, one initial `npm ci` and Chromium's libraries (`npx playwright install --with-deps chromium`).

The suite is every unit, integration and architecture file outside `NATIVE_FILES`, `SERIAL_FILES` and `SERIAL_STORAGE_FILES`. `LINUX_NATIVE_FILES` stay in, as on the Ubuntu shards. `--files` runs only the named suite files. For automatic confirmation, Fleet sets `FLEET_RERUN_FILES` to the path of a nonempty JSON array of suite paths and passes only `--sha`. Both selectors reject paths outside the suite, and the command accepts only one selector per invocation.

| Exit | Meaning | Result file |
| --- | --- | --- |
| 0 | every file passed | written |
| 1 | at least one file is red | written |
| 2 | the run could not start or finish (arguments, HEAD mismatch, preparation, a missing or inconsistent report) | absent |

Confirmation and red-on-base use [one Vitest adapter](../../scripts/test/vitest-api.ts) to match
each path to a single project and run exact specifications. Confirmation rejects duplicate or
missing results and files with no collected cases. A skipped or unstarted case counts as a platform
skip only when its file and full title are in [the platform-skip list](../../scripts/test/platform-skips.json)
and the listed platform is not the host's. Every other skipped, todo or pending case is a run error
named by file and title, and so is a listed case that is not collected or that runs on another host.
Add each new platform-gated case to the list with the one platform it runs on. A unit test
over [the skip-list loader](../../scripts/test/platform-skips.ts) fails task CI when an entry names
a missing file or a title that no declared test in that file produces, so a rename or removal
updates the list in the same PR. The skip summary and
every error print even when a file fails. Errors only in red files keep the red receipt; any other
error prevents a receipt. Cases a failed `beforeAll` stopped stay under their file's red row.
Failed files retain the first diagnostic, including nested suite and hook failures.
The [adapter guard](../../tests/architecture/tooling/vitest-api.test.ts) keeps runner discovery and
report parsing there, including summary counts and the JSON success flag. The existing duration
artifact reader retains its current fields.

The result is strict JSON (`pcResultSchema` in `scripts/test/pc.ts`):

```json
{
  "sha": "<full-sha>",
  "counts": { "files": 2, "passed": 1, "failed": 1 },
  "files": [
    { "path": "tests/a.test.ts", "status": "pass", "error": null, "fingerprint": null },
    { "path": "tests/b.test.ts", "status": "fail", "error": "<first error>", "fingerprint": "<sha-256>" }
  ]
}
```

`error` is the first reported error in the file's task tree, including nested suites and tests, with checkout and temp paths replaced by `<root>` and `<tmp>`. `fingerprint` hashes the message without its stack, temp names, identifiers and numbers, so one cause keeps one value across runs and files. The runner requires exactly one result per selected file and clears any old result before validating the request. A Vitest unhandled error that names a file makes that file red with the error. Vitest names the file in a crashed worker's `while running test file` cause or in the error's `VITEST_TEST_PATH`. An unhandled error that names no file, or a file Vitest left unfinished, gives exit 2 with the errors on stderr.

### CI scheduling

Development runs `plan`, `checks` and the final `development` job on `ubuntu-latest`.
On working branches, `checks` runs lint and typecheck first. When the plan selects architecture,
the same job runs the formatting and exception-growth checks, touched-file comments and
deleted-comment obligations, child-process imports and private-module imports. It runs the
original Vitest files with their planted cases. The architecture shards exclude those four files.
Ubuntu test shards start after planning and run alongside `checks` and the docs job. Smoke,
red-on-base and platform proofs wait for `checks` to pass.
Staging and Production keep the four files in their architecture shards.

On Task pushes, the [Development workflow](../../.github/workflows/development.yml) compares the merged
Windows inputs with the development commit pinned by the plan job. Changes to the launcher,
storage, native picker, Windows fixtures or runner inputs select one Windows job. It runs the registered `.windows-native.integration.test.ts` files from
`NATIVE_FILES` and `SERIAL_FILES` one at a time. Selection fails if a listed Windows proof has no
registration or a registered proof is missing from Vitest. The gate requires success for matching
changes and a skipped job otherwise.

A full staging run uses three Ubuntu unit shards, two architecture shards and thirty integration shards, plus lint, static, privacy, perf and smoke. Ubuntu unit and integration use three workers. macOS native unit and integration use two. Serial and storage use one. Ubuntu jobs other than unit put test temp on tmpfs and have 20-minute
budgets; macOS jobs use a RAM disk with Spotlight indexing off and have 30-minute budgets. Budgets are
hang guards. CI sets `RELAY_TEST_TIME_SCALE=2.5` from `scripts/test/test-settings.json`; `tests/support/time-scale.ts` multiplies the
Vitest test and hook limits, test wait helpers and the browser deadlines tests pass to product code by it.
Local runs use 1. Product defaults are unchanged. Remaining steps run after a failed serial proof
unless the workflow is cancelled, preserving failure visibility, and any shard failure fails its suite.

Lint, static checks and privacy run on all three plans. Ready Staging and Production pull requests also run perf and smoke in separate
Ubuntu jobs, including Markdown-only changes. Both jobs install Chromium,
build the dashboard and use tmpfs for test temp, like an Ubuntu integration shard. Drafts and
manual releases select neither job. Draft Staging and Production PRs select only affected unit files;
`ready_for_review` triggers all applicable suites. Only operator-started manual full-release
dispatches bypass the draft limit.

| Changed paths | Routine suites selected |
| --- | --- |
| `AGENTS.md` or `CLAUDE.md` at any depth, with only Markdown changes | Architecture. |
| Other Markdown only | None. |
| Source, scripts, configuration, dependencies, shared test helpers or fixtures, unknown non-Markdown paths | Unit, integration and architecture. |
| Unit test files only | Unit and architecture. |
| Integration test files only | Integration and architecture. |
| Architecture test files only | Architecture. |
| Mock scene files only | Architecture. |
| Mock scene helpers, fixtures or entrypoints | Unit, integration and architecture; unit and integration also import these. |
| Local or perf test files only | Architecture; local remains machine-only. Ready Staging/Production PRs also run perf and smoke. |

Select the union for mixed changes. Development uses fast affected integration selection when integration applies. Affected selection follows runtime imports, string-literal paths and segmented `join`/`resolve(process.cwd(), ...)` paths to `tests/support/processes/` fixtures a test starts as child processes, and `new URL("<relative>", import.meta.url)` literals a fixture or helper in `tests/support/processes/` or `tests/support/helpers/` uses to start a sibling fixture. It also follows `new URL("<relative>", import.meta.url)` literals and segmented `join`/`resolve(process.cwd(), "scripts", ...)` paths from any file to a script under `scripts/`, and `new URL("<relative>", import.meta.url)` literals a module in `src/` or `scripts/` uses to start a worker or child entry, so a test that starts a script is selected when any module that script imports or starts changes. The planner follows literal `"scripts/..."` entries passed to `fork`, `spawn`, `spawnSync`, `execFile` or `execFileSync`, including the script after Node or tsx options in an inline argument array. It ignores script names used as fixture data or as arguments after the entry. A path literal that names no tracked fixture or script fails the planner with that path. Staging and Production drafts select only affected unit files among the test suites. Staging PRs from `development` execute the portable plan plus perf and smoke.
Staging, hotfix and manual releases also select native work. Production accepts `staging` and `hotfix/*` pull request heads. Operator manual releases select all routine
native suites. Machine-readable docs count as configuration. Release authorization belongs to the
root check rules. Protected branch pushes do not repeat CI.

The [red-on-base planner](../../scripts/test/red-on-base.ts) reads two committed trees with
`node --import tsx scripts/test/red-on-base.ts <base> <head>`. Its JSON lists new or changed
`it` and `test` declarations by file. The plan uses literal title values, title templates
including `${...}` placeholders, and the source text of other title expressions. Case comparison
ignores trailing commas. The plan reports native and
serial exclusions by list name, with `SERIAL_STORAGE_FILES` taking precedence on overlap. It lists
explicit `.skip` and `.todo` declarations as case deltas for the caller to handle. Invalid refs
and syntax errors fail planning. The command emits the plan without running any tests.

On `task/**` pushes, the fast plan's `red-on-base` job uses the development commit pinned by
the plan job as its base. It overlays only the listed test files from the merged tree onto that
commit and runs the listed declarations on Ubuntu. The proof creates Vitest from the base's own `vitest.config.ts` and
classifies every changed test path, including a path with no case change, with
`project.matchesTestGlob`. A path that no base project matches fails the job with
`not collected by any Vitest project`. It builds exactly one specification per listed file with the
matching project's `createSpecification`, so no filter can load a sibling file whose path shares a
prefix. A parameterized declaration must fail for every
collected row. A passing, skipped or missing result fails the job unless an exception covers it.
The result must match the collected ID, module, declaration line and column, and full case name.
Proof runs override configured and per-test retries and repeats with zero. The disposable overlay
records handler entry after fixture resolution. A red result requires one entry, the same error
escaping the handler and the test function, and exactly one recorded error. Setup, teardown,
suite and module errors invalidate proof. Unattributed failures report `ambiguous` and exit 1.
The summary retains known hook names, for example `ambiguous: hook-failed (afterEach)`. A listed file that cannot import or collect on the base
counts every listed case in it as red with `collect-failed` and the first error line. No trailer is
needed for that case. A pending or skipped case (`.skip`, `.todo`, a filtered title) fails the job
with its reason.
The job summary records results and exclusions. GitHub error annotations identify each refused
case, missing result and uncollected file. Trailer errors name the commit and point to the listed
test file or, when no file is available, the proof script. A successful proof emits no error
annotations. An empty plan succeeds.

Before every push, run the planner on the committed branch.

```sh
node --import tsx scripts/test/red-on-base.ts --trailers "$(git merge-base origin/development HEAD)" HEAD
```

Each line shows the file, case title and either `trailer: <reason>` or `needs red on base`.
The command checks trailers without running tests. Add a Git trailer for each listed case you
did not write to fail first, including moves, splits, renames and harness-only changes.
Match the file and case title exactly and give a nonempty reason. Use `all` only when the
whole ticket changes no behavior. Run the command again after committing trailers.

```text
Red-On-Base-Exception: {"file":"tests/path.test.ts","case":"case title","reason":"Explains why the case can already pass"}
Red-On-Base-Exception: {"all":true,"reason":"Moves tests with no behavior change"}
```

CI reads trailers from every non-merge commit in `<merge-base>..HEAD`. An exception remains in
effect after Fleet merges development into the task branch. Malformed trailers or exceptions
that match no planned case fail the job and name the commit.

Development metadata runs in a separate group from fast checks, so edits do not cancel fast checks.
New pushes supersede older runs for the same key. Development has no shared admission lane.
CodeQL cancels superseded runs for the same pull request.
Staging queues complete runs in `ci-runners` and Production queues complete runs in `release-runners`.
Both queues use `queue: max` and `cancel-in-progress: false`, including updates to the same PR.

`development.yml`, `staging.yml` and `production.yml` define fast, portable and release jobs respectively.
All three pass the selected suites and shard numbers to
[local composite actions](../../.github/actions/). The `development` gate verifies the fast plan directly
from its job results. Portable and release plans retain the suite summaries. Release plans add unit proofs. Selected portable
suites require Ubuntu success; selected full-release unit/integration also require native
success. Expected omissions must be exactly skipped; malformed selectors, matrix counts and
missing outputs fail. Each portable or release plan uses one checkout/install to check proofs,
merge durations, publish timings only after all proofs pass, and perform final verification. It has no separate timings job.

Development uses the committed
seed immediately when the repository search for `ci-timings` returns zero total and an empty
artifact list. Any other result or a failed search continues to timing discovery. Discovery
enumerates registered IDs for Staging and Production, orders their successful histories together
and uses the newest retained artifact. Valid no-history or no-retained-artifact cases use the
committed seed. A failed discovery API request also uses the committed seed. Download errors
fail CI.

Coder pushes use those full-check timings for file selection. Landing runs also look for a newer
successful Development run among the latest 100 successful runs with a retained report in the
latest 100 `ci-timings` artifacts. Development overlays those times on the full-check or committed
map for `ci-balancing`. Files missing from the newer report keep their full-check times.
Only landing runs use the combined map for affected file selection. If either Development lookup
fails, the plan warns and keeps the full-check or committed map.
Each affected integration shard writes a compact Vitest JSON report.
After all proofs pass, the Development gate merges those reports into `ci-balancing`
and publishes `ci-timings`. Files that did not run keep their times. Runs without affected
integration shards publish no timing map.

Membership verification compares an unsharded `vitest list --filesOnly --json` for unit,
integration and architecture with the union of the exact CI selections.
`tests/scripts/test/ci-files.test.ts` checks that each file lands in one job per shard plan and that
Ubuntu and macOS both select the forced shutdown test. It verifies that Windows selects both native and serial Windows proofs
and rejects a Windows proof without an eligible runner.
`tests/scripts/test/ci-plan.test.ts` tests the shared typed plan, proof and timing policy.
`tests/scripts/test/ci-files.workflow.test.ts` checks triggers, gates, local action calls and sparse checkout paths.
`tests/scripts/test/ci-files.fifo.workflow.test.ts` checks CodeQL supersession and the Staging and Production queues.
`tests/scripts/test/ci-files.prefix.workflow.test.ts` checks that the `deps/`, `perf/` and `spike/`
push workflows start only on their prefix, list only their own jobs and that Spike has no gate.
`tests/scripts/test/ci-files.shared-workflow.test.ts` reads composite steps and checks portable and release
selection, timing history, shard membership, coverage, proof gates and timing publication. Source/API-list checks are not the Actions graph proof: the operator reviews
the actual published staging graph to confirm no release workflow is loaded.
A ready staging-to-main release merges Ubuntu and macOS shard reports using `scripts/ci/full-coverage.ts` and enforces the configured floors.

## 3. Private test temporary directory

`tests/support/private-temp-setup.ts` runs once from Vitest's root global setup, shared by all
selected projects. It creates one directory with
`fs.mkdtemp` under `os.tmpdir()` (mode `0700` on POSIX; the per-user temp on Windows), points
`TMPDIR`, `TMP`, and `TEMP` at it for the workers, and removes it when the run ends.
`KEEP_TEST_TMP=1` keeps the directory. `tests/support/private-temp.test.ts` checks the directory
the workers see; `private-temp.integration.test.ts` checks project setup, invocation isolation,
permissions, compiled-loader reuse and parent/peer-safe teardown.

`compiled-process-setup.ts` transpiles source, scripts and shared test fixtures once into that
private directory. Test child commands use `testProcessImport()` instead of tsx. Its Node hook
loads cached JavaScript while retaining source URLs, direct-execution checks, IPC and scratch
checkout resolution. Each module is keyed by its TypeScript/TSX loader and source bytes; changed
or test-created sources are compiled on first use. A new run rebuilds the cache with the current
compiler and configuration. Worker threads and child processes started by `workerExecArgv` use the
loader file their parent runs on, so a dashboard in a test child does not compile its modules again.
Product launch commands and the explicit tsx serialization test keep tsx.

On macOS, `scripts/test/ram-tmp.sh <mebibytes>` formats an APFS RAM disk with `newfs_apfs` as
the current user, enables volume ownership with `sudo -n /usr/sbin/diskutil enableOwnership`,
sets the volume root to mode `755`, creates a `0700` directory on it, and prints that path. The
script fails if that volume still shows `noowners` or is not owned by the current user. The CI
mount step also fails if the volume still shows `noowners`. Point `TMPDIR` at the printed path
before Vitest; the private-temp setup still nests its own directory underneath and keeps its
checks. Eject with `scripts/test/ram-tmp.sh eject` and the volume path (the parent of the
printed directory). CI macOS test jobs mount 2048 MiB and export `TMPDIR` before the suite.
The mount logs physical memory, CPU count and requested disk size. Test jobs use 7 GB Apple Silicon
runners. Keep room for Node and Chromium;
raise the disk size only after a measured peak no longer fits.

`scripts/test/artifact-policy.ts` and its architecture owner keep generated coverage/test output
untracked and ignored, checking ignore rules independently of index membership. Correcting the
index is an explicit repository operation. Accepted task evidence belongs in the main checkout's ignored `.work/`
folder; the artifact policy's external-evidence-root check covers its injected listing, not that
brief receipt convention.

### 3.10 Durable run and receipt evidence

An execution claim uses the real composed production signal and admission path with an isolated
scratch environment. Fixture values alone do not prove execution, deadline handling, authority
admission, or persistence. Tests preserve the real schema parser, provenance collector, command
kernel, timeline writer, and receipt derivation at the seam they claim to cover.
Composition tests that replace browser sessions also pass the lease-backed `fixtureDuoCeremonyGates(clock)` through `duoCeremony`; they retain the real worker drain and never read operator credentials.

`tests/architecture/runs/evidence-receipt.test.ts` audits declared evidence classifications.
`tests/backend/runs/provenance/evidence-receipt.strictness.integration.test.ts` exercises receipt
validation, and `evidence-receipt.live-workflow-composition.integration.test.ts` in the same directory
exercises composition. Backup, doctor, and restore integration tests under
`tests/backend/storage/sqlite/` exercise preserved authority in isolated stores.
`tests/architecture/storage/storage-recovery.test.ts` scans the recovery boundaries.
The run's retained result and receipt are distinct from emitted progress events.

### 3.15 Local values and egress checks

`tests/architecture/logs/redaction-surface-scan.test.ts` checks the declared origins of each surface.
It uses `redaction-custody.ts` for settings and workbook boundaries, `redaction-egress.ts` for
display and provider checks, and `notification-trigger-events.ts` for event fixtures.
Canary tests for the receipt, provenance collector, and workbook library mirror their backend modules.
`tests/architecture/logs/no-secret-values-in-logs.test.ts` checks secret
interpolation and diagnostic boundaries. Complete local operator evidence retains supplied values;
provider prompts and OS notifications have separate egress restrictions. The source owners are
`src/rules/redaction/redaction.ts` and its schemas in `src/rules/redaction/redaction-schemas.ts`,
the receipt producers under `src/backend/runs/provenance/`,
and notification producers under `src/backend/runs/notifications/`.

`tests/architecture/logs/redaction-surface-scan.workbook.test.ts` pins the exact 55
`captured-hr-value` origins for mutable type labels, required-field IDs and values-only workbook
actions across request, status and durable records. These private values remain in
`operator-loopback` or `durable-authority` custody without retention exceptions. Each omitted
origin fails independently, and every leaf refuses process and OS-notification egress. The guard
also pins the exact five-field type shape and origin membership in retained workbook references
and start-plan references, keeping mutable editor metadata out of those retained types.

Canary tests first prove the planted value reaches the input, then exercise the real boundary.
A fake emitter or no-op collector that bypasses validation cannot prove the persistence schema or
provenance contract. Producer union coverage enumerates every emitted arm, including early-return
and refusal arms, rather than sampling a few shapes.

## 4. Verification checklist

The [root check rules](../../AGENTS.md#testing-instructions) own focused work, documentation-only validation,
pre-review checks and release gates. The assigned brief supplies exact paths and commands.

Before review, commit the task changes and check the draft from the worktree root.
Supply the ticket number and the path to the main checkout’s draft.

```sh
npm run names:check -- --issue "$issue" --draft "$draft" --owned 'scripts/ci/names-check*.ts'
```

Repeat `--owned` for each ticket pathspec and each always-allowed pattern in `fleet.toml`.
A directory includes its descendants.
Quote globs so Git receives the same pattern Fleet uses. The command compares
`HEAD` with its merge base with `origin/development`. It lists every changed path outside those
patterns, including both sides of a move. Omit the patterns to list all paths. The draft needs
one standalone `Closes #<issue>` line starting in column one in a top-level paragraph.
Leave a blank line before it after a list or quote and before any following horizontal rule.
Put each declaration and reason on its own line in a top-level paragraph. Headings, lists,
quotes and their continuations do not count. The check reads visible text, including decoded
character references. It ignores code, HTML, reference definitions, link destinations,
image attributes and titles.

- For an existing JSON object in `tests/architecture/` or `docs/guard-inventory.json`,
  list each added, removed or changed top-level key once, even in owned files.
  Use `<path>#/<key>`, escaping `~` as `~0` and `/` as `~1` within the key.
  For example, use `docs/guard-inventory.json#/guards` for a guard change and
  `tests/architecture/tooling/helpers/source-size-ceilings.json#/files` for a file ceiling
  reduction. A nested edit or array reorder counts as a change to its top-level key.
- Give the filename alone for a root array, an added or removed JSON file, or any other
  changed architecture file, including TypeScript helpers and fixtures. Reviewers check
  individual rows and counts in the diff.
- Put `Reason: <explanation>` immediately below each implied filename or one of its key
  declarations. For example, use `Reason: Update the import after moving the module.`
  One nonempty explanation per file suffices. The reviewer checks whether it justifies the edit.

Coverage selects unit, integration and architecture without perf. The perf project runs without
coverage instrumentation. Focused success covers only selected files. Required broad checks
remain assigned to the finalizer; a resource refusal leaves a check unrun.

Reused evidence identifies its tested tree, command/result, current candidate and verified unchanged
inputs. A changed contract, generator input, fixture, config or test-parsed document invalidates
affected evidence. A recording-only commit leaves unchanged code evidence applicable. Dated live
results describe their observation time, rather than current external readiness.

## 5. Guard registration and removal

`docs/guard-inventory.json` lists each guard on one line with `name`, `file`, `owner`, and
`invariant`. Write the invariant as one sentence that starts with the reason for the guard.
`tests/architecture/tooling/guard-manifest.test.ts` checks unique guard names and compares registered
files with recursive discovery of `tests/architecture/`. Missing or duplicate registrations and
entries for missing files fail the check.

Register each CI entry point in `scripts/ci/` with a `ciFile` on its guard or repository check.
The inventory and package scripts identify entry points. Workflow text is outside this check.
The [exception growth guard](../../tests/architecture/tooling/exception-growth.test.ts) compares
JSON pins and the reviewed catch register against the development merge base. It checks SQL
counts in the [SQL register](../../tests/architecture/storage/fixtures/table-sql-owner/exceptions.json)
and compares caller access for files present at both revisions. All matching private owners
must allow a caller. Removing the last owner opens the file to every caller and needs a ruling.
Adding protection or deleting the file needs no ruling for private access.
A private caller can transfer its access when it loses both the permission and the import,
and the new caller adds the same import clause for that target. A reviewed catch can move
or change its fingerprint when both fingerprints match their source, the old catch disappears
and the new catch retains the same kind and count. The guard pairs exact fingerprints first,
then compares the complete try statement or promise catch call without comments or whitespace
between tokens. Any other change to the protected operation, the handler or its default
needs a ruling. Each removed entry can account for one addition.
Never increase an existing baseline ceiling. For an approved addition or SQL pin increase,
copy the reported identity array into `key` in
[`exception-rulings.json`](../../tests/architecture/tooling/helpers/exception-rulings.json).
Include the repository-relative `path`, exact new `count` and a `ruling` link to the operator's
issue comment in this repository. Reviewers verify the decision behind the link.
Remove spent rows.

For additions to top-level or exported arrays and sets under `tests/architecture/`, put the
file path, `Ruling:` and the issue-comment URL together on one line in the PR body.
The architecture check enforces these declarations when it receives `PR_BODY`. Without it,
the check prints the files needing a ruling. Reviewers verify the linked decisions.
The Development workflow has no push trigger yet for `landing/**` batches.
The guard also rejects new fixture re-exports, joined statements and
lines over 200 columns excluding literal content. After matching unchanged findings within
each file, it pairs each removed joined statement or long line with one identical addition
elsewhere in the diff. Extra copies still fail.

A new guard accompanies a real recurring mistake. Its production target, violating fixture,
inventory row, and owning documentation land together. A positive control establishes the valid
case; a negative control establishes that the actual guard rejects the defect. An active scanner
must resolve a nonempty production file set. A literal name, comment, or unused function is not
executable enforcement.

The [text parsing guard](../../tests/architecture/tooling/text-parsing.test.ts) counts newline splits
and multiline regular expressions in JavaScript and TypeScript under `scripts/ci/`, `scripts/test/`
and `tests/architecture/`. Lower the [per-file counts](../../tests/architecture/tooling/helpers/text-parsing-baseline.json)
when removing uses. Read Markdown through [markdown-tree.ts](../../scripts/ci/markdown-tree.ts).
Use `markdownBlocks` for CommonMark and GFM nodes, `draftLines` for top-level PR prose and
`markdownPage` for documentation links, table cells and source lines.

The [benchmark clone guard](../../tests/architecture/tooling/bench-clones.test.ts) reserves
child process imports for the [launcher](../../scripts/bench/profile-launch.ts) and rejects
fixed local ports. The [clone lifecycle](../../scripts/bench/profile-clone.ts) owns preparation.
[Store access](../../scripts/bench/bench-store.ts) and [SQLite opens](../../scripts/bench/bench-sqlite.ts)
require a path in the active clone. The [result schema](../../scripts/bench/bench-result.ts)
checks each benchmark’s declared trials before it grades the samples. The lifecycle rebases settings before the callback runs. The launcher
filters the child environment and obtains the port from child readiness or the bound server.

[Clone lifecycle tests](../../tests/scripts/bench/profile-clone.lifecycle.test.ts) exercise the
launcher and child with synthetic workspaces. A matching closure receipt releases the working
copy even when a timing gate fails. A started child without proof of closure keeps its copy
for [manual verification](../../scripts/bench/README.md).

The `read-order` repository check replaces a SQLite file during a read, writes between heartbeat
pages and delivers command and foreground responses in both orders. A replaced snapshot cannot
publish. The command executor publishes only the current day request, even when an older
unslotted readback succeeds last. An unchanged authority reuses
the successful heartbeat retry. The stale-key control must repeat the walk and fail the reuse check.

The [dashboard deadline guard](../../tests/architecture/dashboard/dashboard-deadline.test.ts)
restricts `Promise.race` to the [client deadline module](../../src/dashboard/client/read-deadline.ts).
Read deadlines abort the underlying request.

`touched-file-comments` scans the committed TypeScript files a task changes under `src/`,
`scripts/`, `tests/`, and `electron/` against the development merge base. It reports each
comment by path and line. Files changed only on import lines are exempt. The scanner allows
shebangs, coverage directives, lint and type suppressions with a reason, and a first-line
`// @vitest-environment <name>` directive. Leave directives out of
[`kept-comments.json`](../../tests/architecture/tooling/helpers/kept-comments.json).

Each exception needs the repository `path`, exact one-line comment `text` including delimiters,
an HTTPS `source` URL for the fact and the Relay issue-comment URL for the operator `ruling`.
The guard checks new and retained entries, including unchanged files. Each entry must be unique
and match exactly one comment token. Remove the entry when the comment goes away. Reviewers
verify the linked evidence and approval. CI checks URL format offline.

The same scan checks removed requirements, including deleted files, block comments and
consecutive comment lines. It looks for must, before, after, only, never, require, requires, cannot,
order, ordering and at module initialization. For each removed requirement, put one line in
the Task PR body. Use the original block's starting line. Cite each deleted sentence once.
Unknown locations, mismatched sentences, malformed lines and duplicate citations fail.

When several sentences share a location, use `Obligation:` for each one. Include the exact
deleted sentence with whitespace collapsed. Cite repeated copies of the same sentence at
that location once. If several sentences match the start of a citation, exactly one must
leave a valid reference. The compact form `Proof:` can omit the sentence only when the
location has a single occurrence. Both forms accept test, type, lint and `none`
references. The prefix determines the form even when a sentence or test title contains a
vertical bar or the word `none`.

```text
Obligation: src/example.ts:4 | Save before loading the module. | test tests/example.test.ts | saves first
Obligation: src/profile.ts:8 | Only use known profiles. | type src/profile.ts | Profile
Proof: src/logger.ts:2 | lint .oxlintrc.json | no-debugger
Proof: src/report.ts:5 | none | Records the reviewer's clearance.
Obligation: src/list.ts:7 | Alias only. | none | Names an alias for the same registration.
Obligation: src/list.ts:7 | Example only. | none | Describes sample data.
```

If the scanner flags a note that states no behaviour, use `none | <reason>` as the reference.
Give a nonblank reason of at most 200 characters on one line. Draft and closing-line checks
list these declarations under “No-behaviour declarations for review”.

**Reviewer checklist** — Read each deleted note and its reason. Accept each `none` or raise
FIX. Always raise FIX if the deleted text states required behaviour.

For enforcement references, use the exact literal case title from the test registration, the type alias or interface name,
or the enabled rule ID in `.oxlintrc.json` or `.oxlintrc.shape.json`. For parameterized tests,
use the title template. The case, declaration or rule setting must exist at the topic head and
change against the development merge base. Moving it within the file does not count.
Disabled tests and suites do not count. Reviewers judge whether the cited change enforces the requirement.

The architecture check looks for changed candidates on push. The Task metadata check verifies
each reference against those candidates. Draft mode (`npm run names:check -- --draft pr-body.md`)
runs the same check against the merge base of `HEAD` with `origin/development`, so a passing draft
gets the same verdict from the Task metadata check. `npm run names:check -- --closing-line < pr-body.md`
also requires the closing line. When passing a branch name locally, check out that
branch first. In a shallow PR merge checkout the command fetches the parents’ history first.
Historical prose and descriptive table legends can use “before” or “after” without requiring enforcement.

`loosened-assertions` compares changed TypeScript test files against the development ratchet base.
It matches literal test titles within their suites and reports the original file, line and test title
when a kept case loses a direct `expect` assertion, uses a weaker matcher, or gains `.skip` or `.todo`.
Deleting a case or moving it to a different file is outside this comparison. The check is heuristic.
Review still checks changes to assertion helpers, computed titles and expected values.

Record an operator-approved exception in
[`loosened-assertion-rulings.json`](../../tests/architecture/tooling/helpers/loosened-assertion-rulings.json)
using the reported `path`, `title`, the trimmed original source `line` and the issue-comment URL as
`ruling`. Each entry applies to one violation in the current comparison. An unused entry fails
the check only when its test file appears in the diff against the base. Follow the
[cleanup rule](../../tests/architecture/AGENTS.md#baselines) for consumed entries.

`one-home-enums` scans literal Zod enum sets across source modules, including options declared
as module-level constant arrays. Share the owning schema
across process and wire boundaries and derive narrower readers from that schema. Each exception
names one declaration, its literal set and the reason it must stay independent or protected.

`cataloged-errors` checks every class under `src/` whose instances are assignable to `Error`.
A class that declares its own `code` or assigns `this.code` in its constructor must extend
`CatalogedError` or `CatalogedAggregateError`. The rule applies regardless of the code's type or value.
An inherited member alone does not count. The base requires a disposition, retry flag and wire text
source. The table in `failure-http.ts` maps each disposition to an HTTP status. Typecheck rejects a
missing disposition.
Classes that predate the rule are pinned at exact counts in
[`cataloged-errors-baseline.json`](../../tests/architecture/tooling/helpers/cataloged-errors-baseline.json).
The guard also pins the `instanceof` branches in `failure-status.ts` and `service-failure.ts` to the
failures that carry no catalog code and the read model error.
`CredentialMaintenanceHold` uses the refused disposition. `CanonicalCredentialError` uses the failed
disposition. Both use catalog text and set the retry flag to false. The mapper preserves the retryable
503 for `DashboardReadModelError` with code `DASHBOARD_READ_MODEL_UNAVAILABLE`.

`smoke-config` keeps `test:smoke` on the seeded Playwright config, limits it to the gallery and smoke
projects under `tests/smoke`, and rejects live dashboard ports and direct workflow starts in smoke sources.
Before the dashboard starts, the smoke fixture sets the page’s build stamp to `smoke` and the short
Git commit. Branch names can contain words the smoke checks reject in operator text.

Each smoke spec names its data with `test.use({ scenario })`. `empty`, `everyday` and `needs-you` seed the
scenario in a child process and serve the built dashboard from the real backend over that store
(`scenario-host.ts`). `live-lifecycle` is the hand-built world whose runs the `drive` helpers move; its
`seed(world)` and synthetic runtime configuration stay while specs need live run rows. A failed spec saves
its last frame under `tests/smoke/.output/states/`, the folder CI uploads.

The SQLite authority boundary requires the dashboard runtime and boot import to hand debug
appends to the log writer thread. The BFF repository refuses direct debug appends once bound.

A schema version on `development` is frozen. Use a new migration for shape changes and append its entry with `npm run schema:record`.

`names-check` (`tests/architecture/tooling/names-check.test.ts`) runs the shipped `names:check`
command over the shared table in `tests/support/helpers/names-check-cases.ts`. A wrong name was
reaching CI and spending a full run. Allowed branches are `main`, `staging`, `development`, `dependabot/*`,
`task/<kebab>/<kebab>`, `landing/<kebab>`, `design/<kebab>`, and `<prefix>/<kebab>-<kebab>` for `feat`, `fix`, `chore`, `ci`, `docs`, `refactor`, `perf`, `test`, `deps`, `revert`, `hotfix` and `spike`. A development pull request head must be
`task/<kebab>/<kebab>`, [`landing/<kebab>`](../engineering/branches-and-checks.md#branch-protection), `dependabot/*`, or one of those prefixes other than `hotfix` and `spike`. Only `development` (or `main`, the release sync) targets `staging`. A pull request title must be `<Area>: <text>`. A conventional title such as
`feat(ci): add names check` is rejected. An origin branch that already matches
`task/<feature>/<lane>` stays valid when its lane is an older name. A worktree folder is
`.worktrees/<feature>` or `.worktrees/<feature>.<lane>`. Staging runs that command in its first
job. On development PRs, the independent `PR metadata` job runs it and requires a standalone
`Closes #<issue>` line for Task heads. Title and body edits at the same head rerun the check.
`--all` lists off-pattern local branches and linked worktrees without deleting them.

`allowed-workflows` (`tests/architecture/tooling/allowed-workflows.test.ts`) exercises the check in the
`PR metadata` job and in the static jobs for portable and release pull requests.
The approved paths under `.github/workflows/` are `codeql.yml`,
`dependency-audit.yml`, `development.yml`, `perf.yml`, `pr.yml`, `production.yml`,
`release.yml`, `spike.yml` and `staging.yml`. Adding another workflow requires `needs-human` on
the pull request and a reviewed update to the exact workflow layout assertion. Applying or
removing a label reruns the metadata check on development PRs.

Before every `fleet done --pushed` or `fleet done --prepare-metadata`, run the [draft metadata check](../../AGENTS.md#setup-commands) on the exact head you hand off.
The `docs-impact` check compares committed changes since the merge base with `origin/development`
to paths and links in `docs/reference/`. It reports references on lines Git retains in the page diff,
including references to deleted files and both names of a renamed file. Each reference resolves to
one path. The check searches for paths under the section or row owner in both revisions before
falling back to the repository root. A shortened path can identify a file or
directory when its suffix is unique. Moving or removing the directory flags its reference.
Editing a file inside the directory keeps the directory reference valid.
The check ignores exact registry and baseline paths listed in `DOCS_IMPACT_EXEMPT` in
`scripts/ci/names-check.ts`. A change to any other file named in the same passage still
flags it. A link identifies its destination. A filename in a code block counts on the line
where it appears. Update each reported passage.
If the page still describes the behavior, give a specific reason of at least three words on its own
line in the draft, for example `Docs unaffected: docs/reference/stores.md — Only the test fixture moved.`
Start at column zero and write the explanation in prose. The check reports the line number for
TODOs, template prompts and any use of `Docs unaffected` outside a declaration, including in
lists, code examples and HTML comments.
The PR metadata job checks the task body against the proposed merge and its first parent.

With no draft, `docs-existence` (`scripts/ci/docs-existence.ts`, tested by `tests/scripts/ci/docs-existence.test.ts`) is the second
half of `docs:check`. Documents were naming scripts, pages and files that did not exist. It prints one line per problem
and fails on:

- `npm run <name>` in a tracked Markdown file or under `scripts/` with no matching script in `package.json`. A
  placeholder such as `npm run test:<suite>` matches any script with that prefix.
- a page under `docs/` linked from neither `docs/README.md` nor its folder's `README.md`.
- a path in [the codebase map](codebase-structure.md) that is not tracked. A path is a backticked folder ending in `/`
  or a file with a known extension. In a table's first column it resolves from the repository root, from the section's
  "relative to" folder or beside an earlier path in the cell. In other cells a path with a folder resolves from the
  row's folder or its parents, that section folder, the root or `src/`. A bare name, and every path in prose, matches
  the end of any tracked path. `dist/`, `node_modules/`, `.work/` and `*.local.json` are not checked.

Removal names where the invariant goes and updates its inventory entry and consumers in the same
change. The manifest protects against accidental removal or glob orphaning. It cannot prevent a
coordinated edit to both a guard and its inventory row. Review and operator authorization remain
the boundary for deliberate loss of protection.

The workflow-ID guard (`no-workflow-id-branches`) admits registered ids in generic code only at the
files listed with a reason for named ids; a new branch elsewhere, a stale entry or a missing reason fails.

`composition-wiring-only` (`tests/architecture/app/composition-wiring-only.test.ts`) keeps files under
`src/backend/app/composition/` to wiring. A SQL string in any case, a one-argument `prepare` or
`exec` statement call, or a `withAuthorityTransaction` callback that does more than one call with
plain references as arguments fails. A forwarded port such as
`work => database.withAuthorityTransaction(work)` passes. Today's sites are frozen by identity (file,
enclosing declarations and kind) with a reason each; a new site or a stale entry fails. `dashboard-refresh-boundary`
also fails a function named `use*` declared in a surface or app `.tsx` file, exported or not; hooks
live in the sibling `*-model.ts`.

The `src-imports-no-tests` guard fails when a module under `src/` imports from `tests/` or from a path named `mocks`.

In `scripts/bench/` and `scripts/test/`, shape lint rejects `?? 0`, `|| 0` and `?? []` so missing
measurements and incomplete runs stay visible. Check for missing samples before grading a run.
Initialize counters and groups explicitly when the first observation arrives.

The `source-size-ceilings` guard counts physical lines in TypeScript files under `src/`, `scripts/`,
`tests/` and `electron/`. The first matching role sets the file budget, from 200 to 600 lines for
ordinary roles and 1,500 for the named failure and migration catalogs. The CLI composition
entry point has a 250-line budget. Functions under `src/` and `scripts/` have a 200-line budget,
including nested code. Classes have a 15-method budget, including private methods, accessors,
constructors and fields initialized with functions. An oversized item must match its frozen
ceiling exactly. Lower the entry when the item shrinks and remove it when the item meets the
budget or is deleted. Development checks reject higher entries or totals. The one-time role
budget transition accepts new file and class ceilings measured on development and closes once
development has the versioned baseline. Staging and production check their own checkout and
baseline. See the [ordered role table](../../tests/architecture/tooling/source-size-ceilings.test.ts).

The `folder-guides` guard (`tests/architecture/tooling/folder-guides.test.ts`) counts physical
TypeScript lines in each folder and its descendants under `src/`, `scripts/`, and
`tests/architecture/`. Over 10,000 lines requires an `AGENTS.md` or at least one immediate child
folder over 2,000 lines with a guide in every such child. The repository `AGENTS.md` covers the
aggregate `src/` and `scripts/` roots. Each repository-visible `AGENTS.md` has a limit of 200 lines,
and each scanned folder over 2,000 lines needs its own row in the
[codebase map](codebase-structure.md).

The `module-interface-lock` guard (`tests/architecture/tooling/module-interface-lock.test.ts`) reads
`tests/architecture/tooling/helpers/module-interfaces.json`. Each entry names a module folder, its
interface files and its private file globs. A file under `src/`, `scripts/` or `tests/` outside the
folder fails when it imports a private file through an import, export,
`import()` call or `import()` type; existing imports are frozen as exact `frozenImports` pairs. The guard
also fails a file under `src/` or `scripts/` whose statements are only binding imports and re-exports (a side-effect import makes it more), unless
it is a listed interface, `src/dashboard/ds/ui.tsx`, or one of the frozen `frozenReexportFiles`. A
frozen entry that no longer matches fails. Architecture shards for development check each entry new
to the manifest against development: a frozen re-export-only file must already only re-export there,
and a frozen pair must already be an import there; a pair whose target development already listed as
private is refused, so those lists only shrink.

### Branch prefix scope

`branch-scope` (`tests/scripts/ci/branch-scope.test.ts`) exercises the rules the `PR metadata` job applies to a
development pull request through `scripts/ci/branch-scope.ts`. The scope check validates the development head before applying path and label rules.

| Prefix | Rule |
| --- | --- |
| `landing/` | A Fleet batch may combine paths from several members. Each member keeps its own prefix rules. |
| `ci/` | The pull request carries the `needs-human` label. |
| `docs/` | Every changed file is Markdown or sits under `docs/`. |
| `test/` | No file under `src/` changes. |
| `refactor/` | Every line with `expect` or `assert` in a changed test file survives unchanged. A line may move between test files. |

The other prefixes carry no scope rule.

### 5.1 Required source scanners

`tests/architecture/tooling/helpers/ratchet-arms.ts` dispatches the nine scanners named in
`rebuildRatchetActivation.requiredGuardNames`. In the same folder, `ratchet-specs.ts` selects files
and supplies fixtures. `ratchet-imports.ts` checks cycles and layering, and `ratchet-source.ts`
parses source files. `guard-manifest.test.ts` runs each scanner over the real tree
and its own violating scratch fixture. The scanners are not separate inventory guard files.

| Scanner | Current scope | Refusal |
| --- | --- | --- |
| `fail-loud-catch-default` | `src` | Catch or promise-catch returning/assigning a bare default instead of a distinguishable result or failure. |
| `nullish-literal-data-fallback` | `src` except `src/dashboard/` | Data-shaped `??` expressions supplying literal data defaults. |
| `wait-for-timeout-allowlist` | `src/backend/systems`, `src/backend/processing`, `src/workflows` | `waitForTimeout` calls. |
| `inline-selectors-workflows` | The preceding roots, paths containing `/tasks/` | Raw page/locator operations or types inside tasks. Driver recipe anchors own the separate driver selector boundary. |
| `evaluate-named-fn` | Systems, processing, workflows | Named functions passed to `evaluate` or `evaluateAll`. |
| `import-cycles` | `src` | Static and lazy runtime import cycles. Include values, mixed-value declarations, side effects and re-exports. Exclude erased types. |
| `control-layering` | `src` | Lower-to-higher imports against its current layer classification, including type imports; backend imports from workflow files outside `tasks/` and from the dashboard; dashboard imports from the backend; cross-workflow imports except the listed parent-to-child delegations. |
| `code-conventions` | `src` | Disallowed default exports, filenames, non-dashboard TSX, console calls, and raw control bytes. |
| `frontend-tailwind-compliance` | `src/dashboard` | Palette literals, raw hex colors, arbitrary z-index, motion without reduced-motion handling, and images without alt text. `#245d9e` and `#ffffff` are allowed only in `src/dashboard/surfaces/shell/app-logo.ts`: they are the Baton app icon's fixed plate and white glyph. Any other hex there, or either color in another dashboard file, still fails. |

The cycle check rejects every static cycle. For each executable `import()` with a known
relative path, it looks for a runtime path back to the caller. It reads string literals,
templates without substitutions and concatenations of those strings through parentheses,
`as`, `satisfies`, non-null assertions and `await`. A new cyclic call reports a shortest return path.

The [lazy cycle inventory](../../tests/architecture/tooling/helpers/lazy-import-cycles.json)
records the exact number of cyclic calls by owner, importer and lazy target. Paths start
under `src/`. The importer assigns ownership to storage (`backend/storage/`), dashboard
(`dashboard/`) or other. An existing count can never rise. A one-to-one rename detected
by Git keeps the previous ceiling under the same owner. Copies receive no credit.
A new pair requires an operator decision recorded in the exception ledger. When the development merge base has
no inventory, the check measures the allowed pairs and counts from that commit’s source
graph. Otherwise it uses that commit’s inventory. When a call stops participating in a
cycle, lower its count or remove the entry at zero. Stale entries fail. The inventory
cannot authorize static cycles.

Type imports, type exports and `typeof import()` stay in the layering check only.

Resolution uses an existing relative path, a `.js` to `.ts` or `.tsx` substitution, or
`index.ts` under the relative path. Only scanned source files enter the graph.
Computed paths the reader cannot resolve, including variables and interpolated templates,
stay outside the graph. The check skips aliases, packages, loader hooks and CommonJS
`require`. It does not infer extensionless file names or resolve query strings and fragments.

The catch scanner's reviewed exceptions live in
`tests/architecture/tooling/helpers/reviewed-catch-defaults.ts`. Each file keeps its reviewed reason
and a multiset of statement kind, SHA256 and positive occurrence count. The hash covers the exact
AST source slice from `getStart(source)` to `end`: the complete try/catch/finally statement or the
complete promise `.catch(...)` call, including receiver and arguments. In-span whitespace and
comments remain significant; coordinates and statement order do not participate.
Every finding-bearing statement must match a pin, every pin must match a finding-bearing statement,
and occurrence counts must match exactly. Multiple findings in one handler share one statement pin.
The manifest proves unsafe added catches, changed guarded bodies/handlers/finally blocks and in-span
comments require re-review; deleted, empty, duplicate or overcounted pins fail. Outside comments and
insertions preserve the allowance. This guarantees exact statement identity; changes to callers,
helpers or imports outside the span can still change meaning and need ordinary code review.

`runner-source-discovery.ts` walks the local executable import, re-export, and require closure of
package-declared Vite configs. It refuses shell chains, unresolved or escaping modules, and
closures beyond the file or character limit. `runner-invocation-audit.ts` traces admitted runner
bindings and verifies the bootstrap wrapper, selector, and admission order.

### 5.2 Gate and scope guards

`tests/architecture/runtime/gate-coverage.test.ts` pins the exact `typecheck`, `lint`, `test`,
`test:coverage`, and `test:perf` scripts and rejects inert wrappers. It checks the single TypeScript
program and compares Oxlint's file listing with the authored `src`, `tests`, and `scripts` roots
and the root configs `vitest.config.ts` and `vite.dashboard.config.ts`.

Root lint uses Oxlint with its type-aware sidecar. `.oxlintrc.json` scopes typed rules to TypeScript
and React hooks rules to the dashboard. It sets separate unused-binding rules for source and tests. Warnings,
including unused disable directives, and unmatched patterns fail the gate. Oxlint has no equivalent
for the classic-script rules `no-dupe-args` and `no-octal`. Fast Duo runs its own ESLint check.

`guard-manifest.test.ts` also pins Vitest topology, reporter selection, exclusion-list digest,
minimum floors, and executable scanners. Registration proves a command remains wired; only its
actual recorded run proves its checks passed.

## 6. Coverage policy

`vitest.config.ts` instruments `src/**/*.ts` and `src/**/*.tsx` with V8 and reports `text` and
`lcov`. Its configured hard floors are:

| Scope | Lines | Statements | Functions | Branches |
| --- | --- | --- | --- | --- |
| Global | 60% | 60% | 60% | Reported, not enforced. |
| Named safety files and globs | 80% | 80% | 80% | Reported, not enforced. |

The exact safety-file list is `coverage.thresholds` in `vitest.config.ts`; it includes runtime
execution, commands, claim/terminal/run services, write sequencing/recovery/binding, checkpoint and
gate paths, evidence/summary/artifact projections, provider invocation, authority storage, and
maintenance. Its broad patterns include `src/**/*write-sequencer*.ts`,
`src/backend/runtime/**/write-sequencer.ts`, `src/**/*recovery*.ts`, and
`src/**/*projection*.ts`. The configuration, rather than a second prose list, owns their membership.

`REBUILD_COVERAGE_FLOORS.branches` declares 50 global and 70 safety-critical values, but
`coverage.thresholds` contains no branch threshold. Those constants do not create a branch gate.
The global configured floor is 60, not 80.

The coverage exclusion list is empty. The manifest verifies its serialized SHA-256 against the
top-level `coveragePolicy` in `guard-inventory.json` and audits exclusion activation with independent
fixtures. A planned owner must not exist or match files. An active owner must exist and match files.
Owners must be exact, independent paths with nonempty reasons. An exclusion cannot silently grow
into a parent scope.

## 7. State gallery

The state gallery is under `tests/smoke/` and runs in the `smoke` job. [The gallery guide](../../src/dashboard/MOCKS.md) owns its rules, the shared mock fixtures under `tests/support/`. [Frontend/backend integration](frontend-backend-integration.md)
owns wiring acceptance.

## 8. Behavior and safety test owners

The owning references define domain protections. The inventory points to their guards; this table
names current test homes rather than duplicating every invariant or registered name.

| Seam | Architecture owner | Production enforcement owner |
| --- | --- | --- |
| Declaration, graph, task effects and strict schemas | `tests/architecture/workflow-kit/` | `src/workflow-kit/`, `src/models/`, and registry composition under `src/backend/app/registries/`. |
| Prepare/commit pairing, permanent key, atomic outbox, negative recovery, artifacts, receipts | `tests/architecture/runs/` | `src/backend/runtime/writes/`, `src/backend/runs/`, and `src/backend/storage/sqlite/`. |
| Subject and identity approval, session leases, deadlines, Duo, worker teardown | `tests/architecture/runtime/` | `src/backend/runtime/{writes,gates,browser,workers,scheduling}/`. |
| SQLite table ownership, transaction starts, lifecycle SQL, backups and stopped admission | `tests/architecture/storage/` | `src/backend/storage/{sqlite,admission,maintenance}/`. |
| Semantic UI registry and UCPath identity extraction | `tests/architecture/systems/` | `src/backend/systems/<system>/driver/`. |
| Intake mapping, canonical fields, OCR parity and provider boundaries | `tests/architecture/processing/` | `src/backend/processing/` and schema/registry owners. |
| Served wire, component/module boundaries, counts, settings, connectivity | `tests/architecture/dashboard/` and `tests/architecture/runs/one-projection-counts.test.ts` | `src/backend/transports/http/`, `src/backend/runs/projections/`, and `src/dashboard/`. |
| Local/remote evidence and secret egress | `tests/architecture/logs/` | Classified producers, `src/rules/redaction/`, and `src/backend/logs/`. |

A test name can outlive a removed product capability. Its current assertions, source owner, and
inventory status determine what it proves. A pure graph test cannot certify live selector or system
readiness. A mocked notification port cannot certify OS delivery. An unchanged table count cannot
certify preservation of its contents.

## 9. Change checklists

A workflow change accounts for its contract schemas, implementations, task registries, compiled
workflow, projections, fixtures, type tests, and served consumers. Tests cover changed bindings,
branches, omission/retry rules, and completion/refusal arms at their actual owning seams.
Write behavior also preserves subject proof before fencing, prepare/commit lease identity,
no-write rehearsal, crash/recovery atomicity, permanent-key reuse, saved-effect verification,
and UNKNOWN-submit refusal. [Write safety](write-safety.md) owns those runtime rules.

A dashboard change accounts for the client/shared schema, producer/view-model, callbacks, mounted
controls, and every consumer of changed shared data. Wiring tests exercise both command refusal
arms (`rejected` and `conflict`), late settlements, request identity, and focus/remount behavior
where relevant. A visible assertion pairs with an independent wire or authority fact.

A storage statement over a table that grows with runs uses an index or a bound, which the store
query plan guard checks. A new index lands in a forward migration that names the statement it
serves. A whole-table read kept by design records its reason in the guard's audit.
Startup checks scan stored runs, failures and receipts once per inspection. Each nonempty page
executes one failure query and one receipt query, reusing both statements on the same connection.
Each returned receipt still requires a settlement check. Lifecycle snapshots load each requested
run or manifest once and exclude commands that mention it only in unrelated nested fields.
The guard counts one projection decode per candidate. Only selected commands and their required
pause and audit rows may incur full payload decodes. The fixture pins SQLite reads per table, prepares and
executions per normalized statement, JSON parses per column and Zod validations per row schema.
An unexpected statement, schema or unattributed JSON parse fails the comparison.

The [table SQL ownership guard](../../tests/architecture/storage/table-sql-owner.test.ts) names
each table's schema owner. Keep table SQL in the declaring module, the migration runner
`migrations.ts`, or the shared capture-trigger writer `authority-change-log.ts`.
`timeline_events` and `debug_events` retain their predecessor migration owners and their log
database owner. Current `state.db` keeps durable run evidence in `run_evidence`.
Start transactions through the authority connection owner
`authority-database.ts`. Callers can use `withAuthorityTransaction` without taking ownership.
The guard scans SQL strings under `src/` and pins existing cross-owner references, dynamic
table identifiers, and outside transaction starts with reasons. Remove the corresponding pin
when moving a use behind its owner.

Focused tests establish the changed behavior, then lint and affected generated checks establish
the candidate. Full acceptance uses the assigned final gate. Actual commands, exits, failures,
reused evidence, and unrun obligations appear in the brief receipt. Workarounds remain findings,
not silent passes.

## 10. Rehearsal and test-data provenance

Workflow execution uses the signed-in dashboard Run surface and its canonical start-plan,
command and worker composition. `src/models/trust/dry-run-scenario.ts` owns rehearsal
declarations. Under `tests/support/helpers/`, `dry-run-evidence.ts` checks the evidence and
`dry-run-runner.ts` coordinates the injected operations. The runner grants no runtime authority.
`src/backend/app/dry-run/manifests.ts` retains manifests used to validate committed test-target inputs.

The `dry-run-preview` arm requires a transaction graph with preparation-only support for every transaction.
Full preview evidence accounts for every declared node and retains the ordered previewed transaction IDs.
The `live-read` evidence arm requires a graph without transactions or delegated effects that its
zero-delta proof cannot observe. A transaction preview uses `dryRun: true`; a transaction-free
read uses its ordinary mode. Assertions compare per-run authority evidence and exact
write-intent/attempt/outbox deltas, never progress text. Ordinary checkpoints, gate results, and
terminal rows are legitimate rehearsal effects. Complete ordered receipt verification retains
absent, ambiguous, and unknown verdicts separately.

A case may declare `screenshots: { nodes: [...] }` with ordered unique task-point IDs.
Declared browser boundaries require capture regardless of `captureBrowserScreenshots`.
Verification requires exact node order, checkpoint attempts and
unique bundle/artifact pairs. Canonical run capture and timeline readers bind run, node, attempt,
browser session, bundle and artifact identities. Generic lease diagnostics do not satisfy these
assertions. A declaration alone does not prove an executed run.

### 10.5 The subject registry — labels in the repo, values outside it

`config/test-data.json` owns shared subjects, named files, and synthetic samples.
`src/models/config/test-data.ts` owns its strict grammar.
`src/backend/app/registries/test-data.ts` owns tracked reads relative to this checkout's module
location or an explicit absolute repository root. It rejects duplicate keys, path escapes,
missing/empty files, and a declared PDF without PDF bytes. Reusable samples are frozen; builders
return independent mutable copies.

`src/backend/app/registries/test-target-registry.ts` validates subject labels, availability,
workflow/kind arms, provenance, pending fields, and usage restrictions.
Unavailable subjects or pending leaves block before private input reads and browser composition.
An available subject with incomplete undeclared input is a defect, not a successful skip. A dated
availability claim is not a current observation of the external HR system.

Private named values live only in ignored `config/test-data.local.json`, with its tracked example.
`src/backend/storage/configuration/test-data-local.ts` validates requested inputs and files.
It does not search another CWD/worktree or fall back to `.env` or protected Settings. Refusals name
public labels and input keys, not private values. A configured input proves addressability only;
readiness requires the actual admitted execution and evidence.

### 10.6 Durable rehearsal evidence

`src/backend/runs/provenance/test-data-usage.ts` records value-free source identity in run
provenance. `src/models/trust/dry-run-scenario-result.ts` defines the durable
`dryrun_results` record, inserted through `src/backend/storage/sqlite/authority-database.ts`.
The result binds manifest digest, subject label, run/trace identity, assertion outcomes, verdict,
time, and measured duration. `met`, `blocked`, and `failed` remain distinct. A blocked result proves
that execution did not proceed, and a changed manifest invalidates reuse of an earlier result for
the new assertions. Durable receipt evidence is separate from terminal display status.
`dryrun_results` admits exact result-id replay and refuses divergent replay or updates; deletion requires the owning `deleted_runs` tombstone.

## Not built yet

- Wiring-base and per-workflow acceptance still need the operator's served-screen sign-off and admitted live evidence; fixture success cannot supply either.
- Rehearsal declarations require an admitted execution and a recorded result to establish live proof.
