import { basename } from "node:path";
import { withOutputLock } from "../../../scripts/build/output-lock.js";

const [outdir] = process.argv.slice(2);
if (outdir === undefined) throw new Error(`${basename(import.meta.filename, ".ts")}-outdir-required`);
await withOutputLock(outdir, () => new Promise<void>(resolve => {
  process.stdin.once("data", () => { resolve(); });
  process.stdout.write("locked\n");
}));
process.stdin.destroy();
