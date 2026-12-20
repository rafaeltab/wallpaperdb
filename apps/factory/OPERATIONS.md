# Factory host operations

## Host prerequisites

1. Enable systemd lingering for the service user, so its user manager keeps running after logout. The supervising operator owns host policy.
2. Keep the active release's pinned Node installation, private configuration and user unit until recovery is verified. The [installer](scripts/install.ts) records the Node path, so moving that installation breaks the release.
3. Keep the WallpaperDB project's auto-add workflow adding every repository issue and PR. Factory reads issue metadata through project membership.

## T3 MCP credential

Factory stores its T3 MCP and observer sessions in `mcp/session` and `observer/session` below `FACTORY_STATE`. Include them in stopped-state backups. Never publish them in logs or issues.

If `/health` returns 503 with a `t3Mcp` entry, Factory can't authenticate to T3. Check T3 at `FACTORY_T3_MCP_ENDPOINT`. The entry clears after the next authenticated call.

Set `FACTORY_T3_MCP_AUTHORIZATION_FILE` only when Factory can't issue its own session, for example after T3 changes its OAuth flow. Factory never renews that header.

## T3 runtime

A T3 update that deletes the `FACTORY_T3_BINARY` binary stops Factory until you change or remove the override.

If `/health` returns 503 with a `t3Runtime` entry, Factory can't use T3. The entry gives the reason and path. Restore the runtime or fix the override. Factory recovers on its own once the runtime works.

## Execution settings

Change the provider, model, effort, mode and permission level in the Settings panel. Saved settings apply to new jobs, planner runs and recovery runs. Existing jobs and their retries keep the settings they started with. To change an existing job's permissions, start a separate execution.

Supervised permission levels, such as approval-required, can leave unattended work waiting for a human.

### Startup permissions

Settings shows whether Factory's GitHub, Git and T3 credentials have the access it needs. Factory reads the [token of the `gh` login](src/composition/github-login.ts) once at startup. A confirmed denial blocks automatic work. **Could not verify** means the provider gave no evidence.

To fix a denial:

1. Correct the credential or repository access.
2. Restart Factory so it checks again.

## Upgrade and recovery

To upgrade:

1. Stop all writers. The service lock does not stop direct development launches, so keep those away from the service state.
2. Back up the whole state directory, including database journals and private sessions.
3. Keep the previous release, unit and private configuration.
4. If the old release needed `FACTORY_T3_BINARY`, remove it from the private configuration.
5. Check the new release against a copy of the state with the `--migrate-only` mode of the [entry point](src/main.ts). Never start a full factory on copied production state. It can contact live workers even with admissions paused.
6. Activate the release and check `/health` and the service journal.
7. Replan issues that still show work selected before the action-plan cutover.

To roll back:

1. Use a release that can read the current state.
2. Never delete records or fields to make an older release start.
3. Restore an older backup only after the supervising operator reconciles every external effect since that backup. Otherwise the restore can drop claims for work that still exists.

Legacy JSON files left after the SQLite migration are historical originals, not a backup. Never restore them over SQLite state.

### Manual recovery

Exhausted reconciliation attempts, failed migrations and dependency cycles show as manual recovery on the board. `FACTORY_AGENT_RECONCILIATION_LIMIT` sets the attempt budget per job.

To reset reconciliation after fixing the cause:

1. GET `/api/v2/reconciliation-resets/{issue}` on the private factory origin. A `404` means there is nothing to reset.
2. POST the returned JSON unchanged to the same URL with `Content-Type: application/json`.
3. A `204` confirms the reset. On a `409`, check that your fix still applies, then start again from step 1.

A cancelled job can't be reset. During any recovery, keep every job generation's threads, worktrees and branches.

### Branch trials

To trial a branch against live state:

1. Stop the main service completely. The trial must hold its service lock.
2. Back up the stopped state. Keep the pinned installation, unit and private configuration.
3. Check the returning release against a copy of the state with `--migrate-only`.
4. Run the trial.
5. At handback, stop the trial and restart the unchanged pinned service on the newest state.
6. Check retained claims and launches. Never restore a pre-trial backup over work the trial created.

## Provider limits

A job shows `provider-limited` when T3 reports a usage limit. Factory sends it nothing until someone resumes it. The job keeps its slot. Any of these resumes it:

- T3's automatic resume after the limit resets.
- A message to the thread in T3.
- Retry, question Resume or a fresh restart on the board.

## Operator-attested recovery

Factory retires a planner launch that T3 rejected with error `-32602`. A launch recorded as uncertain before Factory recognised that rejection stays uncertain. To retire it:

1. Stop the service.
2. Back up the state.
3. Run the [entry point](src/main.ts) with `--reconcile-planner-rejection` and the arguments it parses.

## Rebase comparisons

Unexpected feature bases, omitted prerequisites and replaced recovery workers need manual recovery. Keep the original worktree, PR identities, stage records and review evidence. Don't change the retained base to make a response pass. New rebase actions follow the [managed rebase policy](docs/adr/0013-publish-managed-rebases-without-waiting-for-ci.md).

## Monitoring

1. Provision the [factory alert rules](../../infra/grafana/provisioning/alerting/factory.yaml) in the real monitoring installation.
2. Check its notification routing. Don't send real notifications unless authorized.
3. If the factory is deliberately unmonitored, disable the missing-signal alert there. Missing data looks the same as a lost process.
