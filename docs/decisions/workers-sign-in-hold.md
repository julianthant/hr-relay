# Worker sign-in hold

A member that fails Duo or sign-in closes only its own worker. Other members continue on workers
that are still running. Relay starts no replacement worker for that slot and sends no new Duo push.
When no worker is left for the workflow, Relay cancels the remaining queued members that were
admitted before the failure, and the Queue says why.

Each replacement worker opens its own sign-in and sends another Duo push. One unattended push that
stalls would otherwise become a push for every remaining member, and only the operator can approve
a push. A run the operator starts after the failure still gets one fresh worker and one Duo push.

Cancelled members make no UCPath or Kuali write. Relay leaves claimed runs, paused runs and runs
with a parked or attempting write untouched.
[Execution and sessions](../reference/execution-and-sessions.md#worker-sign-in-hold).
