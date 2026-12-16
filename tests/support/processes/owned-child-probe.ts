const mode = process.argv[2];
if (mode === "stall") process.on("SIGTERM", () => {});
if (mode === "clean") process.on("SIGTERM", () => process.exit(0));
if (mode === "fail") process.on("SIGTERM", () => process.exit(23));
if (mode !== "silent") process.stdout.write("ready");
setInterval(() => {}, 1000);
