# Staging and development copies

Run the profile command from a Relay checkout other than the copy you are updating.

| Command | Worktree | Source | Backend / frontend |
| --- | --- | --- | --- |
| `npm run profile -- staging` | `~/Projects/hr-relay-staging` | `origin/staging` | 3941 / 5175 |
| `npm run profile -- development` | `~/Projects/hr-relay-dev` | `origin/development` | 3940 / 5176 |

1. Run the command for the desired profile. It fetches the branch, checks out its exact commit in
   a detached worktree, installs dependencies, records the branch in that worktree, and prints the
   profile, ref, SHA, ports, and `npm run dashboard`. The branch must contain the branch-reading launcher.
2. [Sign in to the copy](#sign-in), then quit the dashboard without signing out.
3. Run the same profile command with `--source-person <production profile UUID>` to import the
   workbook library and run history into the selected isolated person. Use that same argument on subsequent
   refreshes. For example, the staging command is
   `npm run profile -- staging --source-person <production profile UUID>`.

The isolated dashboard must be stopped for setup or refresh. The command holds its lifetime lock
through checkout, dependency installation, and import and refuses dirty or unrelated worktrees.

Production can keep running. The store imports from the chosen person's newest verified backup
and checks the backup's identity, contents, and schema. If production prunes that backup during the
import, rerun the command. Allow production to take a new in-session backup if none is available.
The dashboard shows the imported runs alongside runs created in the copy. Steps, logs, timeline
events, notifications, and analytics use history from the same backup. Runs that were active or
waiting at backup time appear as discarded, with an explanation. Terminal runs keep their outcome.
Workers, gates, and the write sequencer use the copy's own operational store. An imported
confirmation uses its archived attempt, checkpoint, and write proof.
If a run in the copy records a checkpoint for an item already in the archive, the dashboard
reads each source's checkpoint history through its owning run. In the copy's Logs, the
archived checkpoint event has its own log ID so both events remain visible after restart.

Each refresh replaces the selected person's imported history as a unit and preserves runs created
in the copy. If the histories share an identifier for a run or its evidence, refresh reports
the collision and preserves the previous archive. Refresh also updates local workbook content and types and preserves workbook edits
made in the copy. The command imports database history only. Browser profiles, credentials, Duo
keys, and artifact files stay with their original installation.

## Prove a stopped-profile upgrade

Quit the development dashboard, then run `npx tsx scripts/profiles/disposable-upgrade.ts` from
the checkout whose code you want to prove. On Windows, first run `npm run build:observer-policy`.
The launcher copies the stopped development profile
under the lifetime lock, prints the temporary path, and starts only the backend on port 3940.
Inspect the schema and boot logs in the printed copy. Press Ctrl+C to stop the backend and keep
the copy until its quit-time backup finishes. The copy can read the source keychain entries and
refuses keychain changes and Duo signing.

## Fill history gaps with synthetic runs

Sign in to the copy, quit the dashboard without signing out, then run
`npx tsx scripts/profiles/seed-copy.ts development`. Use `staging` to seed the staging copy.
The command holds the copy's lifetime lock while it runs.

The seed fills missing top-level workflow and state examples in the most recent week and fills
thin dates across the last 90 days. The generated history uses synthetic labels and IDs and stays
outside the worker and gate stores. The command prints counts by workflow, state, and notification
kind and lists the skipped child-only workflows.

The seed also fills today, from Pacific midnight, with sample runs for every served workflow in
each live state: queued, running at a mid step, cancelling, needs Duo (only for workflows with a
browser), waiting at a gate, paused, and a few finished. Person Lookup also gets a finished group
with one done and one cancelled person, which reads Partial. Hidden workflows get no live runs or
cards. Sessions gets sample worker and browser cards in every state, with IDs like
`person-lookup-sample-9001` that real workers never use. The worker on the cancelling run reads
as stopping. Every action on a sample run is refused with "Sample run: nothing runs." Stop or
close on a sample card removes it until the dashboard restarts. The executor never sees these runs and no browser starts. The output adds
`todayByState` and `sessionsByState`.

Run the same command again to replace the synthetic history. A profile refresh replaces the
imported archive, so run the seed again after importing a newer backup.

Refresh an older archive from its source backup before seeding if it lacks the start plans and
configuration snapshots needed to read its delegated runs or failed Lookup batches.

## Sign in

From the copy checkout, run `npx tsx scripts/profiles/copy-signin.ts`. The checkout branch
selects the profile. A positional that names the other profile is refused. Stop any running copy
dashboard before using this launcher.
The command opens a dashboard window and keeps the copy running until you close the window
or press Ctrl+C. Use the same command to resume that window's session when you haven't
signed out.

Create `~/.config/relay/operator-signin.env` with mode `600` and the four entries
`RELAY_EMAIL`, `RELAY_PASSWORD`, `UCPATH_USERNAME`, and `UCPATH_PASSWORD`.
The copy uses the normal encrypted Relay settings for its own sign-up and keeps the
UCPath values in memory for Duo setup. If Duo requires confirmation on an existing
device, the launcher prints `approve the Duo request on your phone`. A result line
reports whether the copy signed in or resumed and how many phone approvals it needed.
It then prints `attach: playwright-cli attach relay-<profile>`: the signed-in window is bound on
127.0.0.1 for `playwright-cli attach relay-<profile>` until the window closes. The endpoint
and the resume proof never appear in the output.

For an approved dry run on a prepared disposable Development clone, set
`RELAY_RUNTIME_PROFILE=development` and `RELAY_DISPOSABLE_PROFILE_WORKSPACE` to the clone's
absolute workspace path. From the development copy checkout, run
`npx tsx scripts/profiles/copy-signin.ts --skip-queued-restore`.
The launcher pauses copied queued jobs and keeps shutdown-paused runs parked before startup completes. Use **Start dry run**
to queue the approved run. If sign-in requires Duo, disable Fast Duo in the clone's settings and
have the operator approve the prompt.

## Dashboard preview for documentation

Run `npm run preview -- --scenario everyday` and open the printed URL. The everyday scenario
seeds fictitious runs, logs, notifications, workbooks and a saved Assistant chat in a fresh
temporary store. Each preview uses its own ports. Press Ctrl-C to stop it and remove its store.

Use `npm run preview -- --ref <ref> --scenario everyday` to build a ref that supports previews.
That launch installs the ref's dependencies in a temporary Git worktree and removes the
worktree on exit.
