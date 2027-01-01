# Staging and development copies

Run the profile command from a Relay checkout other than the copy you are updating.

| Command | Worktree | Source | Backend / frontend |
| --- | --- | --- | --- |
| `npm run profile -- staging` | `~/Projects/hr-relay-staging` | `origin/staging` | 3941 / 5175 |
| `npm run profile -- development` | `~/Projects/hr-relay-dev` | `origin/development` | 3940 / 5176 |

1. Run the command for the desired profile. It fetches the branch, checks out its exact commit in
   a detached worktree, installs dependencies, records the branch in that worktree, and prints the
   profile, ref, SHA, ports, and the start command. The branch must contain the branch-reading launcher.
   Run `npm run dashboard` in the refreshed staging or development copy.
2. Wait for the dashboard to open its own workspace, then stop it before importing.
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

## Branch profiles

Quit the development dashboard, then run these commands from a Relay checkout.

```bash
npm run profile -- task/dashboard-speed/startup-phases
npm run profile -- task/dashboard-speed/startup-phases --remove
```

The first command copies the stopped development data and prints the branch, folder and four
ports. Relay upgrades the copied store if needed and leaves development unchanged.
The new workspace uses its own browser and download folders and the installed Duo
extension by default. Saved paths outside the copy are cleared in the copy only. If Relay
refuses the settings change, it removes the new folder and leaves the registry unchanged.
A shutdown hold is allowed. Other admission holds, such as an update, block the settings
change. Resolve the hold in development, quit the dashboard and try again.

The copy can read saved credentials. It cannot add or delete keychain entries, sign Duo
requests or re-enrol a device. If sign-out, account deletion, sign-up or Duo setup is
unfinished, or credentials need conversion, Relay stops with
`branch-copy-credential-recovery-required`. A blocked keychain write stops creation with
`branch-copy-keychain-write-refused`. In either case Relay removes the unpublished folder
and leaves the registry unchanged. Open development, finish recovery there, then quit
the dashboard and retry.

Repeat the command to see the same values without refreshing the copy. The command leaves Git
worktrees alone. In the matching checkout, run `npm run dashboard` or start `npm run backend`
and then `npm run web`. Each dashboard uses its registered folder and ports, so other branches
and the development copy can stay open. To open a browser for verification, run
`npx tsx scripts/profiles/copy-signin.ts` instead. Use the printed attach command, whose
session name is `relay-` followed by the registered branch folder. Approve any Duo prompt
on your phone. The clone cannot sign it.

For a copy made before this fix, save any branch-only work you need, stop the branch
dashboard, run the command with `--remove`, then run it again without `--remove`.

Stop the branch dashboard before removal. Removal permanently deletes the
branch's local changes and frees its ports. Retry `--remove` if cleanup fails.
A pending removal keeps its ports. The installed profiles cannot be removed this way.

If creation crashes, first confirm that no profile command is running. In `Relay-branches`,
check `registry.json` for the branch and folder. If the folder belongs to the interrupted
copy and has no registration, move it outside `Relay-branches` to a private location.
The registry may be absent on the first copy. Leave registered folders and the registry
intact. If the registry is unreadable or ownership is uncertain, stop and get help.
Remove the stale, empty `.registry-lock` directory last, then retry the command.

See [Branch profiles](../../docs/reference/clock-config-secrets.md#branch-profiles) for the
registry, naming and isolation rules.

## Prove a stopped-profile upgrade

Quit the installed development dashboard and wait for its shutdown backup to finish.
From the checkout whose code you want to prove, run
`npx tsx scripts/profiles/disposable-upgrade.ts --copy-only` with no workspace overrides.
The command takes the development launcher lock and then the lifetime lock. It checks
that Development is a canonical directory separate from production, staging, the branch
root and each registered branch, including aliases. Before reading shutdown state, it
checks that the temporary parent is separate from installed profiles and the branch
root and is neither a registered folder nor inside one. It refuses a pending or
unreadable shutdown backup record, including one still marked `stopping`. A registered
folder can share the temporary parent with a fresh copy. Before copying the tracker
and whenever Relay opens the copy, it checks that the copy itself does not overlap
any installed profile, the branch root or any registered folder, including aliases.
The command marks the copy and rebinds its three workspace records.
It releases both locks before printing the path and exits without starting Relay.

For a guarded upgrade, keep that copy and use the same code for both starts. Follow the
[disposable Development instructions](#open-a-copy-for-verification) with
`--skip-queued-restore` on the first start and again on reopen. The copied settings still
name Development's browser folder, so the first start points them at the copy's own folder
after the upgrade, its backup and startup checks finish and before the workspace opens.
Development and the saved settings stay unchanged. On reopen the launcher repeats the hold and
path checks without recording another browser folder change. The dashboard still activates its
configuration on each mount. Stop the copy by closing its window or pressing Ctrl+C. Pausing
all work to quit, or signing out, can leave a state that the next guarded start refuses. Wait for the copy's
shutdown backup and lock release between starts. On Windows, run
`npm run build:observer-policy` before launching.

Without `--copy-only`, the command starts the ordinary backend on port 3940 after copying.
That launch can resume queued work. Inspect the schema and boot logs in the printed copy.
Press Ctrl+C to stop the backend and keep the copy until its quit-time backup finishes.
The copy can read the source keychain entries and refuses keychain changes and Duo signing.

## Open a copy for verification

Stop the matching dashboard first. From a staging, development or registered
branch checkout, run `npx tsx scripts/profiles/copy-signin.ts`. The checkout selects its own
copy and refuses a different name. From an unregistered branch, name the installed copy
with `npx tsx scripts/profiles/copy-signin.ts development` or substitute `staging`.
Omitting the name on an unregistered branch returns `copy-signin-checkout-refused`.

The command opens a dashboard window and keeps the copy running until you close the window
or press Ctrl+C. It checks for an active installed workspace and a session header before
printing the loopback attach command. A refusal stops the launch. Opening a new or existing
copy needs no private file and never starts enrollment.

The operator saves UCSD credentials in **Settings → Account → University access** and
sets up Duo there. Only the university setup callback reads the operator’s private
`~/.config/relay/operator-signin.env`. That file must have mode `600` and contain only
`UCPATH_USERNAME` and `UCPATH_PASSWORD`. Extra keys, unsafe permissions or an unreadable
file block that step. Leave any file changes and phone approvals to the operator.
The launcher reports the approval count and keeps the browser endpoint private.

For an approved dry run on a prepared disposable Development clone, set
`RELAY_RUNTIME_PROFILE=development` and `RELAY_DISPOSABLE_PROFILE_WORKSPACE` to the clone's
absolute workspace path. From the development copy checkout, run
`npx tsx scripts/profiles/copy-signin.ts --skip-queued-restore`.
The launcher pauses copied queued jobs and keeps shutdown-paused runs parked before startup completes. Use **Start dry run**
to queue the approved run. If university sign-in requires Duo, have the operator disable Fast Duo in the
clone’s settings and approve the prompt.

The launcher makes that browser folder change only with `--skip-queued-restore`, on a marked
copy of installed Development, for the copy's only person while they are selected. It leaves a
copy with several people, a stale selection or a wiped person to the workspace's own refusal. Any
other outside browser folder still stops the workspace with `PROFILE_BROWSER_ROOT_REFUSED`.
Every start with the flag checks these conditions first, including on a copy it already changed.
Each refusal leaves the copied settings, holds and runs as they were:

| Refusal | Meaning |
| --- | --- |
| `copy-signin-external-settings-path-refused` | A saved path leaves the copy, has a linked or invalid parent, or names a linked or invalid file or folder. The launcher never clears it. |
| `copy-signin-admission-held` | The copy holds new runs for a reason other than shutdown. The hold stays in place. |
| `copy-signin-owner-unselected` | The copy has no registered person, setup is unfinished or nobody is selected. The launcher stops before it can create a workspace. Make a fresh copy while Development has that person open. |

A saved folder or tracker file can be missing. Existing parents must be real directories. The bundled
Fast Duo extension can stay outside the copy when the default applies.

Starts without the flag skip these checks. Backups made before the change keep Development's browser folder. Make a fresh copy instead of
restoring one of them.

## Seeded dashboards for documentation

From any non-production branch, run `npm run dashboard -- --seeded` and open the printed URL. The everyday scenario
seeds fictitious runs, logs, notifications, workbooks and a saved Assistant chat in a fresh
temporary store. Each seeded dashboard uses its own ports. Press Ctrl-C to stop it and remove its store.

Choose a different scenario with `--scenario empty`, `--scenario needs-you` or `--scenario signed-out`.
Use `npm run dashboard -- --seeded --ref <ref>` to build a ref that supports seeded dashboards.
That launch installs the ref's dependencies in a temporary Git worktree and removes the
worktree on exit.
