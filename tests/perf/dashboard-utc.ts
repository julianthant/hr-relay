process.env.TZ = "UTC";
if (Intl.DateTimeFormat().resolvedOptions().timeZone !== "UTC") throw new Error("dashboard-benchmark-requires-utc");
