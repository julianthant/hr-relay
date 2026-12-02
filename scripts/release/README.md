# Production release

Subaru runs this on the operator’s go, from a checkout containing this tooling on the release Mac. Use an authenticated GitHub CLI account permitted to merge the production promotion and create releases. The production checkout is the clean HR Relay clone under `Projects/hr-relay` in the current user’s home directory.

```sh
npm run release -- <staging-to-main PR number> --dry-run
npm run release -- <staging-to-main PR number> --go
```

The default is dry run. It prints every step, reads GitHub’s merge status and required checks, and shows the planned tag. The tag date uses the Mac’s local date. The second release of a day adds `.2`.

If the production dashboard is already open, run the release from an interactive terminal. The operator must enter their Relay sign-in email and password before the command can stop and restart the dashboard. Password input is hidden. The command waits for all unfinished runs, including paused runs and parked writes, to resolve. Finish or resolve them in Relay, or use Ctrl+C to leave the release pending. Relay checks the empty run set again when accepting the quit command and holds admission during shutdown.

After the dashboard stops, the command holds Relay’s lifetime lock through deployment. It merges the approved staging head in GitHub, publishes generated release notes at the merge commit, and opens or reuses the main-to-staging sync PR. It verifies the fetched tag before checking it out, installing dependencies, rebuilding, and restarting the dashboard.

The command prints the private startup log path, then checks the new listener’s signed-out state. The local smoke probe verifies that the production checkout’s detached HEAD still matches the verified tag. It then runs inside that checkout with its own installed dependencies, staging both shipped Fast Duo file sets in temporary directories and rendering the Relay sign-in route in full headless Chromium. The tag is the update check for this build. The probe uses a fresh browser context and local reads, with no sign-in submission, Duo enrollment, or workflow start. Sign back in once the command prints the passing smoke verdict and reports readiness.

If publishing fails after the command stops the idle dashboard, the dashboard can remain stopped even if GitHub never merged the promotion. If a step fails after GitHub merges the promotion, inspect the failed step and rerun the same PR number while that merge remains the main tip. The command reuses a published tag and any open sync PR.

A failed startup or smoke probe exits non-zero and stops the dashboard process group started by the release. Once shutdown is confirmed, the command checks out the previous published release tag, reinstalls dependencies, and rebuilds the dashboard. GitHub `main` stays at the new merge and the dashboard stays stopped. If there is no previous published tag, the checkout stays at the attempted tag with the dashboard stopped. The command reports when it cannot confirm rollback. Inspect the private startup log before retrying.
