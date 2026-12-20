# Dashboard benchmark clones

Use Node 26, installed dependencies and Playwright Chromium. Footprint and idle-three-tab run
on macOS. From a clean checkout, build the dashboard before G4 or footprint.

```sh
npm run web:build
```

Each copy benchmark runs on a fresh clone of a private snapshot. Prepare the source
with [profile copy](../profiles/README.md) so the benchmark can read its imported history. Finish
any required profile enrollment before benchmarking. Parked dry runs and fully paused queued
dry runs can remain in the source. Runnable or nonterminal live runs cause the clone to be refused.
The source lifetime lock covers the snapshot. Benchmarks open their own loopback ports and run
against the private clone. Before measuring, the clone refreshes its settings snapshot against its
own workspace and clears external saved paths through the settings command. Dashboard benchmarks
reject any attempt to launch a workflow worker.

Take one snapshot during the Development copy custody window. This lets you
release the stopped source before taking measurements. Use the same snapshot for each command
and keep the directory private.

```sh
snapshot="$(node --import tsx scripts/bench/profile-clone.ts development --snapshot)"
```

Pass `--bench-snapshot "$snapshot"` to each copy command. Only snapshot creation reads the
stopped copy. Benchmark commands ignore the shell’s disposable workspace and port settings.
A missing snapshot or incomplete measurement fails the run and names the missing input.

The benchmark session releases its snapshot after every command in the series has closed.

```sh
node --import tsx scripts/bench/profile-clone.ts --release "$snapshot"
unset snapshot
```

The launcher removes its working clone after closure, even when a timing limit is missed.
Starting a run or taking a snapshot also reclaims working clones whose owners have died.
The launcher reports paths with missing or unreadable ownership records for inspection. If
shutdown cannot be verified, it keeps the clone and prints its release command. Verify closure
before running that command.

## Seeded store

`read-lanes.ts` (G2), `run-detail-lane.ts` and `notification-scan.ts` take `--seeded` instead of a
profile. The bench builds its own disposable Development store at the current schema, runs on its
own ports and removes the store afterwards, whether it passes or fails. It reads no installed
profile, takes no custody of the Development copy and needs no clone snapshot.

```sh
node --import tsx scripts/bench/read-lanes.ts --seeded
node --import tsx scripts/bench/run-detail-lane.ts --seeded --runs 5 --seed-runs 913
node --import tsx scripts/bench/notification-scan.ts --seeded
node --import tsx scripts/bench/notification-scan.ts --seeded --seed-runs 18260 --seed-paused 400 --seed-notifications 2000
node --import tsx scripts/bench/run-detail-lane.ts --seeded --seed-mix unfinished
```

Size options: `--seed-runs` (default 913, the Development copy's count), `--seed-paused`
(2), `--seed-timeline` (14, the least timeline entries each run holds), `--seed-notifications`
(100) and `--seed-mix` (`development`). Runs and timeline entries go to the history archive, as in a copy. `notification-scan`
times the first candidate build in the model worker (`scanMs`) and records the committed sequence
and indexed run count. The 1× build must take under 10 ms. The 20× build is report-only.
After catch-up, `warmMs` measures delivery and decoding alongside a navigation click. The store also holds that many native runs, in the states `--seed-mix` names. Native runs are dry
runs, use templates that require no artifact files and hold no log rows. The notification scan checks
the paused, unfinished and finished counts before timing, so an empty scan cannot pass as fast.
Native receipts are not seeded. After the native inserts commit, the builder refreshes SQLite's planner statistics,
so the first launch plans its startup checks for the seeded row counts.

| Mix | Native runs | Use |
| --- | --- | --- |
| `development` (default) | The paused runs, one run waiting at a gate, and the rest finished: 70% done, 17% cancelled and 13% failed. Each failed run's notifications are already published. | Timings that describe real use. The shares come from the Development copy. |
| `unfinished` | The paused runs, and the rest waiting at a gate | Stress case for the startup notification backlog and for shutdown, which pauses every unfinished run |

The unfinished count in the `development` mix stays the same at every `--seed-runs` size. The history
archive does not change with the mix. Every seeded report names its mix, as `seedMix` or in the data mode.
Figures from different mixes are not comparable. A figure without a mix comes from a store whose native
runs were all unfinished.

The builder indexes every native run for search with the workflow declarations the dashboard registers at
startup, so a fresh store opens with nothing to backfill. A store whose `run_search` rows lack declarations
makes the first launch write one change per run before any read. Figures from such a store do not compare
with figures from a fresh one. Build a fresh store for each side of a comparison, with the same mix and
sizes, from a checkout whose builder registers those declarations. `--base` and `--head` seed each side with
its own code, so both SHAs need that builder.

This describes the seeded store only. It clears no performance gate and does not show that a real store
starts without a backfill, because a real store can hold runs whose declarations are missing or changed.

`dashboard-checkpoint.ts` also takes `--seeded`; see [Dashboard checkpoint](#dashboard-checkpoint).

A seeded G2 report records `freshCopy: false`, so the standalone G4 command refuses it as G2
evidence. Both data modes use the same per-lane first-read gate.

## Timing window

The commands on this page and the speed profile are the operator's. A ticket pins speed work
with tests in task CI, never with a measured time. On the main Mac, the operator takes
`timing-window` custody before measuring. Holding the window pauses nothing: coder and reviewer
starts and running sessions continue on that Mac. The window only keeps two measurements from
running at once. The grant's time budget is 120 minutes.

Just before the first command, mark the measurement started with
`fleet custody started timing-window`. The speed profile marks its own start. When done, run
`fleet custody release timing-window`.

## Operator speed profile

Only the operator runs this command, because it verifies an operator session. A ticket pins work
with tests in task CI. The operator runs the other commands on this page under the
[timing window](#timing-window). The stress and
profiling write-up belongs to #2531. Workflows, hooks, tests and Fleet never invoke the command.

On the main Mac, obtain Fleet custody of `timing-window` before starting. The command runs
`fleet custody started timing-window --operator` before the build and again before measuring.
Fleet verifies the operator session against the held window and records the start once. Missing
or unverifiable custody stops it with `speed-profile-custody-required: timing-window`.
The operator runs `fleet custody take timing-window --operator --reason "Dashboard speed profile"`
and waits for the grant before measuring. Run `fleet custody release timing-window --operator`
afterward. Use an operator shell with `FLEET_OPERATOR_TOKEN` configured and no worker role
or issue. For real data use the private snapshot
described above. The command builds the dashboard itself.

```sh
npm run speed:profile -- --bench-snapshot "$snapshot"
npm run speed:profile -- --seeded --only restart --only quit
npm run speed:profile -- --packaged --seeded
```

The default uses the backend bundle with Chromium. `--packaged` builds the native Mac app for
this architecture and instruments a private copy of its Electron shell and Node sidecar. It disables
updates, refuses workflow starts and measures in the app window. Both modes use private stores.
`--seeded` accepts the checkpoint size options. Repeat `--only` to select rows. Startup, screen
and shutdown probes share the checkpoint walk. Settings and upgrade admission alone require
no screen history. The idle window and log push run only when selected.

The command prints the head SHA, host load at start and peak, and one table. A private
`report.json` contains the data mode, sources, observations, percentiles, counts, verdicts and
upgrade stages. The command prints its path. A missed target or missing required sample fails
the run. Startup inspection identifies pending migrations before collecting stage timings. A current store,
including one finishing logout, reports upgrade admission as **unmeasured (no pending upgrade)**.
Missing stage evidence for a pending migration stops the run.
For dashboard metrics, five timed launches follow first use. Each timed launch opens each screen and makes three
warm passes. The limits come from `speed-profile-report.ts`.

| Metric | Measurement | Target |
| --- | --- | --- |
| `app-ready` | Packaged launch until the Log in button is visible, with `--packaged` only | Under 3 s |
| `backend-ready` | Launcher start to backend ready | p95 ≤ 1,000 ms |
| `warm-start` | Launcher start to dashboard BFF listening after upgrade preparation | Under 3 s |
| `restart` | Previous SIGTERM through backup completion and the next launch to backend ready | Under 3 s |
| `upgrade-admission` | Real pending upgrade on the private clone, from admission to backup closure. Each startup upgrade stage runs to the next marker or end of preparation | Under 5 s for admission |
| `click` | Warm Assistant launcher click to painted conversation | p95 ≤ 100 ms |
| `first-read` | First visible read per checkpoint screen, including Queue | p95 ≤ 1,000 ms |
| `warm-read` | Later visible reads per screen | p95 ≤ 150 ms |
| `day-snapshot` | First day request to serialized snapshot, with deferred month counts confirmed after Queue timing ends and before navigation | p95 ≤ 300 ms |
| `entry-evaluation` | Start to end of the built dashboard entry module body in the browser | Under 50 ms |
| `authority-open` | Selected authority open on the backend main thread, counting thread CPU across the asynchronous open | Under 50 ms |
| `list-turn` | Synchronous canonical run-list page reads after ready | Under 50 ms |
| `settings-build` | G6 editor build CPU across 20 reads, each must build | Maximum ≤ 5 ms |
| `backend-stall` | Longest checkpoint timer delay from ready to SIGTERM | None over 50 ms |
| `browser-stall` | Longest browser long task in the checkpoint walk | None over 50 ms |
| `idle-stall` | Backend timer lateness in ten minutes without a client | None over 20 ms |
| `idle-cpu` | Whole backend process CPU over that window as a percentage of one core | Mean under 2% |
| `rss-ready` | Backend resident memory at ready | p95 ≤ 700 MiB |
| `rss-added` | Peak resident memory above ready through quit | p95 ≤ 600 MiB |
| `log-delivery` | One-window G4 batch start to receipt of all ordered notes | Maximum ≤ 500 ms |
| `log-publication` | Longest synchronous publication for that batch | Maximum ≤ 20 ms |
| `quit` | SIGTERM to backend exit | p95 ≤ 10,000 ms |

The log probe looks up a terminal native dry run read-only and refuses a missing target.
After the restart series, each of five G4 batches launches on a newly built seeded store or a fresh Development
clone. Each launch uses that store’s sign-in and run targets. The backend commits notes only there, so no batch
inherits notes from an earlier sample.
When log metrics are selected, the builder adds one synthetic interrupted dry run alongside
the requested native runs before rebuilding search. Run Detail ends at the first log row on a seeded store and the
first labelled log entry on a copy. Compare only runs with the same data mode and endpoint.

## Dashboard checkpoint

Use a snapshot as described above, after `npm run web:build`.

```sh
node --import tsx scripts/bench/dashboard-checkpoint.ts --bench-snapshot "$snapshot" development --runs 5 --warm 3
```

The command first builds the backend bundle into `dist/backend` and its serve and finisher entries into
`dist/dashboard-checkpoint`, then runs both entries with plain Node, as `npm run dashboard:prod` does.
The build uses a private launcher port. `--tsx` runs the backend from source through tsx instead. Each thread then also
compiles its TypeScript, so tsx figures, including the earlier ones on #2658, #2664, #2665 and #2669, are not
comparable with bundle figures. The table header names the backend shape.

One command profiles every screen on one private clone. It launches the clone once as first use, then `--runs` timed
restarts, one relaunch, then one profiled restart. Each launch loads the Queue on today, the day the window opens to, then
opens Run Detail with Logs, the Assistant, OCR review and Settings and returns to the Queue, `--warm` more times after the
first pass. Run Detail uses the latest finished run that is not OCR, and OCR review uses the latest finished OCR run.
The copy needs one of each.

The command prints a table with p50, p95, range and sample count for each measure and the host's 1-minute and
5-minute load at start and peak. It writes the table, a JSON report, the backend, read-lane and finisher CPU profiles, the
backend heap profiles and one browser CPU profile per screen to a private directory, `--output` or a new temporary one. Profiles
hold page data, so keep the directory private and post only the table and the function lists.

| Measure | How it is taken | Target |
| --- | --- | --- |
| Launch to backend ready | From the launcher's fork to the backend's ready message | p95 at most 1,000 ms |
| Launch to first Queue paint | Backend ready plus the window load until the Queue is visible; the harness sign-in and Chromium launch between them are left out | None |
| First day stream, request to response | From the window's first `/events/v1` request to its own response headers, if received by first Queue paint | None |
| First read, per screen | The first open in a launch, until the screen's served content is visible and painted | p95 at most 1,000 ms |
| Warm read, per screen | Every later open in the same launch | p95 at most 150 ms |
| Backend stalls, ready to quit | A 10 ms timer on the backend main thread from ready until SIGTERM; a wake-up over 50 ms late is a stall | None over 50 ms |
| Browser long tasks | The window's `longtask` entries over 50 ms, including the first load | None over 50 ms |
| Backend RSS | At ready, and the peak added between ready and SIGTERM, sampled every 500 ms | Bundle: p95 at most 700 MiB at ready and at most 600 MiB added |
| Backend RSS split | At ready, after each 16 MiB of RSS growth and at new RSS peaks: the main thread's committed V8 heap, the sum of the worker threads' committed heaps, and the rest of RSS outside the V8 heaps | None |
| Quit time | From SIGTERM to backend exit. As in the installed app, the backend hands its quit-time backup to a detached finisher | p95 at most 10,000 ms |
| Quit to verified backup | From SIGTERM until the detached finisher exits with the backup verified and its pending record removed | None |

Screens open through the dashboard's own history route, so a read is a route change in one window, as when the
operator navigates. Run Detail ends when the Logs steps from the run-panel stream are painted. The first-use launch
reports backend ready outside the table. The relaunch starts once the last timed quit's finisher has exited and released the lifetime lock, and reports
backend ready outside the table. The profiled launch is left out of the table. Its CPU profile lists the top
inclusive functions in the repository's own code for launch, each first read, the three longest stalls and quit, and
its browser CPU profiles, one per first read from the page's Inspector `Profiler` domain, list the top inclusive functions on the window's main thread. The profiled launch
also profiles each read lane from its start and lists its top inclusive functions before the window load, during the first
day stream and until the Queue is visible. If the first request has no response by then, both stream windows remain
unmeasured and the Queue read keeps its timing. A retry cannot supply the missing response.
If any timed launch lacks that response, the stream aggregate is unmeasured and the command exits 1. Queue paint timings remain available.
The report rejects a CPU profile whose sampled stack does not end at the V8 `(root)` frame. CPU frames
must supply a function name, URL, line and column. Names and URLs may be empty strings.
Backend, read-lane and browser CPU profiles require samples and exactly one end time. Sample intervals are nonnegative whole microseconds
and their sum cannot exceed the recorded duration. A lane waits for the profiler before it starts, so read lane timings come from
the timed launches. The profiled launch also samples live heap allocations on the main
thread and on every worker thread from its start. It saves separate profiles at ready, after each 64 MiB
of RSS growth and, for the main thread, at SIGTERM. Worker filenames include the Inspector worker ID.
At ready and on growth, the probe requests worker profiles before the synchronous main heap read so workers can respond while it runs.
Successive growth requests have distinct files. The command validates every allocation profile before publication.
V8 can answer with a sample whose node is missing from the profile tree. When that is the profile's only defect, the probe requests it
up to three times and keeps the last answer, so a profile that stays inconsistent still fails validation. A loop sends the main thread's requests at one stack depth, each after the previous callback returns.
Any other defect is kept at once. A sample refusal reports the attempt count, total samples, samples with missing nodes and repeated ordinals.
It then lists each attempt's sample and missing-node counts. If nodes are missing, it compares the missing sample with the lowest ordinal
against the highest ordinal in the reply and its node ID against the highest node ID in the tree. It prints numbers only, or `malformed` for a reply that is not a heap profile.
Validation does not require a node to have a size exactly when a sample names it: V8 builds the tree before the sample list while
sampling and garbage collection continue, so the two can disagree. Attribution uses node sizes only.
The report shows the last requested growth profiles with the RSS that triggered them, even when an earlier request finishes later.

Each ledger entry identifies the run and owns a reading or a private file. The ready breakdown comes
from the ready request. Each read takes RSS and main-thread counters together before requesting allocation profiles.
Each new RSS peak also triggers a breakdown, including at quit. A missing peak split fails the run. A timed
aggregate needs a peak breakdown from every launch. The finisher CPU profile must contain valid samples.
Before writing either report it lists any failed or unfinished captures and stops. A worker that exits before
sampling and a read lane that never starts are excluded. Detaching after a request leaves the capture due.
Both comparison checkouts must support the same run ledger, including their first launches.
Choose an empty output directory. Attribution reads only this run’s completed entries.
If a browser CPU profile does not return within 60 seconds of the stop request or the session
is cancelled while waiting, the command names the unfinished profile and stops before writing either report.
The report lists each thread's heap at ready and at peak RSS, then each profile's top own-code functions by
inclusive live bytes and top allocating functions. Chrome DevTools opens the files. The command exits 1 when a
required measure has no sample.

The finisher runs the production `storage finish-shutdown-backup` command with keychain writes refused. It checks the
serving backend's build id before opening the clone, so its quit-time receipt can be reused by that build. Every
launch and finisher of one command take the clone's lifetime lock on one shared port, so a launch cannot start
while a finisher holds it. Each launch waits for its finisher to exit before the next launch starts, and the clone
is kept when a finisher does not finish.

### Seeded checkpoint and comparison

The seeded checkpoint builds a disposable Development store at the current
schema, serves it on its own ports, ignores any exported copy snapshot and reads no installed profile. After success or
failure, it removes the store and probe files once it can prove the processes have exited. If closure remains unproved,
the command prints the retained store, probe and comparison checkout paths for verification.
When a seeded dashboard command fails, the backend writes each distinct cause's code and sanitized message to standard error before exiting.
Hold [`timing-window`](#timing-window) on the main Mac while you measure. Seeded runs need no Development-copy custody.

```sh
node --import tsx scripts/bench/dashboard-checkpoint.ts --seeded --runs 5 --warm 3
```

The seeded run prints the same table, with the same measures and targets, and writes the same report and
profiles. A seeded bundle run also holds backend RSS to 700 MiB at ready and 600 MiB added at p95; a copy run's RSS rows
keep no target. Both build modes take a private lock. Only the checkpoint gives its store a per-run
sign-in; the read-lane, Run Detail lane and notification-scan stores are built without one. The table header and `report.json` name the data mode (`seeded store, <runs> runs, <paused> paused, <mix> mix` or
`<profile> clone`), so a seeded report cannot stand in for real-data evidence. Before timing, the command
checks the store's run and paused counts and the run that Run Detail opens, and throws a named error when one is
missing. Only the seeded checkpoint adds a finished native OCR run and its page run to the requested background
counts. It verifies the review record before launch and measures the first and warm reads of OCR review.
Both modes throw `checkpoint-review-run-missing` without a finished review target.
The background runs carry no page-read cards or screenshots, so on a seeded store the Run Detail with Logs read ends at the
first log row; on a copy it ends at the first labelled log entry. The table header and `report.json`
(`runDetailReady`) name the endpoint, and figures with different endpoints are not comparable. `--seed-runs` and `--seed-paused` set the
scale, and the other `--seed-*` options are refused without `--seeded`. The #2531 seeded modes are 1x, 5x and 20x the
Development copy's run count, each with 0, 5 and 25 paused runs. Seeding the 20x store takes a few minutes:

```sh
for runs in 913 4565 18260; do
  for paused in 0 5 25; do
    node --import tsx scripts/bench/dashboard-checkpoint.ts --seeded --seed-runs "$runs" --seed-paused "$paused"
  done
done
```

`--base` and `--head` take two full 40-character SHAs and compare them:

```sh
node --import tsx scripts/bench/dashboard-checkpoint.ts --seeded --base <base-sha> --head <head-sha> --runs 5
```

Each SHA is checked out in its own temporary worktree, installed and built, as `idle-three-tab.ts --base` does, and gets
its own store seeded at the same size by its own code. Both SHAs must seed OCR review.
After one untimed first-use launch per SHA, `--runs` pairs of
timed launches interleave on one host, alternating which SHA goes first. The command prints one table with base and head
p50, p95, range and sample count per measure and the host load at start and peak, and reports no measurable difference
where the two ranges overlap. Before creating either worktree, the command checks that both SHAs contain the comparison's
private build entry, `scripts/bench/dashboard-checkpoint-build.ts`. An older SHA without that entry fails with
`checkpoint-compare-sha-unsupported`. An SHA from before `--seed-mix` cannot build the same store and fails with
`checkpoint-compare-seed-mix-unsupported`. `--seeded` with `staging`, and `--base` or `--head` without `--seeded`, throw
named errors.

## Idle dashboard benchmark

Use a private snapshot.

```sh
node --import tsx scripts/bench/idle-three-tab.ts --bench-snapshot "$snapshot" <target-sha>
node --import tsx scripts/bench/idle-three-tab.ts --bench-snapshot "$snapshot" <target-sha> --base <base-sha>
```

Use full 40-character Git SHAs available in the checkout. Each commit must contain the clone
launcher and support the snapshot's storage schema. The benchmark installs dependencies and
builds each commit in its own temporary worktree. A comparison runs the base first and the target
second, with two independent dashboard launches per SHA. The rig checks that imported history
bytes stay the same within the invocation. Allow over 20 minutes per SHA.

The rig requires `browser.headless` to resolve to `true` and the cloned profile to be enrolled.
All three tabs run in headless Chromium against the clone's loopback frontend. Browser routing
blocks other origins and disables the HTTP cache. Each timed window starts after all three tabs
render the workspace and open their dashboard streams. Ctrl+C cancels the run and drains the
dashboard and Chromium it owns.

The command writes an aggregate JSON file in the invoking directory with mode `600`. Report
both runs from the exact target SHA, their ranges, and the verdict on #485. Each run records:

- Main backend thread CPU as user plus system CPU time less the measured sampling callback CPU,
  divided by wall time. The result records the raw thread and callback CPU times in microseconds.
  Individual callbacks can fall below the CPU counter's resolution.
- Event-loop stalls strictly over 100 ms as count, longest, and total. A 20 ms timer measures
  the lateness of each wake-up. The copy store's event-loop diagnostic records appear as a
  separate cross-check because Relay coalesces those above its own 200 ms threshold.
- Backend process RSS at both endpoints. The two-run verdict considers each delta flat within
  16 MiB. Two endpoints establish net change over this window.
- Browser errors, tab count, measured wall time, and host load. An errored window is
  inconclusive even when its numbers meet the targets.

The two-run verdict identifies any missed limit of zero stalls and less than 2% thread CPU.
A base comparison reports no measurable difference when the ranges overlap. If a range shows
a gap, use an extra profiling run to identify the underlying limiter before attributing an
improvement. The two-run threshold verdict and RSS endpoints are the measurements for #485 and #415.

## Logs and step-note search

Use the stopped, enrolled development copy with imported history. Supply a mode-600 JSON
fixture containing `runId`, `day`, `workflow`, and a partial step-note `query` that matches the
same rendered note on both commits. Pick an existing Queue row that mounts on that day.

```sh
node --import tsx scripts/bench/logs-window.ts --bench-snapshot "$snapshot" <base-sha> <target-sha> --fixture <private-json> --output <report-json>
```

The benchmark launches the baseline first because the target upgrades the log files.
It uses one Chromium window per launch and measures twenty opens on each commit by default.
It times opening Logs from Queue, then entering the query, through the rendered
result and two animation frames. The target must serve a matching step-note search response.
The report contains timings, match counts, failures, and host load. It omits the fixture
values. Each SHA runs in a temporary worktree.

## Commit to event stream

On the main Mac, run the seeded model counts under timing custody at both loads.

```sh
for runs in 913 18260; do
  node --import tsx scripts/bench/read-lanes.ts --seeded --model-counts --seed-runs "$runs"
done
```

The report includes the commit, host load and seed size. After the counts workload, the probe
toggles a seeded worker slot five times. Each `streamUpdates` sample measures from transaction
return to the encoded SSE frame at the server. It checks the committed sequence and the
worker directive before reporting bytes and delivery time. Report all samples against the
50 ms target at 913 runs and report the 18,260-run figures separately.

## Read-lane start benchmark (G2)

Use a snapshot as described above.

```sh
node --import tsx scripts/bench/read-lanes.ts --bench-snapshot "$snapshot" development --runs 5
```

Each run is a cold process that opens the copy's store the way the dashboard does and starts the real read host:
shape A starts the navigation lane alone and shape B starts the navigation and search lanes.
Both shapes use the same private clone.
Shapes alternate between runs. A run records the time from host creation until every lane is ready, and the process RSS added by the lanes after
one timeline page. Each run compares the first page and a page crossing the archive boundary
with the dashboard history. The run then closes that host and, for each module `read-lane-entry.ts` loads for the shape
(navigation modules on shape A and search modules on shape B), starts a fresh host and times that module's read as soon
as the host reports ready.
The report lists one `firstReadMs` range per module, for `--seeded` and for a snapshot. The fresh hosts start
after the RSS sample, so the 350 MiB gate still covers lane startup and the timeline page. A module whose first
read is over 1,000 ms is named in `firstReadFailures`. Each shape passes G2 on its own when every
run is ready within 5 s, adds at most 350 MiB and reads each of its modules first within 1,000 ms. The backend runs under tsx, as `npm run dashboard:prod` runs it,
because there is no packaged build.
The command writes the JSON report in the invoking directory with mode `600`.

With `--seeded`, each run also rebuilds the model by raising the store's schema version. The run then closes the store
and opens it once more before the fresh hosts start, so each host gets a startup position that matches the store and its
lanes can skip the full store check. The sooner a lane is ready, the less warm-up it finishes before the read, so more
navigation and search warm-up can overlap it. Compare seeded `firstReadMs` ranges only with reports whose fresh hosts
also start from a reopened store.

G4 starts the installed clone with navigation and model workers for shape A. Shape B adds
the search worker. G4 forces notification candidate projection in the model worker and
records each refresh interval.
A click without uncached work overlapping the shared workload interval remains inconclusive.
The probe counts failed steps from the change-page read through model publication, including
errors the replica recovers from before rendering. It waits for the worker to flush its events
before reporting. Any failed step makes the run inconclusive.

### One-window log push (G4)

Run the one-lane G4 command against the same development copy after building
the web bundle and generating G2 evidence for this commit.

```sh
node --import tsx scripts/bench/read-lanes.ts --bench-snapshot "$snapshot" development --g4 --shape A \
  --days <day-1,day-2> --workflow <workflow-id> --query <query> --g2 <g2-report.json> --log-push <private.json>
```

Before any measured copy starts, G4 admits the workload on a separate throwaway copy: it starts that
copy's backend, signs in over HTTP (no browser) and reads both days, so the reads never warm a
measured backend's day cache. It reads both days and applies the dashboard's
own rules: the workflow must be `served` in `config/dashboard-workflow-sources.json`, and each day
needs a top-level row of it that the Queue draws. It refuses with
`read-lanes-g4-workflow-not-served`, `read-lanes-g4-day-read-failed` or
`read-lanes-g4-workflow-has-no-queue-rows`. Rows nested inline under another workflow's run, such
as the Person Lookup children of an Emergency Contact run, are not drawn in that workflow's Queue.
Pick a served workflow that owns top-level rows on both days.

Queue latency ends at the first visible, non-busy frame for the selected day after its
stream responds successfully. Each sample in the JSON report also records when the driver
observed readiness. The Queue p95 limit remains 800 ms.

The private JSON contains
`runId` and `day` for a retained terminal dry run in the development profile's
native history. The benchmark verifies the run's panel on the public stream
before it appends 50 synthetic step notes to each disposable copy. It requires
all 50 notes from the run's live stream in order and records
delivery to the window and the longest synchronous publication. The limits
are 500 ms for delivery and 20 ms for publication. The G4 event-loop histogram
also covers the batch. Reports contain counts and timings.

Because `read-lanes-log-push.ts` emits through the BFF's main-thread
`noteWriter`, `deliveryMs` starts before append and includes commit and stream
delivery, with worker-to-writer IPC outside the measurement.

## Settings editor benchmark (G6)

Use a snapshot as described above.

```sh
node --import tsx scripts/bench/settings-editor.ts --bench-snapshot "$snapshot" development --runs 20
```

It reads the Settings editor as the dashboard does: the store part on the navigation lane, the protected facts and the
document on main. Each read alternates the fiscal year so the document is built every time. It reports main-thread CPU
per read (p50, p95, max) and wall time. For G6, use the p50 and max of `buildCpuMs`, which times
`buildSettingsEditor` alone. The gate requires every sample to build the editor and the max to be at most 5 ms. G6 does not cover the per-reply
lane `admit` cost; #986 tracks it.

## Other benchmark commands

```sh
node --import tsx scripts/bench/footprint-bench.ts --bench-snapshot "$snapshot"
node --import tsx scripts/bench/footprint-bench.ts --bench-snapshot "$snapshot" --built
node --import tsx scripts/bench/queue-day.ts --bench-snapshot "$snapshot" development
node --import tsx scripts/bench/search-lane.ts --bench-snapshot "$snapshot" development
node --import tsx scripts/bench/run-detail-lane.ts --bench-snapshot "$snapshot" development
node --import tsx scripts/bench/notification-scan.ts --bench-snapshot "$snapshot" development
```

Footprint prints the three-trial report. Queue Day writes a private JSON report to the current
directory. Search, Run Detail, Settings and the notification scan print their JSON report to
standard output.

With `--seeded`, the Run Detail lane opens a dashboard-day stream before timing the first trial.
It waits for the database to hold a notification for every seeded run parked at a gate. The stream
delivers publications in order. Seeing the final stored `sourceId` on either stream proves delivery.

After the database count matches and the listener reports `health: live`, a second request asks for
replay from `pc:1` in the listener's generation. The bench reads replay through its closing change.
If history expired or crossed a snapshot, the server publishes a `backfill-gap` notice. Seeing that
notice on the listener or in replay proves the publisher caught up if the database stored it after
the final seeded notification. The report counts these notices in `notificationBacklog.gapNotices`.

The listener reconnects fresh after a reset or retryable refusal. The bench pauses between requests
and advances to the next historical cursor after a missed gap notice. The server deduplicates notices
by requested cursor within each generation.

Once the bench confirms seeded delivery, it lets any replay request finish and waits for the newest
notice it caused to arrive on the stream. If the listener resets during that wait, the bench requests
replay again on reconnect. A new gap notice then follows the earlier ones in publication order.
The wait for these notices counts toward `streamWaitMs`.

`notificationBacklog.waitedMs` measures the wait for the database count and `streamWaitMs` measures
the extra wait for delivery. Both share one limit of 60 s plus 100 ms per expected notification.
If the limit expires, `run-detail-bench-backlog-undrained` reports the count reached.

The lane excludes opening Run Detail during a notification backlog (#3290). `streamResets` counts how often
a trial reopened its stream after a reset or a retryable snapshot refusal. `panelMs` includes that time.
The report keeps every trial. `panels` summarises all trials and the trials without retries separately,
and `trialsWithRetries` counts the rest. The lane prints validated results before shutdown.
A shutdown error still fails the command (#3310).
If a trial and the shutdown both fail, the error reports both, trial first.
