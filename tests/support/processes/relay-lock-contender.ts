import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withBrokerLock } from "../../../scripts/dev/relay.js";

const [directory, root, rounds] = [process.argv[2], process.argv[3], Number(process.argv[4])];
if (directory === undefined || root === undefined || !Number.isInteger(rounds)) throw new Error("fixture-arguments-required");
const pause = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
while (!existsSync(join(root, "go"))) pause(2);
for (let round = 0; round < rounds; round += 1) withBrokerLock(directory, () => {
  // A second holder fails the exclusive create, and an unserialized increment loses a count.
  const inside = join(root, "inside");
  closeSync(openSync(inside, "wx"));
  const counter = join(root, "counter");
  const count = Number(readFileSync(counter, "utf8"));
  pause(2);
  writeFileSync(counter, String(count + 1));
  rmSync(inside);
});
