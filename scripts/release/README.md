# Production release

Only the operator runs this from a checkout containing this tooling on the release Mac. Use an authenticated GitHub CLI account permitted to merge the production promotion and create releases. The release command deploys to the clean worktree at `~/Projects/hr-relay-production`. Keep `~/Projects/hr-relay` on `development`. That worktree needs its own ignored `config/test-data.local.json`, a regular file with mode 0600, because the release's `person-lookup-canary` check reads it from that checkout only.

```sh
npm run release -- <staging-to-main PR number> --dry-run
npm run release -- <staging-to-main PR number> --go
```

The default is dry run. It prints every step, reads GitHub’s merge status and required checks, shows the planned tag, and verifies the tooling tree without modifying it. The tag date uses the Mac’s local date. The second release of a day adds `.2`.

If the dashboard is running, the command verifies its checkout, listener and installed production environment. It opens the workspace through the loopback dashboard and confirms the same workspace and epoch with the issued session. Relay needs no personal sign-in. The command waits for all unfinished runs, including paused runs and parked writes, to resolve. Finish or resolve them in Relay, or use Ctrl+C to leave the release pending. Relay checks the empty run set again when accepting the quit command and holds admission during shutdown.

Before sending an idle quit, the release saves its intent in `.tracker/control/release-quit-hold/intent.json` in the installation. To complete that quit, the same release invocation needs the original authenticated applied reply and exactly one new verified shutdown backup for the active workspace. Before publishing, the release proves that the original backend and launcher have exited and acquires the launcher and lifetime locks. It waits for pending backup work to clear and verifies the manifest, database and required log copies with the HTTP listener gone. A confirmed rejection because run membership changed lets the release clear that intent and resume waiting for idle.

If Relay was already stopped and there is no outstanding hold, the release waits up to ten minutes for pending backup work and verifies stopped custody before promotion. Unreadable or invalid pending records stop promotion. A retry checks for the hold before inspecting the listener and again under stopped custody. An outstanding or untrusted hold blocks promotion even when Relay is stopped and a matching backup exists.

After either stopped path verifies shutdown, the release checks installation control while holding both locks. Markers 9, 10 and 11 accept
only completed logout operations and require a current browser registry bound to the installation, with no retained browser publication
stage. Markers 9 and 10 also require any retained control-upgrade archive to pass the conversion's read-only validation. For markers 10 and
11, every registered person must have a supported authority database and a settled authenticated pin, matching stopped-store witness and
enrollment. The release inspects an isolated read-only copy for integrity, installation and person binding, and agreement with the witness.
Missing or conflicting proof, an outstanding lock or interrupted control holds the release before the merge, tag and sync PR. A blank
installation or pristine empty registry also holds the release because Person Lookup needs an existing workspace. Keep Relay stopped and
preserve the evidence for forward recovery. Backed conversion verifies its source and backup again.

For marker 9, the release verifies the original version 4 registry and its continuity record, the login files and closed browser records. It
requires a schema 30 database without later enrollment files or separate logs. Before merging, the release requires a verified shutdown
backup for that installation and workspace. It checks the private file against its manifest and compares the database generation and
contents with the stopped store. Earlier backups can remain alongside the matching copy. The release runs the database migrations on a
disposable copy outside the installation, state and artifact folders. This leaves the installation unchanged.

If no shutdown backup matches marker 9, keep the existing copies. Open the installed version, resolve unfinished work, press Control+Q and
choose **Pause all and quit**. Run the release command again to check the backup. Relay skips a workspace held at startup. If the check
still refuses after a clean quit, keep production stopped for recovery and give support the refusal codes. If shutdown or data integrity is
uncertain, keep production stopped for recovery.

For an already stopped marker 10 or 11 installation, confirm the shutdown backup separately. The release checks the store witness but does not verify an earlier shutdown copy for these markers.

## Quit an older dashboard

If the running version cannot prove a current workspace, the command stops before promotion. Leave the process and data intact. In that
version’s dashboard, finish or resolve every run and parked write. Resolve any open browser session, unfinished sign-out or missing workbook
version reported by the command.

- For marker 9, press Control+Q and choose **Pause all and quit**. After shutdown, run the release command again to verify the
  [stopped backup](../../docs/reference/clock-config-secrets.md#current-authority-schema-and-boot-states).
- For markers 10 and 11, press Control+Q to open **Quit Relay?** and choose **Quit**. Confirm shutdown and the backup separately before retrying.

If the dashboard is unreachable, quit was interrupted or custody is uncertain, keep the release on hold for operator recovery. Never force quit, replay an uncertain command or remove a lock.

For a scripted release, propagate the failure and stop. After the operator confirms the older version has shut down safely and there is no outstanding release quit hold, retry the same approved PR from the release tooling checkout.

```sh
npm run release -- "$pr_number" --go || exit 1
```

## Deployment and smoke checks

After shutdown verification, the command holds Relay’s lifetime lock through deployment. It merges the approved staging head in GitHub and confirms that the resulting merge tree equals the approved staging tree before publishing generated release notes or opening or reusing the main-to-staging sync PR. If the merge has already happened with a different tree, production remains stopped and the operator must prepare an approved forward fix. The fetched `origin/main` and the fetched tag must both resolve to the approved merge commit before the command switches the production checkout. It checks the separate production worktree’s canonical root, origin, clean status and index before switching, and verifies its detached commit and approved tree after switching before dependency installation and builds. The release launcher also checks that the local `origin/main` still points to that exact commit.

Run the command from a clean tooling checkout whose Git tree matches the approved staging commit. The command checks the checkout containing
the running tooling before quitting Relay, including staged changes, working changes, untracked files and hidden index entries. The tooling
may be in a separate checkout from production and its commit ID may differ when the trees are identical. After publishing and building, the
command verifies the tooling again against the verified merge commit’s tree and requires that tree to equal the approved staging tree.
Missing or changed proof prevents conversion. While holding the lifetime lock, the command takes exclusive stopped maintenance ownership of
an existing installation. It advances marker 9 to marker 10 when needed, verifies the conversion backup for the registered workspace,
converts the login registry from marker 10 to marker 11, releases maintenance ownership and requires shared admission under the same lock to
check `person-lookup-canary`. A blocked check stops the release before dashboard or Chromium startup.

The command prints the private startup log path, verifies that the new listener belongs to the launched process group and confirms a fresh production session. The local smoke probe verifies that the production checkout’s detached HEAD still matches the verified tag. It uses the dependencies installed in that checkout to stage both shipped Fast Duo file sets in temporary directories. Full headless Chromium opens the dashboard root and checks that the Workspace rail is visible. The probe validates the page’s own workspace responses and compares a digest of the workspace and epoch with the confirmed client’s digest through a private pipe. Missing or conflicting evidence stops the smoke before Person Lookup. The tag is the update check for this build.

After the smoke probe passes, the command confirms the same session again. It starts one ordinary Person Lookup on the fixed canary and keeps the employee ID private. After the run completes with zero write intents, write attempts and confirmed operations, the controller rechecks the session and checkout before telling the launcher that smoke is complete. It reports readiness after the launcher acknowledges the same build generation and the controller rechecks listener ownership. If the controller disconnects before smoke completion, the launcher refuses backend startup or requests graceful shutdown and records the loss in the startup log.

If publishing fails after a verified quit, the dashboard can remain stopped even if GitHub never merged the promotion. Once the failure is resolved and stopped custody and storage compatibility are confirmed, retry the same approved PR. For an already merged promotion, retry while its merge remains the main tip. The command reuses a published tag and any open sync PR.

## Forward recovery

If the release reports a quit recovery refusal, stop retrying. An interrupted invocation or a lost reply can leave a hold even after Relay applies the quit and writes a backup. Keep Relay stopped for operator-led forward recovery. If a process is still present and its custody is uncertain, leave it intact. Preserve the hold directory, quit intent, pending records, backup copies and manifests, logs and checkout. Never delete or edit evidence, replay the quit or force quit to resume a release.

Storage conversion can start before the subject check, even if the dashboard never launches. After an interrupted or completed conversion, leave Relay stopped and preserve the original verified backup. Recover with a compatible release or an approved forward fix. Never launch an earlier tag as a release recovery step.

Any checkout preparation, conversion, test-data, startup, smoke or Person Lookup failure fails the release. For a dashboard it started, the release requests graceful shutdown and waits up to five seconds for the launcher and its process group to prove exit. If that proof is missing, leave the launcher in place, allow active work to drain and preserve the private startup log. After confirmed exit, the command waits for any pending shutdown backup and reacquires stopped custody. It preserves the current checkout for forward recovery, including failures during a retry before conversion. Publication history alone cannot establish which installation format is present. If custody and the clean, detached target checkout cannot both be confirmed, the command reports unconfirmed forward recovery custody and leaves the checkout in place. Before retrying after possible conversion, establish storage compatibility and keep the compatible target in place.

## Move production to its own checkout

Only the operator runs this one-time move. Record the current published release tag and the
existing launch command. Wait for all runs to finish, resolve parked writes and quit the dashboard.
Leave the `Relay` data folder, credentials and ports in place.

From the development checkout, replace `<current-release-tag>` with the recorded tag. Stop on
any error. The ancestry check must succeed before you create the worktree.

```sh
cd ~/Projects/hr-relay
tag='<current-release-tag>'
git fetch origin refs/heads/main:refs/remotes/origin/main "refs/tags/$tag:refs/tags/$tag"
git merge-base --is-ancestor "refs/tags/$tag^{commit}" refs/remotes/origin/main
git worktree add --detach ../hr-relay-production "refs/tags/$tag"
cd ../hr-relay-production
cp -p ../hr-relay/config/test-data.local.json config/test-data.local.json
chmod 600 config/test-data.local.json
npm ci
npm run web:build
npm run dashboard:prod
```

The copied `config/test-data.local.json` must stay a regular file, not a symbolic link. Relay resolves
relative private paths in it from the new checkout's `config/` folder, so make each one absolute or
confirm it exists there. Do not print the file's values.

Open `http://127.0.0.1:3938` and confirm the workspace opens directly before updating any launch shortcut.
Keep the old launch setup until then. To undo the worktree move, quit the dashboard and confirm
shutdown and backup. Resume from the original checkout only if it still holds the same release
and that release supports the current storage format. If custody or compatibility is uncertain,
keep Relay stopped for forward recovery. Never switch the development checkout away from development.
