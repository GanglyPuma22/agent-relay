# Hub run admission

`rules.host_run_capacity` is an optional map from a physical host label to a positive integer. The example configuration leaves it disabled. Each key must match a configured host. Environments on the same machine use the same `nodes.<node>.physical_host` label. An unlabeled environment uses its node name. Review the grouping before enabling a cap.

The coordinator counts queued, claimed and running Hub jobs at the destination across all its harnesses and environments. This includes rows created before activation and preflight checks while they are active. The job row itself holds the reservation. An immediate SQLite transaction makes the count and insert atomic across connections to the same database. An enabled host that is already over its cap drains naturally. The number measures admitted Hub jobs and is separate from the worker's parallelism and the fleet's observed CPU, memory, GPU, local sessions and historical inventory.

Explicit and router-selected submissions and replies to finished runs use the same admission check. If the chosen destination is full, the API returns `429 host_capacity` without creating a run, consuming a routing decision or trying another destination. Check, claim, start, progress, heartbeat and approval operations continue. A genuine `--check` request may enter a full host and still follows ordinary permissions and requester limits. A reply creates a new job and needs a slot even when its parent was a check. A queued or running job can therefore delay a later submission even after a preflight succeeded.

Quota fallback keeps its existing rules for permissions, model, profile, repository and online status. A quota-selected destination must pass admission. If it is full, the coordinator stops at that destination and adds no job. If a terminal quota or model error would normally create a replacement, the replacement also needs a slot. A full destination leaves the original failure and its notification in place, with the capacity reason in its route note. Same-host replacements can use the slot released by their own job in the same transaction. Explicit `--no-fallback` keeps its existing behavior.

Queued and claimed cancellation releases immediately. Running cancellation releases on the terminal report. A lapsed claim can return to the queue without releasing its slot. A stale running job holds its slot until the worker reports a terminal state. Resolve stuck jobs using the existing Hub lifecycle. Avoid expiring a reservation independently of the run because the process may still be active. Failed preflights and other terminal states release automatically.

Submitting with the same routing decision can start only one run. If a response is lost, the existing decision error identifies the run that already started. A submission with a `request_id` can be repeated safely: it answers with the run it already started, and `hub d` always sends one. Submissions without either still have no dispatch idempotency: check the run list before replaying an unconfirmed one. Runs dropped by `rules.queue_expiry_hours` stop holding a slot, and `hub runs relaunch` needs a free one. A model-gate call may happen before the coordinator knows the final quota destination, and can complete after another submission fills that host.

Restarting against the same SQLite database preserves reservations. Review active jobs before switching databases, removing or relabeling nodes, or running coordinators with different configurations. The cap depends on a shared, current run table and consistent host grouping. For rollback on a supporting binary, remove the cap entry and reload configuration. Remove this config block before reverting to a binary that predates it. No schema migration is required.

## Automatic routing

Set `router.load_guard: true` to require current machine metrics and a slot under
`rules.host_run_capacity` before the router automatically selects a target.
This is off by default. Give each intended automatic target's physical host a
capacity entry. The guard requires an online target heartbeat, a quota pool below
its near threshold and authenticated sampler readings under five seconds old.
It checks for CPU below 85%, at least 2 GiB free memory and at least 10 GiB
free on the sampled system drive (`C:` on Windows and `/` on Linux or macOS).
For a Linux environment sharing a Windows host, both environments need a usable
sample. Their memory readings are independent checks. The run cap counts all
environments sharing the physical host.

The classifier still picks the target using the same task-fit and confidence
rules. The router asks for a choice when that pick fails the guard. Admission
rechecks the selected target and requests a choice if quota would change its
destination. A hold found at submission returns `409 route_needs_choice` and
leaves the decision unused. Explicit destinations and preflight checks keep the
usual admission rules. The guard uses existing CPU, memory and storage telemetry.

The guarded router also requires session states from the selected environment and its physical Windows host. It adds the active Claude and Codex sessions that are not Hub's, across fresh environments on this host, to the Hub jobs there, and checks the sum against the same configured ceiling. A session that belongs to a Hub job counts once, as that job. Idle sessions and historical inventory never consume a slot. Missing optional sibling signals can undercount the total.
