import { MacUpdateLaunchSchema, runMacInstaller } from "./mac-installer.js";

try { await runMacInstaller(MacUpdateLaunchSchema.parse(JSON.parse(process.argv[2]))); }
catch (error) { process.stderr.write(`Mac update failed: ${String(error)}\n`); process.exitCode = 1; }
