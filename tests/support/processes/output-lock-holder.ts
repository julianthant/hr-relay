import { withOutputLock } from "../../../scripts/build/output-lock.js";

// Holds the output folder's build lock from another process: prints "locked" once held, releases on the first stdin line.
const [outdir] = process.argv.slice(2);
if (outdir === undefined) throw new Error("output-lock-holder-outdir-required");
await withOutputLock(outdir, () => new Promise<void>(resolve => {
  process.stdin.once("data", () => { resolve(); });
  process.stdout.write("locked\n");
}));
process.stdin.destroy();
