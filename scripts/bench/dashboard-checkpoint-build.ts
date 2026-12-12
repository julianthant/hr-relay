import { z } from "zod";
import { isDirectExecution } from "../test/scope-files.js";
import { checkpointServe } from "./dashboard-checkpoint-launch.js";

export const CHECKPOINT_BUILD_ENTRY = "scripts/bench/dashboard-checkpoint-build.ts";

if (isDirectExecution(import.meta.url)) {
  const [shape, pin] = z.tuple([z.enum(["bundle", "tsx"]), z.coerce.number().int().positive()]).parse(process.argv.slice(2));
  process.stdout.write(`\n${JSON.stringify(await checkpointServe(shape, "private", pin))}\n`);
}
