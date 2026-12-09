# Dashboard benchmark clones

Use Node 26, installed dependencies and Playwright Chromium. Footprint and idle-three-tab run
on macOS. From a clean checkout, build the dashboard before G4 or footprint.

```sh
npm run web:build
```

Each command takes a private clone of the stopped, enrolled Development copy. Prepare the source
with [profile copy](../profiles/README.md) so the benchmark can read its imported history. Finish
any required profile enrollment before benchmarking. Parked dry runs and fully paused queued
dry runs can remain in the source. Runnable or nonterminal live runs cause the clone to be refused.
The source lifetime lock covers the snapshot. Benchmarks open their own loopback ports and run
against the private clone. Before measuring, the clone refreshes its settings snapshot against its
own workspace and clears external saved paths through the settings command. Dashboard benchmarks
reject any attempt to launch a workflow worker.

For a series, take one snapshot during the Development copy custody window. This lets you
release the stopped source before taking measurements. Use the same snapshot for each command
and keep the directory private. Remove it after the commands have closed. The launcher removes
its working clone after clean closure, even when a timing limit is missed. It keeps and names
any clone whose shutdown could not be verified.

```sh
export RELAY_DISPOSABLE_PROFILE_WORKSPACE="$(node --import tsx scripts/bench/profile-clone.ts development --snapshot)"
```

Start with an unset `RELAY_DISPOSABLE_PROFILE_WORKSPACE` when taking a snapshot. Omit the export
when measuring directly from a stopped copy under your custody.

## Seeded store

`read-lanes.ts` (G2), `run-detail-lane.ts` and `notification-scan.ts` take `--seeded` instead of a
profile. The bench builds its own disposable Development store at the current schema, runs on its
own ports and removes the store afterwards, whether it passes or fails. It reads no installed
profile, takes no custody of the Development copy and needs no clone snapshot.

```sh
node --import tsx scripts/bench/read-lanes.ts --seeded
node --import tsx scripts/bench/run-detail-lane.ts --seeded --runs 5 --seed-runs 913
node --import tsx scripts/bench/notification-scan.ts --seeded --seed-paused 40
```

Size options: `--seed-runs` (default 913, the Development copy's count), `--seed-paused`
(20), `--seed-timeline` (14, the least timeline entries each run holds) and `--seed-notifications`
(100). Runs and timeline entries go to the history archive, as in a copy. `notification-scan`
reads native runs, so the store also holds that many native runs: the paused ones plus runs parked
at a gate. Native runs use templates that require no artifact files. The bench checks those counts
before timing, so an empty scan cannot pass as fast. Native failures and receipts are not seeded.

Use `--seeded` for speed tickets: it is not blocked by a schema change, a busy Development copy or
the Mac custody queue. Use `staging` or `development` for final acceptance (#2531): only a copy
carries real history, and a seeded G2 report records `freshCopy: false`, so G4 refuses it as G2
evidence. `--seeded` is G2 only; G4 and the other benches keep their copy modes. `--seeded` and an installed
copy use the same per-lane first-read gate, described with the G2 command below.

## Idle dashboard benchmark

Use the stopped Development copy or a snapshot.

```sh
node --import tsx scripts/bench/idle-three-tab.ts <target-sha>
node --import tsx scripts/bench/idle-three-tab.ts <target-sha> --base <base-sha>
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
node --import tsx scripts/bench/logs-window.ts <base-sha> <target-sha> --fixture <private-json> --output <report-json>
```

The benchmark launches the baseline first because the target upgrades the log files.
It uses one Chromium window per launch and measures twenty opens on each commit by default.
It times opening Logs from Queue, then entering the query, through the rendered
result and two animation frames. The target must serve a matching step-note search response.
The report contains timings, match counts, failures, and host load. It omits the fixture
values. Each SHA runs in a temporary worktree.

## Read-lane start benchmark (G2)

Use the stopped copy or a snapshot as described above.

```sh
node --import tsx scripts/bench/read-lanes.ts development --runs 5
```

Each run is a cold process that opens the copy's store the way the dashboard does and starts the real read host:
shape A starts the navigation lane alone and shape B starts the navigation and search lanes.
Both shapes use the same private clone.
Shapes alternate between runs. A run records the time from host creation until every lane is ready, and the process RSS added by the lanes after
one timeline page. Each run compares the first page and a page crossing the archive boundary
with the dashboard history. The run then closes that host and, for each module `read-lane-entry.ts` loads for the shape
(navigation modules on shape A and search modules on shape B), starts a fresh host and times that module's read as soon
as the host reports ready.
The report lists one `firstReadMs` range per module, for `--seeded` and for an installed copy. The fresh hosts start
after the RSS sample, so the 350 MiB gate still covers lane startup and the timeline page. A module whose first
read is over 1,000 ms is named in `firstReadFailures`. Each shape passes G2 on its own when every
run is ready within 5 s, adds at most 350 MiB and reads each of its modules first within 1,000 ms. The backend runs under tsx, as `npm run dashboard:prod` runs it,
because there is no packaged build.
The command writes the JSON report in the invoking directory with mode `600`.

### One-window log push (G4)

Run the one-lane G4 command against the same development copy after building
the web bundle and generating G2 evidence for this commit.

```sh
node --import tsx scripts/bench/read-lanes.ts development --g4 --shape A \
  --days <day-1,day-2> --workflow <workflow-id> --query <query> --g2 <g2-report.json> --log-push <private.json>
```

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

Use the stopped copy or a snapshot as described above.

```sh
node --import tsx scripts/bench/settings-editor.ts development --runs 20
```

It reads the Settings editor as the dashboard does: the store part on the navigation lane, the protected facts and the
document on main. Each read alternates the fiscal year so the document is built every time. It reports main-thread CPU
per read (p50, p95, max) and wall time. For G6, use the p50 and max of `buildCpuMs`, which times
`buildSettingsEditor` alone. The gate requires every sample to build the editor and the max to be at most 5 ms. G6 does not cover the per-reply
lane `admit` cost; #986 tracks it.

## Other benchmark commands

```sh
node --import tsx scripts/bench/footprint-bench.ts
node --import tsx scripts/bench/footprint-bench.ts --built
node --import tsx scripts/bench/queue-day.ts development
node --import tsx scripts/bench/search-lane.ts development
node --import tsx scripts/bench/run-detail-lane.ts development
node --import tsx scripts/bench/notification-scan.ts development
```

Footprint prints the three-trial report. Queue Day writes a private JSON report to the current
directory. Search, Run Detail, Settings and the notification scan print their JSON report to
standard output.
