# Deploying and operating OpsPulse

## Single-node prototype (recommended)
On a host with Node.js 24+ and a persistent writable volume, copy the source files or clone your Git repository. There is no build or dependency installation. Copy .env.example to .env and configure:

```dotenv
HOST=0.0.0.0
PORT=8080
DB_PATH=./data/opspulse.db
DEMO_MODE=false
EMBED_WORKER=true
OPERATOR_TOKEN=REPLACE_WITH_A_LONG_RANDOM_SECRET
DEVICE_TOKEN=REPLACE_WITH_A_DIFFERENT_LONG_RANDOM_SECRET
NOTIFICATION_WEBHOOK=
```

Generate each secret separately with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Do not commit .env or the database. Place behind a TLS-enabled reverse proxy. The operator browser uses HTTP Basic (username `ops`, password OPERATOR_TOKEN); devices use Authorization: Bearer DEVICE_TOKEN. Register devices and rules via the dashboard in production; no demo fleet is automatically seeded. The optional webhook URL should be controlled by the operator and should accept JSON POSTs with an Idempotency-Key header. Omit it to use the local notification inbox.

Run `npm start` under a durable service supervisor. Configure a restart policy, persistent disk, and draining SIGTERM on deploy. Set a proxy read timeout of at least 60s and disable buffering for /api/stream. Preserve the original Host and HTTPS connection; only set TRUST_PROXY=true if you explicitly control and sanitize forwarding headers. Do not run multiple instances on different ephemeral disks.

## Optional container deployment
Docker is optional for a cloud host, **not required on your laptop**.

```sh
docker build -t opspulse:1.0 .
docker run --rm -p 127.0.0.1:8080:8080 -v opspulse-data:/app/data opspulse:1.0
```

This example is an authenticated-free local demo bound to localhost. For a remote installation use `compose.yml` and .env values above (set DB_PATH=/app/data/opspulse.db):

```sh
docker compose up -d --build
docker compose logs -f
```

Compose requires distinct credentials and defaults to DEMO_MODE=false. The host port is bound to loopback; terminate HTTPS at the reverse proxy. The container starts as an unprivileged user and the named volume persists data. Confirm volume ownership on your hosting platform. Use a persistent disk for SQLite, not an ephemeral/serverless filesystem. Cost/availability of persistent volumes depends on provider; verify before provisioning. No cloud deployment has been made by packaging this source.

## Optional standalone worker
Set EMBED_WORKER=false and run `npm start` for the HTTP service and `npm run worker` in another supervised process with the same DB_PATH and notification settings, **on the same machine/disk**. Worker and server processes independently open SQLite WAL. If the worker stops, HTTP ingestion still accepts up to MAX_BACKLOG; /readyz returns 503 after ten seconds of stale heartbeat. Keep /healthz as a liveness check and use /readyz for readiness/alerts. When the worker restarts it resumes pending jobs.

## Operational signals

| Signal | How to inspect | Example alert |
|---|---|---|
| HTTP/database live | GET /healthz | non-200 |
| Worker heartbeat | GET /readyz; dashboard | stale > 10s |
| Queue depth and age | /healthz and System health | queue near capacity or oldest pending > 60s |
| Events / duplicates / rejected | System health | sudden rejected or duplicate surge |
| Dead-letter records | Events/Notifications tab | count > 0, review error then Retry |
| Notification failures | Notifications tab, JSON logs | repeated attempts / DEAD state |
| Disk capacity | Host disk metrics + database size | >80%; investigate history retention |
| Request failures | Structured stdout JSON | rising 5xx / 429 rates |
| Stream reconnect | Browser status and proxy logs | recurrent operator disconnections |

Capture stdout using your host's log collector; export metrics for dashboards and alerting. Use a platform health monitor, service restart alerts, and a dedicated notification provider before real client use. Webhook success means accepted HTTP response, not proof a person read the notification.

## Backups, upgrades and scale

- For a small demo, shut down server and worker cleanly and copy the complete data directory. For live operation use SQLite backup tooling rather than copying only the active main file without its WAL. Restore onto a test host and verify /healthz, events and incident states.
- Secure secrets, apply host patching, enforce TLS, rate limits/connection limits, per-device authentication, RBAC and audit history before real customer exposure.
- SQLite is deliberately single-host. Do not place it on a shared network filesystem or use separate replicas without coordination. To scale migrate to PostgreSQL, enforce the unique event and active-incident constraints, move worker claims to row-level locking (e.g. SKIP LOCKED), use transactional outbox/broker with consumer idempotency, and distribute SSE via pub/sub. Scale ingestion and workers independently. Partition by tenant/device, add archiving/TTL policies, and benchmark sustained ingestion, latency, and notification retries. Durable backups and disaster recovery must be agreed with the client.
