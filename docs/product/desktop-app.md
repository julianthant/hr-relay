# The desktop app

How the Electron shell runs the same dashboard as a desktop app.

The dashboard runs in a normal browser tab, and it also runs as a desktop app. The Electron shell
in [`electron/main.ts`](../../electron/main.ts) is deliberately thin.

## Start and stop

1. `npm run build:backend` writes the backend to its own folder under `dist/backend`. A build is
   never changed after it is written.
2. The shell starts that build as a sidecar process on Node 26.
3. The sidecar reports its `127.0.0.1` address, and the shell opens one sandboxed window that loads
   the dashboard from it.
4. On quit, the shell sends a stop request and waits for the sidecar's stop receipt.

- The backend needs Node 26, which is newer than the Node inside Electron, so it runs beside the
  shell as a separate process.
- The window is sandboxed, with context isolation on and Node integration off. It is the same
  dashboard, loaded from the local backend.
- A second launch exits at once: the shell holds a single-instance lock.
- Quitting warns me when a run is in progress. If I go ahead, the shell asks the backend to stop
  and waits for its stop receipt; an active run stops after its current step.
- A running Relay keeps using the build it started from.

## Updates on the Mac

Mac releases check GitHub for signed updates in the background on launch and daily. Relay offers
**Restart now** or **Later** while idle. A deferred update installs when I quit the Mac app with
no active runs and Relay can confirm a clean shutdown. Relay restores the previous app if the new
version fails to start. If the installer is interrupted, Relay reports the version on the next
launch. If Relay is running from a disk image or another read-only location, it has to move to a
writable Applications folder first.
