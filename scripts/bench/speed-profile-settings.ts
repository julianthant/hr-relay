import { inBenchWorkspace } from "./bench-workspace.js";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { z } from "zod";
import { disposableProfileWorkspace } from "../../src/backend/app/config/runtime-isolation.js";
import { refuseBenchKeychainWrites } from "./profile-clone.js";
import { bindSeededWorkspace, isSeededStoreWorkspace } from "./seeded-store-binding.js";
import { benchmark } from "./settings-editor.js";

const [workspace] = z.tuple([z.string()]).parse(process.argv.slice(2));
if (dirname(workspace) !== realpathSync(tmpdir()) || workspace !== realpathSync(workspace)) throw new Error("speed-profile-private-store-required");
if (isSeededStoreWorkspace(workspace)) await bindSeededWorkspace(workspace);
else if (workspace !== disposableProfileWorkspace || !basename(workspace).startsWith("relay-bench-run-")) throw new Error("speed-profile-clone-required");
await refuseBenchKeychainWrites();
const result = await inBenchWorkspace(workspace, () => benchmark("development", 20, workspace));
process.stdout.write(JSON.stringify(result.samples.map(sample => sample.buildCpuMs)));
