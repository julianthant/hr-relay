# Production release

Subaru runs this on the operator’s go, from a checkout containing this tooling on the release Mac. Use an authenticated GitHub CLI account permitted to merge the production promotion and create releases. The release command deploys to the clean worktree at `~/Projects/hr-relay-production`. Fleet and agents use `~/Projects/hr-relay` on `development`. That worktree needs its own ignored `config/test-data.local.json`, a regular file with mode 0600, because the release's `person-lookup-canary` check reads it from that checkout only.

```sh
npm run release -- <staging-to-main PR number> --dry-run
npm run release -- <staging-to-main PR number> --go
```

The default is dry run. It prints every step, reads GitHub’s merge status and required checks, shows the planned tag, and verifies the tooling tree without modifying it. The tag date uses the Mac’s local date. The second release of a day adds `.2`.

If the dashboard is running, the command verifies its checkout, listener and installed production environment. It opens the workspace through the loopback dashboard and confirms the same workspace and epoch with the issued session. Relay needs no personal sign-in. The command waits for all unfinished runs, including paused runs and parked writes, to resolve. Finish or resolve them in Relay, or use Ctrl+C to leave the release pending. Relay checks the empty run set again when accepting the quit command and holds admission during shutdown.

After an idle quit, the release waits for the detached backup process and checks the new shutdown manifest, database and required log copies for the active workspace under the lifetime lock. Missing or invalid evidence stops promotion. Keep Relay stopped for recovery if shutdown or backup completion is uncertain. Never delete a pending record.

If Relay was already stopped, the command waits for any pending backup without requiring a new quit. It cannot establish how a previous process exited. The wait for pending work is limited to ten minutes. Unreadable or invalid pending records stop promotion.

## Quit an older dashboard

If the running version cannot prove a current workspace, the command stops before promotion. Leave the process and data intact. In that version’s dashboard, finish or resolve every run and parked write. Once idle, open **Quit Relay?** with Control+Q and choose **Quit**. Confirm shutdown and the [stopped backup](../../docs/reference/clock-config-secrets.md#current-authority-schema-and-boot-states) before retrying the approved release. If the dashboard is unreachable, quit was interrupted or custody is uncertain, keep the release on hold for operator recovery. Never force quit, replay an uncertain command or remove a lock.

For a scripted release, propagate the failure and stop. After the operator confirms the older version has shut down safely, retry the same approved PR from the release tooling checkout.

```sh
npm run release -- "$pr_number" --go || exit 1
```

## Deployment and smoke checks

After shutdown verification, the command holds Relay’s lifetime lock through deployment. It merges the approved staging head in GitHub and confirms that the resulting merge tree equals the approved staging tree before publishing generated release notes or opening or reusing the main-to-staging sync PR. If the merge has already happened with a different tree, production remains stopped and the operator must prepare an approved forward fix. The command verifies the fetched tag before checking it out. It checks the separate production worktree’s canonical root, origin, clean status and index before switching, and verifies its detached commit and approved tree after switching before dependency installation and builds.

Run the command from a clean tooling checkout whose Git tree matches the approved staging commit. The command checks the checkout containing the running tooling before quitting Relay, including staged changes, working changes, untracked files and hidden index entries. The tooling may be in a separate checkout from production and its commit ID may differ when the trees are identical. After publishing and building, the command verifies the tooling again against the verified merge commit’s tree and requires that tree to equal the approved staging tree. Missing or changed proof prevents conversion. While holding the lifetime lock, the command takes exclusive stopped maintenance ownership of an existing installation. It converts the login registry from marker 10 to marker 11, releases maintenance ownership and requires shared admission under the same lock to check `person-lookup-canary`. A blocked check stops the release before dashboard or Chromium startup.

The command prints the private startup log path, verifies that the new listener belongs to the launched process group and confirms a fresh production session. The local smoke probe verifies that the production checkout’s detached HEAD still matches the verified tag. It uses the dependencies installed in that checkout to stage both shipped Fast Duo file sets in temporary directories. Full headless Chromium opens the dashboard root and checks that the Workspace rail is visible. The probe validates the page’s own workspace responses and compares a digest of the workspace and epoch with the confirmed client’s digest through a private pipe. Missing or conflicting evidence stops the smoke before Person Lookup. The tag is the update check for this build.

After the smoke probe passes, the command confirms the same session again. It starts one ordinary Person Lookup on the fixed canary. Readiness requires a completed run with zero write intents, write attempts and confirmed operations, followed by a final session check. The command keeps the employee ID private.

If publishing fails after the command stops the idle dashboard, the dashboard can remain stopped even if GitHub never merged the promotion. If a step fails after GitHub merges the promotion, inspect the failed step and rerun the same PR number while that merge remains the main tip. The command reuses a published tag and any open sync PR.

**Checkout rollback cannot undo storage conversion.** Conversion can start before the subject check, even if the dashboard never launches. After an interrupted or completed conversion, leave Relay stopped. Preserve the original verified backup and recovery evidence. Never start a login-era tag against upgraded storage. Resolve the failure and retry the compatible release or publish an approved forward fix.

Any checkout preparation, conversion, test-data, startup, smoke or Person Lookup failure exits non-zero and stops any dashboard process group started by the release. The command waits for any pending shutdown backup and reacquires stopped custody. It preserves the current checkout for forward recovery on every failure, including failures during a retry before the conversion check begins. Publication history alone cannot establish which installation format is present. If custody and the clean, detached target checkout cannot both be confirmed, the command reports unconfirmed forward recovery custody and leaves the checkout in place. GitHub `main` stays at the new merge. Before retrying a release after possible conversion, establish storage compatibility and keep the compatible target in place. Inspect the failure and, if the dashboard started, its private startup log before retrying.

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
Keep the old launch setup until then. For rollback, quit the new dashboard and confirm it has
stopped. Confirm that the recorded release supports the current storage format. If compatibility
is uncertain, keep Relay stopped for forward recovery. If the original checkout still holds the
same compatible release and supports the old launch command, restart it there. Otherwise restore the
recorded release in the dedicated worktree with `git switch --detach "refs/tags/$tag"`, then
repeat the install, build and start steps. Never switch the Fleet checkout away from development.
