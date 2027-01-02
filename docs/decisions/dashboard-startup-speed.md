# Dashboard startup speed

The dashboard starts almost instantly. Backend ready within 3 s of a current-schema clean restart
is an interim gate. Keep reducing startup time after that gate is met.

A startup proof leaves the path to ready only when another proof still covers its risk before the
first operator action:

- The exact-image startup receipt replaces a repeated inspection only for the same image, build,
  schema and operation versions. A changed image, a different build or an unreadable receipt runs
  the full inspection.
- The evidence-schema inspection is skipped only when the receipt carries an evidence-plan claim
  for the same descriptor set. The claim fingerprints its own inputs: the schema version and the
  rows of the run, write-intent, result, gate, delegation, checkpoint and upgrade-journal tables.
  The quit-time receipt carries the claim only when the quit image's inputs match that
  fingerprint. Any other change to those inputs leaves the claim out, and the next start runs the
  inspection.
- Startup crash recovery skips the browser-closure probe and the recovery open only when the
  receipt-proved image holds no claimed run, no unclaimed queued run enqueued on an earlier local
  day, no held lease and no parked run with an `attempting` save. A parked run with a parked save
  can still skip recovery. After admission, an unproved crash park leaves the save blocked
  with one warning linked to the run. A failed inspection stops recovery before that warning. Every browser root must be recorded closed without native custody. Each
  browser root is still probed at its own launch, and a launch refuses a root that is not recorded
  closed.
- Upgrades, backups, restore and shutdown keep their full inspections and closure probes.

Record each proof that moves in the pull request that moves it, with the proof that still covers it.
