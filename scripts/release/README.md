# Production release

Subaru runs this on the operator’s go, from a checkout containing this tooling on the release Mac. Use an authenticated GitHub CLI account permitted to merge the production promotion and create releases. The production checkout is the clean HR Relay clone under `Projects/hr-relay` in the current user’s home directory.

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
