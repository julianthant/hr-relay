import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startRelay } from "../../../scripts/dev/relay.js";

const [directory, root, port] = [process.argv[2], process.argv[3], Number(process.argv[4])];
if (directory === undefined || root === undefined || !Number.isInteger(port)) throw new Error("fixture-arguments-required");
// Holds the launcher bind and its published broker, then stalls until the test kills it.
await startRelay({ directory, lockPort: port, openWindow: async () => undefined, write: () => undefined,
  prepare: () => { writeFileSync(join(root, "acquired"), "acquired"); return new Promise(() => undefined); } });
