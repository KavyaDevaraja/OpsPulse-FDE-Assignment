# Demonstration and failure verification

## Suggested recording (4–6 minutes)
1. Start Node service; show dashboard and seeded device fleet.
2. Start generation from Overview; show live updates and event payloads.
3. Create custom temperature rule; produce high-temperature event. Inspect incident and acknowledge/resolve it; show notification inbox.
4. Replay duplicate and show duplicate counter, then send a 100-event burst and observe queue draining.
5. Disconnect a simulator device, wait 30+ seconds, inspect offline incident, reconnect and show buffered replay. Explain original timestamps vs receipt timestamp.
6. Stop/restart service: demonstrate retained records and automatic dashboard reconnection.
7. Run automated tests; open architecture diagram; explain choices, limitations and deployment.

## Manual failure experiments

**Separate worker stop/restart:** In PowerShell set `$env:EMBED_WORKER="false"` before starting the server. In a second terminal run `npm.cmd run worker`. Stop only the worker and use the simulator burst. Events remain PENDING and /readyz becomes 503 after ten seconds. Restart worker to drain queue; return to embedded mode later with `Remove-Item Env:EMBED_WORKER`.

**Notification outage:** Stop both processes. Set `$env:NOTIFICATION_WEBHOOK="http://127.0.0.1:1/unreachable"` and start server. Create a new incident on a device/rule without an existing active incident. See PENDING notifications and attempts; after retries exhausted the row becomes DEAD. Remove the webhook variable and restart; click Retry in Notifications. Local delivery succeeds.

**Queue backpressure:** Use separate worker mode with worker stopped, and set `$env:MAX_BACKLOG="150"`. Submit a 100-event burst; next burst returns an error/429, preserving all-or-nothing request acceptance. Restart worker. The standalone simulator retains rejected or unacknowledged events and retries the same IDs. Restore the normal MAX_BACKLOG afterwards.

**Malformed/unknown events:** Use the PowerShell examples in README. A non-json content type is 415, malformed JSON or invalid event 400, unknown device 404, conflicting duplicate 409.

**Standalone replay:** Stop browser generation. Run the simulator in its own terminal; observe buffering logs, offline status and replay. If server stops unexpectedly the spool remains on disk. Re-run against the same device to replay.

Do not submit unverified claims as measured benchmarks. The included tests exercise deterministic failures and recovery; production load, uptime and real notification service behavior require additional validation.
