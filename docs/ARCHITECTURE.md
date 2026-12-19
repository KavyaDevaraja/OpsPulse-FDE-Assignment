# Architecture decisions

## Requirements interpretation
A device is an entity with a stable ID, name, location and configurable connectivity interval. An event has a globally unique ID (assigned by its producer and unchanged during retries), device ID, event timestamp, type and JSON object payload. The simulator stands in for hardware. The platform prioritizes explicit delivery contracts, durable acceptance, inspectable incident creation, and operator usability over adding infrastructure.

![Architecture](architecture.svg)

## Communication and event path
1. Devices register through the operator API; simulators target known IDs. They POST a single event or up to 250 events in an atomic JSON batch. IDs and payload sizes are validated, temperatures constrained, timestamps limited to five minutes in the future. Requests cap at 1 MiB and each payload at 8 KiB.
2. A SQLite IMMEDIATE transaction checks the unique event ID, compares canonicalized content, checks registration/capacity, inserts pending records, and advances the device receipt time/latest reading. HTTP 202 is returned only after commit. Invalid batches roll back in full; identical replays are counted, conflicting content gets 409; a full queue returns 429 with Retry-After. Unknown devices are 404. Clients should retain events until a successful response.
3. The worker polls pending records (250 ms) in receipt order. Each event is rechecked under a write transaction, rules evaluated, incident matches and a notification outbox committed together with processed state. Rollback on exceptions leaves the original event pending. A retry transaction records bounded exponential backoff; exhausted records enter DEAD and can be manually retried. If a process dies before commit SQLite rolls back. If it dies after commit, the event is already processed. There are no external calls in this transaction.
4. An independent async notification loop claims a row with a lease token and 30-second expiry, then sends a JSON webhook (5-second timeout) or records a local delivery. The same notification ID is included as Idempotency-Key. Lease and tries persist across restarts. External calls are at-least-once: a crash after successful delivery but before database commit can cause duplicate delivery, so a receiver should deduplicate. Errors are retried with backoff and dead-lettered after the configured maximum. A worker crash while leased may wait until expiry; repeated worker crashes can consume additional attempts. Incident and event records are not rolled back because of a notification outage.
5. The server sends Server-Sent Events carrying the durable activity revision; the browser fetches a compact snapshot when it changes, plus periodic heartbeat updates for time-dependent status. The snapshot is authoritative after any reconnect, avoiding a need for unbounded replay to the UI. The existing view remains visible during disconnects. Operator writes use normal HTTP APIs. No WebSocket is needed for one-way telemetry.

## Data correctness and temporal semantics
- Device connectivity uses **server-received time** for accepted new events, not device time; a duplicate alone does not advance last seen. A replay means the device is communicating again, even if the reading is old. For strict heartbeat semantics add a signed dedicated heartbeat.
- Latest telemetry is based on greatest event timestamp, independent of receipt or processing order. Equal timestamps retain the first accepted reading. Future-skew tolerance is five minutes. Historical readings are still evaluated; a delayed abnormal reading can create a current incident with its original timestamp visible. There is no sliding-window watermark engine.
- Rules are evaluated with their current enabled configuration at processing time (not as-of device occurrence). THRESHOLD is specifically temperature greater than a chosen Celsius value; EVENT_TYPE matches an exact type; OFFLINE checks elapsed time since last accepted event or registration. Device status uses each device's own offlineAfter setting (independent of configurable per-rule silence duration). Default status and offline rule are both 30 seconds.
- Incident states OPEN → ACKNOWLEDGED → RESOLVED, or OPEN → RESOLVED. A partial unique index enforces at most one active incident per (rule, device). Repeated matches update count and associated events; one notification per new incident. New matching telemetry may open a new incident after resolution. Offline scans do not generate a new incident for the same uninterrupted silence episode after manual resolution. Recovered devices become online but incidents are explicitly resolved by an operator. An unresolved offline incident may cover multiple offline episodes.
- Associated event details preserve event and receipt timestamps. Each processed event generates a log of how many rules matched; rule settings and event payloads allow investigation. System logs are non-sensitive where possible; do not put private data in payloads.
- SQLite WAL, foreign keys, unique IDs and BEGIN IMMEDIATE serialize local write transactions and support readers while writers work. Transactional event/incident/outbox commit eliminates the queue-publish split-brain common to separate DB/queue services. The snapshot consists of short reads, not a fully transactional multi-table snapshot; it may briefly reflect concurrent independent worker commits.

## Failure guarantees and limitations

| Failure | Mechanism | Remaining limit |
|---|---|---|
| Lost acknowledgement / duplicate | Stable event ID, atomic dedup and content check | IDs must remain unique per producer |
| Delayed/out-of-order | Preserve original timestamps, max event time reading | Historical alerts can still surface |
| Device disconnect | Simulator spool, retry with same ID, offline rules | Browser demo spool is in memory; standalone spool survives application restart (not a power-loss guarantee) |
| Accepted but worker fails | Pending record retained, transactional rollback, retries | Poison events need operator review |
| App/worker crash | Disk-backed WAL + polling after restart | Disk loss/corruption requires backup |
| Notification down | Durable leased outbox, retries, independent loop | At-least-once, receiver dedup needed |
| Burst exceeds capacity | Persistent queue, bounded batch size, 429 | No distributed rate limiter; disk still grows with processed history |
| UI connection lost | SSE auto-reconnect + snapshot, visible stale state | Refreshing the entire page while server is down won't retain snapshot |
| Bad payload | Batch validation and request size limits | Schema evolution and device-specific payload validation are future work |

## Stack alternatives and trade-offs
- Node HTTP + native SQLite: zero dependencies and one local process for a laptop with limited disk. A separate worker may be run against the same database on the same host. SQLite serializes writers, so this is a single-host prototype, not a horizontally scaled service.
- React/Vite, Express and an ORM: useful for a larger development team and richer UI components, but not needed for this assignment. The browser uses accessible native controls, responsive CSS, safe escaping, and same-origin fetch/SSE.
- PostgreSQL + transactional outbox + Redis/BullMQ or a managed broker: better for multi-worker/multi-host scaling; more services, operational cost, and a dual-write hazard unless using transactional outbox. Future deployment should migrate persistent event/incident storage first and use a broker or database queue with row-level claims.
- MQTT: strong for large constrained fleets, QoS and persistent sessions. HTTP is easy to demonstrate and test with existing tools; persistent client-generated IDs provide idempotency regardless of protocol. Add a device-authenticated gateway for MQTT later.
- WebSocket: supports bidirectional interaction, but operators only need one-way real-time signals. SSE is simpler and reconnects automatically.

## Evaluation scope
The prototype ships with a functional dashboard, standalone simulator, API, worker, health/readiness endpoints, retry/dead-letter flows, local notification inbox and optional webhook. It does not implement per-device credentials, multi-tenancy, full user roles, advanced rule editing, fleet provisioning, retention jobs, distributed tracing, or production SLAs. Shared tokens are prototype authentication only. Production requires TLS, secure secret management, individual authenticated identities and access audit.
