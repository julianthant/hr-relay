import { onTerminalStop } from "../../src/backend/app/host/closed-terminal.js";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { z } from "zod";
import { defineSeededLaunch } from "../../src/models/config/define-runtime-isolation.js";
import { runDevDashboard } from "./dashboard.js";

const SeededServeArgumentsSchema = z.tuple([z.string().min(1), z.string().min(1), z.enum(["development", "staging"]),
  z.enum(["window", "interactive"]).optional()]);

const [bundle, binding, profile, surface] = SeededServeArgumentsSchema.parse(process.argv.slice(2));
const signals = new EventEmitter();
const done = runDevDashboard({
  seeded: defineSeededLaunch(JSON.parse(binding)),
  profile, signals,
  ...(surface === "interactive" ? { interactive: true } : { ...(surface === undefined ? {} : { window: true }),
    webArgs: [join(process.cwd(), "node_modules/vite/bin/vite.js"), "preview",
      "--config", "vite.dashboard.config.ts", "--outDir", bundle] }),
});
const stop = (): void => { signals.emit("SIGTERM"); };
process.on("message", stop);
process.once("disconnect", stop);
const dispose = onTerminalStop(stop);
try { process.exitCode = await done; }
finally { dispose(); }
if (process.connected) process.disconnect?.();
