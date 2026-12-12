import { buildRelay } from "../../../scripts/build/backend.js";

const [outdir, port] = process.argv.slice(2);
if (outdir === undefined || port === undefined) throw new Error("relay-build-arguments-required");
const id = await buildRelay({ lockPort: Number(port), outdir, write: line => { process.stdout.write(`${line}\n`); } });
process.stdout.write(`published ${id}\n`);
