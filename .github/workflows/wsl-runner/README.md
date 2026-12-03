# WSL Actions runners

On upstream task pushes, the pool runs unit shards and integration shards above the midpoint.
The `wslSuites` list in [checks.yml](../checks.yml) controls the split. The feasibility plan
currently selects only hosted architecture shards.

## Provision the pool

1. In repository Actions settings, require workflow approval for all external contributors.
   Review workflow changes before approving a fork run. Leave fork workflows that target
   self-hosted runners unapproved.
2. On the WSL host, install Git, `flock`, `lsof`, the Node version in `.node-version`, the runner's
   system dependencies including ICU, and the Playwright Chromium system libraries. Verify the
   GitHub Actions Linux runner archive against the published checksum and install it at
   `/opt/relay-actions/actions-runner.tar.gz`.
3. Install `relay-actions-runner` as a root-owned executable in `/usr/local/libexec/` and
   `relay-actions-runner@.service` in `/etc/systemd/system/`. Create locked system users and groups
   `relay-actions-1` through `relay-actions-4` with no login shell. The service gives each slot
   its own work directory and home, `umask 0022`, and one job per registration. It mounts an
   empty directory over the WSLg X11 socket path so `lsof` can stat it inside the private `/tmp`.
4. Set `/etc/relay-actions-operator` to the Linux account whose authenticated `gh` can administer
   repository runners. The operator file and `/var/lib/relay-actions` must be root-owned, and
   `/var/lib/relay-actions` must have mode `0755`.
5. Reload systemd, then enable and start `relay-actions-runner@{1,2}.service`. Confirm both
   runners are online with labels `self-hosted`, `linux`, and `wsl` before setting the repository
   variable `RELAY_WSL_RUNNERS` to `true`.

## Change capacity or take the pool offline

Keep slots 3 and 4 disabled. Three or four simultaneous jobs breached `windows_floor_gb`.
Two slots also breached it before applying the service's 3 GiB `MemoryHigh` threshold. The soft
threshold lets Linux reclaim the runner's file cache under load. To change capacity, adjust the
enabled services and measure Windows available memory under load. To change workers per job,
update both Ubuntu test steps in [checks.yml](../checks.yml) and the service CPU quota.

If the pool goes offline or a run drops Windows available memory below `windows_floor_gb`, set
`RELAY_WSL_RUNNERS` to `false`, cancel affected runs, and use the next task push. Stop the services
when the host is under memory pressure. To remove the pool, keep the variable off, drain and
disable the four services, and remove their registrations in GitHub Actions settings. Then remove
the service, helper, operator file, slot data, and dedicated accounts.
