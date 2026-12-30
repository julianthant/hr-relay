# Running Relay on Windows

For production, use a clean worktree at `%USERPROFILE%\Projects\hr-relay-production`
with HEAD detached at a release tag reachable from `origin/main`.

On Windows, build the production dashboard with `npm run web:build`; `relay.cmd` runs under plain Node and rebuilds the backend bundle in a short-lived child after it takes its per-profile lock, so a second start never rebuilds under a running app. In Command Prompt, set
`RELAY_NODE` to the full path of your portable Node 26.14.0 or later `node.exe`, then run `relay.cmd` or `relay.cmd start` from the
checkout. The default is `tools\node\node.exe` inside the checkout. Relay opens its local dashboard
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
