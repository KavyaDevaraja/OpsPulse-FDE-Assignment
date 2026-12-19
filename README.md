# OpsPulse — Real-time operations platform

Working prototype for the Appscrip Forward Deployed Engineer assignment. Monitor distributed devices, ingest and replay telemetry, define monitoring rules, operate an incident queue, and investigate failures in a single dashboard.

**Requirements:** Node.js 24 or newer and a web browser. No npm dependencies, Docker, external database, Redis, cloud account, or API key required to run locally. The supplied package uses Node's built-in HTTP, SQLite and test runner modules. A `node_modules` folder is intentionally unnecessary. SQLite creates a compact local database in `data/`.

## Quick start — Windows PowerShell

1. Extract this ZIP into a new folder (not inside another project's directory).
2. In VS Code, choose **File → Open Folder → OpsPulse**.
3. Open Terminal → New Terminal and run:

```powershell
node -v
npm.cmd start
```

4. Open **http://localhost:8080**. If port 8080 is occupied, run `$env:PORT="8081"; npm.cmd start`, then open http://localhost:8081.
5. Click **Start simulation** on the Overview. Four demo devices generate telemetry every three seconds.

Use `npm.cmd` on Windows if PowerShell blocks `npm.ps1`. No installation or policy change is needed. To stop the program press Ctrl+C. Your database is preserved.

On macOS/Linux use `npm start`. Alternatively execute `node src/server.mjs` directly (uses default configuration or exported environment variables). To optionally configure settings copy `.env.example` to `.env`; npm scripts load it automatically.

## Demo / evaluator walkthrough

| Scenario | Action | Expected evidence |
|---|---|---|
| Live normal telemetry | Click Start simulation | Online fleet, event counts and live stream change without refreshing |
| Threshold / type rules | Simulator → High temp or Fault on a device | Open incident, associated event payload, delivered notification |
| Create custom rule | Monitoring rules → Create rule, choose type / threshold / scope | Enabled rule appears and is evaluated on subsequent events |
| Group repeated events | Click High temp twice for same device | One active incident per rule/device; match count increases |
| Incident handling | Incidents → Inspect → Acknowledge → Resolve | States and timestamps recorded |
| Duplicate delivery | Simulator → Replay duplicate | Duplicate counter increases; no new event or incident |
| Offline / reconnect | Start generation; Disconnect a device for 35+ seconds; Reconnect | Offline alert, buffer grows, reversed batch replayed; latest reading stays current |
| Burst | Simulator → Burst 100 | 100 distinct events accepted, queue drains gradually |
| Invalid payload | Use API example below | HTTP 400; rejected request count increases |
| Worker failure | Run automated tests (see below) | Event remains pending after simulated rollback; incident transaction does not partially commit |
| Server restart | Stop server after events, run npm.cmd start again | Data, rules, incidents and pending queues persist; restart demo manually |
| UI interruption | Stop backend while browser is open; restart it | Last-known snapshot shown, reconnect banner, automatic resynchronization |
| Notifications | Open Notifications | Local delivery inbox, status, attempts and errors |

Built-in simulator controls are available only with DEMO_MODE=true. They are intentionally simple and use the same ingestion domain code as real HTTP requests. For a full independent device/process demonstration use the separate simulator below.

### Standalone device simulator

In another terminal (keep server running), run:

```powershell
npm.cmd run simulate -- --device sensor-01 --disconnect-after 10 --offline 35 --duration 70
```

It sends events every two seconds, simulates network loss after ten seconds, buffers for 35 seconds, and then replays batches in reverse order. Periodically the simulator replays an identical ID. It persists unsent events to `data/simulator-sensor-01.json` before sending; a failed request leaves them buffered. It exits after 70 seconds when duration is specified; otherwise it continues until Ctrl+C. For a clean demo of this device, stop the browser simulator first. Use `--url http://localhost:8081` if using a custom port. Avoid multiple simulator processes with the same spool path. Register a device in the dashboard before targeting a new ID. On production deployments supply DEVICE_TOKEN in the environment.

### Tests and syntax verification

```powershell
npm.cmd run check
npm.cmd test
```

The automated suite covers valid ingestion and incident lifecycle, conflicting/duplicate IDs, delayed events, batch validation, repeated incident matches, worker retry/rollback and restart, dead letters, offline episodes, queue backpressure, notification failure/recovery, rules, shared database claims, HTTP/SSE integration, and authorization.

## Architecture and deployment

- [Architecture diagram](docs/architecture.svg)
- [Architecture notes and trade-offs](docs/ARCHITECTURE.md)
- [Deployment, monitoring and scaling](docs/DEPLOYMENT.md)
- [API definition (OpenAPI 3.1)](docs/openapi.json)
- [Demo and failure test checklist](docs/DEMO.md)

## API examples (Windows PowerShell)

```powershell
$base = "http://localhost:8080"
$event = @{
  id = [guid]::NewGuid().ToString()
  deviceId = "sensor-01"
  timestamp = [DateTime]::UtcNow.ToString("o") -replace '(\.\d{3})\d+Z$', '$1Z'
  type = "temperature"
  payload = @{ temperature = 88; unit = "C" }
} | ConvertTo-Json -Depth 4
Invoke-RestMethod -Method Post -Uri "$base/api/events" -ContentType "application/json" -Body $event
# same ID and payload: accepted=0, duplicates=1
Invoke-RestMethod -Method Post -Uri "$base/api/events" -ContentType "application/json" -Body $event
Invoke-RestMethod -Uri "$base/healthz"
Invoke-RestMethod -Uri "$base/readyz"
# malformed event: expected HTTP 400
Invoke-RestMethod -Method Post -Uri "$base/api/events" -ContentType "application/json" -Body '{"type":"temperature"}'
```

### Repository layout

```
src/        HTTP server, persistence, ingestion domain, worker, demo/simulator
public/     Responsive browser dashboard (HTML, CSS, JavaScript)
test/       Node test runner suite
docs/       Architecture, API contract, demo and deployment notes
Dockerfile  Optional production container
compose.yml Optional single-host container configuration
.github/    Continuous integration workflow
```

## Safety / data retention

Local defaults bind to 127.0.0.1 and enable demo access without credentials. **Never expose the unauthenticated local demo to the public internet.** For remote use configure distinct operator and device tokens, set DEMO_MODE=false and terminate HTTPS at a reverse proxy. The current database is intended for a bounded prototype; monitor growth and archive data rather than deleting the live database indiscriminately. Stop the simulator when finished to avoid accumulating events. No external notification service is contacted unless a webhook is explicitly configured.

The prototype is deployable as a single Node service. It has not been certified as a production-grade multi-tenant fleet platform. See architecture notes for known limits.
