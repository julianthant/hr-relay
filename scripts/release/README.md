# Production release

Subaru runs this on the operator’s go, from a checkout containing this tooling on the release Mac. Use an authenticated GitHub CLI account permitted to merge the production promotion and create releases. The release command deploys to the clean worktree at `~/Projects/hr-relay-production`. Fleet and agents use `~/Projects/hr-relay` on `development`. That worktree needs its own ignored `config/test-data.local.json`, a regular file with mode 0600, because the release's `person-lookup-canary` check reads it from that checkout only.

```sh
npm run release -- <staging-to-main PR number> --dry-run
npm run release -- <staging-to-main PR number> --go
```

The default is dry run. It prints every step, reads GitHub’s merge status and required checks, and shows the planned tag. The tag date uses the Mac’s local date. The second release of a day adds `.2`.

Run the release from an interactive terminal. If the production dashboard is already open, enter your Relay sign-in email and password before the command can stop it. Password input is hidden. The command waits for all unfinished runs, including paused runs and parked writes, to resolve. Finish or resolve them in Relay, or use Ctrl+C to leave the release pending. Relay checks the empty run set again when accepting the quit command and holds admission during shutdown.

After the dashboard stops, the command holds Relay’s lifetime lock through deployment. It merges the approved staging head in GitHub, publishes generated release notes at the merge commit, and opens or reuses the main-to-staging sync PR. It verifies the fetched tag before checking it out, installing dependencies, rebuilding, and restarting the dashboard.

The command checks that `person-lookup-canary` is available while it still holds the release lock. A blocked check stops the release before dashboard or Chromium startup. The command then prints the private startup log path and checks the new listener’s signed-out state. The local smoke probe verifies that the production checkout’s detached HEAD still matches the verified tag. It runs inside that checkout with its own installed dependencies, staging both shipped Fast Duo file sets in temporary directories and rendering the Relay sign-in route in full headless Chromium. The tag is the update check for this build.

After the smoke probe passes, enter your Relay sign-in email and password at the terminal prompt. The command starts one ordinary Person Lookup on the fixed canary and reports readiness after it finishes with zero write intents, write attempts, and confirmed operations. The command keeps the employee ID private.

If publishing fails after the command stops the idle dashboard, the dashboard can remain stopped even if GitHub never merged the promotion. If a step fails after GitHub merges the promotion, inspect the failed step and rerun the same PR number while that merge remains the main tip. The command reuses a published tag and any open sync PR.

A checkout preparation failure, blocked test-data check, failed startup, failed smoke probe, or failed Person Lookup exits non-zero and stops any dashboard process group started by the release. Once the dashboard is confirmed stopped, the command holds the lifetime lock while it verifies and checks out the previous published release tag, reinstalls dependencies, and rebuilds the dashboard. GitHub `main` stays at the new merge and the dashboard stays stopped. If there is no previous published tag, the checkout stays where the failed step left it. The command reports when it cannot confirm rollback. Inspect the failure and, if the dashboard started, its private startup log before retrying.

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

Open `http://127.0.0.1:3938` and confirm you can sign in before updating any launch shortcut.
Keep the old launch setup until then. For rollback, quit the new dashboard and confirm it has
stopped. If the original checkout still holds the same released code and supports the old launch
command, restart it there with that command. Otherwise leave production stopped and restore the
recorded release in the dedicated worktree with `git switch --detach "refs/tags/$tag"`, then
repeat the install, build and start steps. Never switch the Fleet checkout away from development.
