// The Electron test's sidecar entry, bundled in place of relay-backend: the workspace binding first, then the real backend entry.
import "./fixture-binding.js";

await import("../../../scripts/dev/relay-backend.js");
