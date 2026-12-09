# Dashboard startup speed

The dashboard starts almost instantly. Backend ready within 3 s of a current-schema clean restart
is an interim gate. Keep reducing startup time after that gate is met.

A startup proof leaves the path to ready only when another proof still covers its risk before the
first operator action:

- The exact-image startup receipt replaces a repeated inspection only for the same image, build,
  schema and operation versions. A changed image, a different build or an unreadable receipt runs
  the full inspection.
- Startup crash recovery skips the browser-closure probe and the recovery open only when the
  receipt-proved image holds no claimed run, no unclaimed queued run enqueued on an earlier local
  day and no held lease, and every browser root is recorded closed without native custody. Each
  browser root is still probed at its own launch, and a launch refuses a root that is not recorded
  closed.
- Upgrades, backups, restore and shutdown keep their full inspections and closure probes.

Record each proof that moves in the pull request that moves it, with the proof that still covers it.
