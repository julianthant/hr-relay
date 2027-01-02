# The desktop app

How the Electron shell runs the same dashboard as a desktop app.

The dashboard runs in a normal browser tab, and it also runs as a desktop app. The Electron shell
in [`electron/main.ts`](../../electron/main.ts) does little. It starts the backend and opens one
window.

## Start and stop

![The backend build writes each build to its own folder, which never changes afterwards. The Electron shell starts that build as a backend sidecar on Node 26. The sidecar reports its local address and the shell opens one sandboxed window that loads the dashboard. On quit the shell sends a stop request and waits for the sidecar's stop receipt.](../images/desktop-app.svg)

1. `npm run build:backend` writes the backend to its own folder under `dist/backend`. A build is
   never changed after it is written.
2. The shell starts that build as a sidecar process on Node 26.
3. The sidecar reports its `127.0.0.1` address, and the shell opens one sandboxed window that loads
   the dashboard from it.
4. On quit, the shell sends a stop request and waits for the sidecar's stop receipt.
5. If the last quit missed its backup, the window says that Relay is saving it before the dashboard opens.

- The backend needs Node 26, which is newer than the Node inside Electron, so it runs beside the
  shell as a separate process.
- The [Windows Setup proof](../guides/windows.md#windows-setup-build-proof) installs Relay for the current user.
  The Windows shell starts `node/node.exe` from the app resources. It passes
  `LOCALAPPDATA` to the backend so it can open `%LOCALAPPDATA%\Relay`. The window keeps its
  data, session and backend log in the `electron` folder there. Relay needs an existing folder
  on a local drive and refuses a `--user-data-dir` override. If a program file is missing,
  startup stops. The [Windows launcher](../guides/windows.md) still opens the dashboard in Edge.
- In the installed Windows app, **Close** minimizes Relay to the taskbar. Runs continue even
  if the tray icon disappears. Select Relay on the taskbar, click its tray icon or start Relay
  again to reopen the same window. To stop Relay, choose **File** → **Quit Relay** in the
  window or **Quit Relay** from the tray menu. If a run is active, choose **Quit** to stop
  after the current step or **Cancel** to keep working.
- On a Mac the window has no separate title bar. The window buttons sit at the top of the
  sidebar, and the empty parts along the top of the window drag it. Collapse the sidebar to hide it
  completely. Move the pointer to the left edge of the window to see it again, or select the
  workflow name above the queue to change workflow.
- The window is sandboxed, with context isolation on and Node integration off. It is the same
  dashboard, loaded from the local backend.
- The shell holds a single-instance lock, so a second launch exits immediately.
- Quitting warns me when a run is in progress. If I go ahead, the shell asks the backend to stop
  and waits for its stop receipt; an active run stops after its current step.
- A running Relay keeps using the build it started from.

## The window during development

`npm run app` opens a staging, development or branch checkout in the same window. It starts the
services that `npm run dashboard` starts, with the same profile and live reload, and adds
[`electron/dev-window.ts`](../../electron/dev-window.ts), which only shows them. Closing the window
asks the same question about a run in progress, then stops the services. Each copy keeps its own
window data, apart from the installed app's. The shell in `electron/main.ts` refuses to start from
a checkout without a selected copy, so a checkout never opens production data.

## Updates on the Mac

Mac releases check GitHub for signed updates in the background on launch and daily. Relay offers
**Restart now** or **Later** while idle. A deferred update installs when I quit the Mac app with
no active runs and Relay can confirm a clean shutdown. Relay restores the previous app if the new
version fails to start. If the installer is interrupted, Relay reports the version on the next
launch. If Relay is running from a disk image or another read-only location, it has to move to a
writable Applications folder first.

To test an update, I launch a test package's executable with `--relay-update-feed=<url>`, where
the URL is a loopback `http` feed ending in `/`, such as `http://127.0.0.1:8123/`. Only packages that
carry the `loopback-update-feed` resource read the switch; release packages keep the GitHub feed.
Relay refuses any other feed and any redirect from it, and the
feed's manifest must still verify against the app's bundled key. Development CI uploads
`mac-update-pair-arm64` for packaging changes: build 1 trusts a key made for that run, and build 2
carries the manifest that key signed.
