# BLE Mobile Asset and Workflow Anomaly Analytics

Enterprise AIoT platform for tracking mobile warehouse assets (carts, totes, containers) using Bluetooth Low Energy (BLE) beacons and receiver gateways, with route-sequence anomaly detection, dwell/dispatch ETA prediction, congestion analytics, and strict Demo/Live dataset isolation.

## 1. Architecture Overview

- **Frontend**: React 19, TypeScript, Tailwind CSS v4, authenticated WebSocket live updates (`/ws?token=<jwt>`).
- **Backend**: Node.js, Express, TypeScript (`server.ts`), WebSocket server (`ws`), MQTT client (`mqtt`).
- **Database**: SQLite (`better-sqlite3` persisted at `${DATA_DIR}/ble_analytics.db`, defaulting to `./data/ble_analytics.db` locally and `/app/data/ble_analytics.db` in Docker/Render) with 21 normalized tables, foreign keys, indexes, and strict `data_mode` (`DEMO` | `LIVE`) isolation.
- **Analytics Engine (`src/server/analytics.ts`)**:
  - **Shared Processing Pipeline**: Both Demo Simulator and Live Hardware Ingestion pass through `processObservation()`.
  - **Zone Probability Inference**: RSSI softmax across online gateways in a 15s window with explicit uncertainty flagging when signals overlap (< 3.5 dB) or gateways are offline.
  - **P0 Route Anomaly Detection**: Hybrid Markov transition model (`markov-seq-v1.2`) + deterministic workflow rules (`rules-v1.0`) outputting a documented 0–100 uncalibrated index.
  - **P0 Dwell & Dispatch ETA**: Empirical dwell regression baseline (`eta-baseline-v1.1`) with uncertainty intervals and explicit baseline labeling when < 20 cycles exist.
  - **P1 Congestion & Utilization (Modular)**: Arrival/departure rate forecasts (`congestion-queue-v0.9`) labeled as simulated/experimental.

## 2. Environment Secrets & Admin Provisioning

Production startup (`NODE_ENV=production`) validates and enforces strong cryptographic configuration:

- `JWT_SECRET` **(required in production)**: Strong random secret (32+ chars, high entropy) for signing dashboard and WebSocket JWTs.
- `CREDENTIALS_SECRET` **(required in production)**: Strong random secret (32+ chars, high entropy) for AES-256-GCM encryption of gateway credentials. Keep this value unchanged across deploys so existing encrypted gateway credentials remain decryptable.
- `LIVE_INGEST_API_KEY` **(required for all live ingestion)**: Mandatory API key required by `/api/live/*` HTTP endpoints and `/ws/ingest` WebSocket streams.
- `DATA_DIR`: Directory where `ble_analytics.db` is stored (defaults to `./data`; set to `/app/data` in Docker/Render).
- `BOOTSTRAP_ADMIN_USERNAME`, `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD`, `BOOTSTRAP_ADMIN_FULL_NAME`: Optional one-time administrator provisioning variables used only when no active `Administrator` exists. Passwords must be at least 8 characters and cannot match legacy default passwords.

> **Security Note:** Legacy accounts with known default passwords (`admin123`, `manager123`, `operator123`, `analyst123`, `viewer123`) are automatically deactivated (`is_active = 0`) while preserving database history and user-changed accounts.

## 3. Local Setup & Docker Execution

### Option A: Run Locally with Docker Compose (Recommended)

1. Copy `.env.example` to `.env` and populate strong secrets (`JWT_SECRET`, `CREDENTIALS_SECRET`, `LIVE_INGEST_API_KEY`, and initial `BOOTSTRAP_ADMIN_*` if provisioning a new admin):
   ```bash
   cp .env.example .env
   ```
   Example secret generation:
   ```bash
   openssl rand -hex 32
   ```
2. Build and start the full-stack container (serves the prebuilt React frontend, Express API, authenticated WebSockets, and SQLite persistence via a named Docker volume at `/app/data`):
   ```bash
   docker compose up --build
   ```
3. Open `http://localhost:3001` (health check available at `http://localhost:3001/api/health`).
4. Stop containers while keeping SQLite data:
   ```bash
   docker compose down
   ```

### Option B: Run Locally with Node.js (v22+)

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables (copy `.env.example` to `.env`):
   ```bash
   cp .env.example .env
   ```
3. Run development server (port `3001`):
   ```bash
   npm run dev
   ```
4. Build production bundle and run in production mode (requires `JWT_SECRET`, `CREDENTIALS_SECRET`, and `LIVE_INGEST_API_KEY` in `.env` or environment):
   ```bash
   npm run build
   NODE_ENV=production npm start
   ```

## 4. Deployment on Render.com

This repository includes both a production `Dockerfile` and a `render.yaml` Blueprint ready for Render.com.

### Option A: Blueprint Deploy (`render.yaml`)

1. Push this repository to GitHub.
2. In the [Render Dashboard](https://dashboard.render.com/), click **New + → Blueprint** and connect the GitHub repository.
3. Render automatically provisions the Docker Web Service using `Dockerfile`, sets `/api/health` as the health check path, generates `JWT_SECRET` and `CREDENTIALS_SECRET`, sets `DATA_DIR=/app/data`, and attaches a 1 GB persistent disk at `/app/data` for `ble_analytics.db`.
4. Set `LIVE_INGEST_API_KEY` (strong random value), `APP_URL` (`https://<service>.onrender.com`), and, if bootstrapping a fresh administrator account, `BOOTSTRAP_ADMIN_*` variables in the Render Environment tab.

### Option B: Manual Docker Web Service on Render

1. In the Render Dashboard, click **New + → Web Service** and connect your GitHub repository.
2. Select **Environment: Docker** (Render will use `./Dockerfile` automatically).
3. Configure **Health Check Path**: `/api/health`.
4. Mount a Persistent Disk at `/app/data` (recommended so `ble_analytics.db` persists across deploys and restarts).
5. Add environment variables from `.env.example`:
   - `NODE_ENV=production`
   - `DATA_DIR=/app/data`
   - `JWT_SECRET` *(32+ character strong random secret)*
   - `CREDENTIALS_SECRET` *(32+ character strong random secret — never rotate without migrating encrypted gateway credentials)*
   - `LIVE_INGEST_API_KEY` *(strong random key for `/api/live/*` and `/ws/ingest`)*
   - `APP_URL` *(your Render service URL)*
   - `BOOTSTRAP_ADMIN_USERNAME`, `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` *(optional, used once if no active Administrator exists)*
   > Render injects `PORT` automatically and routes HTTP and WebSocket (`/ws`, `/ws/ingest`) traffic on that port; `server.ts` binds to `0.0.0.0:${PORT}`.

## 5. Demo Mode Operating Instructions

1. Ensure the top-bar mode selector is set to **DEMO** (default).
2. Use the **Demo Control Panel** at the top of the workspace:
   - Click **Start Simulation** to begin streaming simulated BLE packets (`DEMO DATA`).
   - Adjust speed (`0.5x`, `1x`, `2x`, `5x`), Active Assets (`1–5`), Active Gateways (`1–3`), or Auto-Generate Anomalies (`ON/OFF`).
   - Select any of the 8 scenarios (`Normal Workflow`, `Unexpected Return`, `Extended Dwell`, `Unexpected Detour`, `Gateway Disconnection`, `Multiple Asset Congestion`, `Low Beacon Battery`, `Irregular Movement`) and click **Inject Now** or **Replay**.
   - Click **Reset Demo** to restore the initial seeded `DEMO` assets, gateways, and zones without affecting `LIVE` records.

## 6. Live Hardware Connection Instructions

1. Switch the top-bar mode selector to **LIVE** and confirm the mode isolation dialog.
2. Register each physical gateway in **Gateway Management** (and set `ignore = 0`). Unknown or ignored gateways are rejected.
3. Configure ingestion authentication:
   - Include `x-api-key: <LIVE_INGEST_API_KEY>` (or `Authorization: Bearer <LIVE_INGEST_API_KEY>`) on all live ingestion requests.
   - If the registered gateway has stored `auth_type` / `auth_credentials_enc` (`basic`, `bearer`, or `api_key`), include the matching gateway credentials (e.g., `x-gateway-auth` / `Authorization` / `x-gateway-api-key`) on ingestion.
4. Choose a transport:
   - **MQTT**: Provide broker URL (`mqtt://host:1883`), topic (`ble/gateways/+/observations`), and encrypted credentials, then click **Test** and **Connect**.
   - **HTTP/REST**: Push JSON observations to `POST /api/live/ingest` (or `/api/live/gao/ingest` / `/api/live/gao/ingest/:gatewayId`) with `x-api-key` matching `LIVE_INGEST_API_KEY`.
   - **WebSocket**: Connect to `ws://<host>:3001/ws/ingest` with `x-api-key` header (or `?api_key=<LIVE_INGEST_API_KEY>`) and optional `?gateway_id=<registered_gateway_id>`.
   - **External Gateway Polling**: Polls configured external gateway telemetry APIs (`https://gateway.apertureventurestudio.com/api/v1/gateway/ble/telemetry/latest`).

### Standard BLE Observation Payload

```json
{
  "beacon_id": "BLE-001",
  "gateway_id": "GW-RECEIVING",
  "ts_utc": "2026-11-16T10:30:00Z",
  "rssi_dbm": -62,
  "accel_x": 0.12,
  "accel_y": 0.35,
  "accel_z": 9.78,
  "battery": 87
}
```

## 7. Key API Endpoints

- `GET /api/health` — Service health check.
- `GET /api/auth/session` / `POST /api/auth/login` — JWT session & RBAC authentication.
- `POST /api/live/ingest` — Authenticated physical gateway HTTP/REST BLE ingestion (`LIVE` mode).
- `POST /api/live/gao/ingest` / `POST /api/live/gao/ingest/:gatewayId` — Authenticated GAO gateway ingestion (`LIVE` mode).
- `GET /api/overview?mode=DEMO|LIVE` — Dashboard KPIs, charts, alerts, and recent activity.
- `GET/POST/PUT/DELETE /api/assets` — Asset registry CRUD and detail endpoint `/api/assets/:assetId`.
- `GET/POST/PUT/DELETE /api/zones` — Zone rules and gateway mapping.
- `GET/POST/PUT/DELETE /api/gateways` + `POST /api/gateways/:id/{test,connect,disconnect}` — Gateway lifecycle.
- `GET/POST/PUT /api/beacons` — Beacon registry & telemetry history.
- `GET /api/anomalies` + `POST /api/anomalies/:uid/action` — Anomaly detection & operator audit actions.
- `GET /api/eta`, `GET /api/congestion`, `GET /api/workflows` — Predictive & workflow endpoints.
- `GET /api/events`, `GET /api/explorer`, `GET /api/reports/:reportType` — Audit stream, raw explorer, and reports.
- `POST /api/simulator/{start,pause,resume,stop,reset,replay,inject}` — Demo simulator controls.

## PostgreSQL on Render

Set `DATABASE_URL` to the database's Internal Database URL when the web service and database
are in the same Render region. Set stable, independent `JWT_SECRET` and `CREDENTIALS_SECRET`
values in the service's environment. Reuse the original encryption secret if the backup
contains encrypted gateway credentials. Local installations continue to use SQLite when
`DATABASE_URL` is unset.

To migrate an existing installation, keep the original SQLite backup and import it into an
empty PostgreSQL database before starting the web service on PostgreSQL. Use the correctly
configured secrets and a reachable PostgreSQL URL. Run:

```sh
node src/server/migrateSqliteToPostgres.ts /path/to/ble_analytics.db
```

Use a SQLite backup created with SQLite's backup feature or copied after a clean shutdown.
The importer preserves primary keys and password hashes, verifies row counts, and refuses
to overwrite a database that already contains app records. Keep the backup until an
existing account signs in and the Live movement and ETA counts match after a restart.

## Live validation and decision API

Use **Anomalies & AI → Forecast Performance** to review Live quality and close independently labelled sessions after importing the observations. Closeout uses the first and last observation timestamps. Select **By entire session** or **By physical asset** for strict group holdouts. A single group produces no test set. The quality panel shows matches from the preceding 30 seconds, and audits alerts up to 60 seconds after each label within the observed session. Packet gaps are estimates from up to 5,000 recent eligible packets, and do not measure RF packet loss.

Authenticated operators can query `GET /api/v1/live/assets/:assetId/decisions` with an optional `destination` query parameter naming an active Live zone. The v1 JSON response includes `asset_id`, `zone_probs`, `zone_confidence`, `route_likelihood`, `eta_seconds`, `eta_interval`, `delay_risk`, `eta_conditional`, `congestion_risk`, `utilization_score`, `suggested_route`, and per-function `model_version`. Missing inputs produce null estimates or an empty zone distribution. The ETA interval describes the estimate when calculated. A conditional ETA depends on the cart still being in its last accepted zone. Route recommendations require a confident origin and configured feasible segments.

For field validation, record hardware locations, tag-to-cart assignments, network and power connections, reference sensing and consent where needed, and dated observation logs. Export real telemetry and document the build, hardware setup, independent labels, tested scenarios, and measured results. Use **Demo 2 Intelligence** for independent floor counts, confirmed tasks, measured route segments, and paired trials.
