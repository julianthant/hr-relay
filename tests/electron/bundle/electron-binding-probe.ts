// Prints the workspace a bundled process is bound to, without starting a backend.
import "./fixture-binding.js";
import { applicationDataWorkspace } from "../../../src/backend/app/config/runtime-isolation.js";

process.stdout.write(applicationDataWorkspace());
