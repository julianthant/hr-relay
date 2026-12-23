import { setTimeout as sleep } from "node:timers/promises";
import { app, net } from "electron";
import { confirmQuit, countActiveRuns, noticePage, openDashboardWindow } from "./dashboard-window.ts";

const RETRY_MS = 200;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+$/u;
const origin = app.commandLine.getSwitchValue("relay-window");
let credential: string | undefined;
let asking = false;

function refuse(message: string): void {
  process.stderr.write(`[window] ${message}\n`);
  app.exit(1);
}

async function dashboardAnswers(): Promise<void> {
  for (;;) {
    const answered = await net.fetch(origin).then(response => response.ok, () => false);
    if (answered) return;
    await sleep(RETRY_MS);
  }
}

async function open(): Promise<void> {
  await app.whenReady();
  // Electron installs its own signal handlers during startup and replaces earlier ones, so a stop from the launcher would ask the quit question.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => { app.exit(0); });
  const window = openDashboardWindow({ show: true, origin: () => origin, onCredential: value => { credential = value; } });
  const quit = async () => {
    if (asking) return;
    asking = true;
    try { if (await confirmQuit(window, await countActiveRuns(window, origin, credential))) app.exit(0); }
    finally { asking = false; }
  };
  const ask = (event: Electron.Event) => {
    event.preventDefault();
    void quit();
  };
  window.on("close", ask);
  app.on("before-quit", ask);
  await window.loadURL(noticePage("Relay is starting", "This takes a few seconds."));
  await dashboardAnswers();
  await window.loadURL(origin);
}

app.setName("Relay Development");
if (app.isPackaged || !LOOPBACK.test(origin) || !app.commandLine.hasSwitch("user-data-dir")) refuse("Start this window with npm run app.");
else if (!app.requestSingleInstanceLock()) refuse("A window of this copy is still open. Close it, then run npm run app again.");
else open().catch((error: unknown) => { refuse(error instanceof Error ? error.message : String(error)); });
