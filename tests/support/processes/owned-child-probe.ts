import { fileURLToPath } from "node:url";

export const probePath = fileURLToPath(import.meta.url);

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "ignore") process.on("SIGTERM", () => process.stdout.write("ignored"));
  if (mode === "fail") process.on("SIGTERM", () => process.exit(23));
  if (mode !== "silent") process.stdout.write("ready");
  setInterval(() => {}, 1000);
}
