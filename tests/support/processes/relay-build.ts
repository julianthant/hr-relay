import { buildRelay } from "../../../scripts/build/backend.js";

// One shared-bundle build in its own process, on a test profile port; prints each build line and the generation it published.
const [outdir, port] = process.argv.slice(2);
if (outdir === undefined || port === undefined) throw new Error("relay-build-arguments-required");
const id = await buildRelay({ lockPort: Number(port), outdir, write: line => { process.stdout.write(`${line}\n`); } });
process.stdout.write(`published ${id}\n`);
