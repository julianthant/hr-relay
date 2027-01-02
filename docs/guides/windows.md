# Running Relay on Windows

Start Relay from a Windows checkout for sample data, development, staging, or an operator release.

## Prepare a development checkout

Use Git for Windows and Node.js 26.14.0 or later with npm on your PATH. The Windows profile and
seeded launchers that install dependencies use the npm bundled alongside the running Node
executable. Run `npm ci` from your checkout. The dashboard command prepares the Windows observer
policy before starting.

Use your Windows account's existing local application data folder. The launchers require an
absolute, canonical `LOCALAPPDATA` on a local drive. If it is missing or refused, open a normal
terminal under the intended account and check the setting there. Keep the original data folder.
Quote paths when changing directories. For example, in Command Prompt use
`cd /d "%USERPROFILE%\Projects\Relay café"`. Keep paths and arguments separate when calling the
launch scripts.

## Start with sample data

From a non-production checkout, start the dashboard and open the printed loopback URL.

```cmd
npm run dashboard -- --seeded
```

The seeded dashboard uses fictitious data, a temporary store and its own ports. It needs no
credentials, Duo approval or live connection. Add `--scenario signed-out` to inspect the signed-out
screen without enrolling. Press Ctrl+C and wait for shutdown to finish. A clean stop removes the
temporary store. If shutdown reports incomplete closure, preserve the files and output.

## Start development or staging

1. Stop the copy you want to refresh. From a different Relay checkout, run
   `npm run profile -- development` or `npm run profile -- staging`. The command fetches the
   matching origin branch, records it in a detached worktree and installs dependencies there.
   For fresh synthetic work, omit `--source-person` and keep existing state folders intact.
2. Enter the worktree printed by the command. The default development worktree is
   `%USERPROFILE%\Projects\hr-relay-dev` and the default staging worktree is
   `%USERPROFILE%\Projects\hr-relay-staging`. Run `npm run dashboard` and open the printed
   URL. The current branch or the branch recorded for the detached worktree selects the runtime.
   The dashboard command refuses a `--profile` argument.
3. Press Ctrl+C in the dashboard terminal and wait for the stop to finish before refreshing the copy.

| Copy | Data folder | Backend / frontend ports |
| --- | --- | --- |
| Development | `%LOCALAPPDATA%\Relay-development` | 3940 / 5176 |
| Staging | `%LOCALAPPDATA%\Relay-staging` | 3941 / 5175 |

You can also start `npm run backend` and then `npm run web` in separate terminals in the same
checkout. For CLI commands, explicitly select the intended copy. Bare CLI commands default to
production. See [CLI profile](running-locally.md#cli-profile).

## Verify copy sign-in with synthetic state

Use the seeded signed-out scenario for a screen check. For headless launcher proof, use the
[synthetic Windows tests](../../tests/scripts/profiles/headless-copy-signin.windows-native.integration.test.ts)
with their temporary state and stand-in processes. The headless launcher is a harness API for
the installed Development copy or an explicitly named, matching registered branch. A harness
that opens a browser needs the checkout's full Playwright Chromium install. Stop the target
copy before launching. The launcher checks for a ready, enrolled copy before opening Chromium
headlessly and restricts page traffic to the copy's loopback origin. An empty copy is refused.
Keep real profiles, credentials and Duo out of the synthetic proof. The operator owns any
approved university setup and phone approval.
See [Open a copy for verification](../../scripts/profiles/README.md#open-a-copy-for-verification).

## Start an operator release

For production, use a clean worktree at `%USERPROFILE%\Projects\hr-relay-production`
with HEAD detached at a release tag reachable from `origin/main`.

Install dependencies and build the dashboard with `npm run web:build`. The checkout launcher
uses plain Node and rebuilds the backend bundle in a short-lived child after taking its
per-profile lock. A second start reuses the running app. The backend's internal `--prod`
flag selects the built dashboard bundle. Runtime selection follows `RELAY_RUNTIME_PROFILE`,
which defaults to production. Start an operator release in a terminal without a copy override.

In Command Prompt, use `set "RELAY_NODE=<full path to node.exe>"` if you need to select a portable
Node 26.14.0 or later executable. The default is `tools\node\node.exe` inside the checkout.
Run `relay.cmd` or `relay.cmd start` from the checkout. Relay opens its local dashboard
in a dedicated Edge app window. Keep the launcher console open; use `relay.cmd stop` in a second
console to wait for active work and stop the backend. You can then close the Edge window.
Running `relay.cmd` again reopens the existing app window. Failed commands print a public error
and keep the command window open until you press a key.

The launcher stores its private stop capability and Edge profile under `%LOCALAPPDATA%\Relay\launcher`.
Wait for shutdown to finish the backup. Check the original launcher console for backup warnings
even when the stop command prints `Relay stopped.` If you see `Backup not made. A file is busy.` or Relay
cannot verify that the profile is closed, close programs using its files and start Relay again to retry.
Live export, restore, schema upgrades, layout migration and account deletion remain unavailable.
Use fresh state for schema trials and preserve existing folders.

`relay.cmd` is the checkout launcher for managed Windows devices and uses Microsoft Edge.

## Windows Setup build proof

On Windows x64, `npm run app:package:win` stages the runtime and builds one per-user NSIS
installer in `dist/windows-package/`. Setup installs Relay in `%LOCALAPPDATA%\Programs\Relay`.
The workspace stays in `%LOCALAPPDATA%\Relay`.

The unsigned Setup is for CI only. Keep using `relay.cmd` on managed devices until release
signing and a target-device installation have been verified. See the
[Windows launcher decision](../decisions/windows-local-launcher.md) and the
[runtime build notes](../reference/guards-and-tests.md).
