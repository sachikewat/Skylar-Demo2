# BLE Mobile Asset and Workflow Anomaly Analytics

Enterprise AIoT platform for tracking mobile warehouse assets (carts, totes, containers) using Bluetooth Low Energy (BLE) beacons and receiver gateways, with route-sequence anomaly detection, dwell/dispatch ETA prediction, congestion analytics, and strict Demo/Live dataset isolation.

## 1. Architecture Overview

- **Frontend**: React 19, TypeScript, Tailwind CSS v4, WebSocket live updates (`/ws`).
- **Backend**: Node.js, Express, TypeScript (`server.ts`), WebSocket server (`ws`), MQTT client (`mqtt`).
- **Database**: SQLite (`better-sqlite3` persisted at `data/ble_analytics.db`) with 21 normalized tables, foreign keys, indexes, and strict `data_mode` (`DEMO` | `LIVE`) isolation.
- **Analytics Engine (`src/server/analytics.ts`)**:
  - **Shared Processing Pipeline**: Both Demo Simulator and Live Hardware Ingestion pass through `processObservation()`.
  - **Zone Probability Inference**: RSSI softmax across online gateways in a 15s window with explicit uncertainty flagging when signals overlap (< 3.5 dB) or gateways are offline.
  - **P0 Route Anomaly Detection**: Hybrid Markov transition model (`markov-seq-v1.2`) + deterministic workflow rules (`rules-v1.0`) outputting a documented 0–100 uncalibrated index.
  - **P0 Dwell & Dispatch ETA**: Empirical dwell regression baseline (`eta-baseline-v1.1`) with uncertainty intervals and explicit baseline labeling when < 20 cycles exist.
  - **P1 Congestion & Utilization (Modular)**: Arrival/departure rate forecasts (`congestion-queue-v0.9`) labeled as simulated/experimental.

## 2. Local Setup & Docker Execution

### Option A: Run Locally with Docker Compose (Recommended)

1. *(Optional)* Copy `.env.example` to `.env` and customize secrets (`JWT_SECRET`, `CREDENTIALS_SECRET`, `LIVE_INGEST_API_KEY`):
   ```bash
   cp .env.example .env
   ```
   > **Note:** `docker-compose.yml` provides safe local fallback defaults, so `docker compose up --build` works even before creating `.env`.
2. Build and start the full-stack container (serves the prebuilt React frontend, Express API, WebSockets, and SQLite persistence via a named Docker volume at `/app/data`):
   ```bash
   docker compose up --build
   ```
3. Open `http://localhost:3000` (health check available at `http://localhost:3000/api/health`).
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
3. Run development server (port `3000`):
   ```bash
   npm run dev
   ```
4. Build production bundle and run in production mode:
   ```bash
   npm run build
   NODE_ENV=production npm start
   ```

## 3. Deployment on Render.com

This repository includes both a production `Dockerfile` and a `render.yaml` Blueprint ready for Render.com.

### Option A: Blueprint Deploy (`render.yaml`)

1. Push this repository to GitHub.
2. In the [Render Dashboard](https://dashboard.render.com/), click **New + → Blueprint** and connect the GitHub repository.
3. Render automatically provisions the Docker Web Service using `Dockerfile`, sets `/api/health` as the health check path, generates `JWT_SECRET` and `CREDENTIALS_SECRET`, and attaches a 1 GB persistent disk at `/app/data` for `ble_analytics.db`.
4. *(Optional)* Set `APP_URL` (your `https://<service>.onrender.com` URL) and `LIVE_INGEST_API_KEY` in the Render Environment tab.

### Option B: Manual Docker Web Service on Render

1. In the Render Dashboard, click **New + → Web Service** and connect your GitHub repository.
2. Select **Environment: Docker** (Render will use `./Dockerfile` automatically).
3. Configure **Health Check Path**: `/api/health`.
4. Add environment variables from `.env.example`:
   - `NODE_ENV=production`
   - `JWT_SECRET` *(generate a strong random secret)*
   - `CREDENTIALS_SECRET` *(generate a strong 32+ character secret)*
   - `APP_URL` *(your Render service URL)*
   - `LIVE_INGEST_API_KEY` *(optional, for securing `/api/live/ingest` and `/ws/ingest`)*
   > Render injects `PORT` automatically and routes HTTP and WebSocket (`/ws`, `/ws/ingest`) traffic on that port; `server.ts` binds to `0.0.0.0:${PORT}`.
5. *(Recommended for persistent SQLite storage across redeploys)* Under **Disks**, mount a Persistent Disk at `/app/data` (available on paid Render plans; on the free tier without a disk, SQLite initializes fresh in `/app/data` on startup).

## 4. Demo Mode Operating Instructions

1. Ensure the top-bar mode selector is set to **DEMO** (default).
2. Use the **Demo Control Panel** at the top of the workspace:
   - Click **Start Simulation** to begin streaming simulated BLE packets (`DEMO DATA`).
   - Adjust speed (`0.5x`, `1x`, `2x`, `5x`), Active Assets (`1–5`), Active Gateways (`1–3`), or Auto-Generate Anomalies (`ON/OFF`).
   - Select any of the 8 scenarios (`Normal Workflow`, `Unexpected Return`, `Extended Dwell`, `Unexpected Detour`, `Gateway Disconnection`, `Multiple Asset Congestion`, `Low Beacon Battery`, `Irregular Movement`) and click **Inject Now** or **Replay**.
   - Click **Reset Demo** to restore the initial seeded `DEMO` assets, gateways, and zones without affecting `LIVE` records.

## 5. Live Hardware Connection Instructions

1. Switch the top-bar mode selector to **LIVE** and confirm the mode isolation dialog.
2. If no physical hardware is connected, the application displays `NOT CONNECTED` and never fabricates simulated observations.
3. Configure gateways in **Gateway Management**:
   - **MQTT**: Provide broker URL (`mqtt://host:1883`), topic (`ble/gateways/+/observations`), and encrypted credentials, then click **Test** and **Connect**.
   - **HTTP/REST**: Push JSON observations to `POST /api/live/ingest` (with optional `x-api-key` matching `LIVE_INGEST_API_KEY`), or configure a pull endpoint.
   - **WebSocket**: Stream JSON packets directly to `ws://<host>:3000/ws/ingest`.
   - **Vendor SDK**: Adapter interface available; requires vendor-specific driver/credentials.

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

## 6. Key API Endpoints

- `GET /api/health` — Service health check.
- `GET /api/auth/session` / `POST /api/auth/login` — JWT session & RBAC authentication.
- `POST /api/live/ingest` — Physical gateway HTTP/REST BLE ingestion (`LIVE` mode).
- `GET /api/overview?mode=DEMO|LIVE` — Dashboard KPIs, charts, alerts, and recent activity.
- `GET/POST/PUT/DELETE /api/assets` — Asset registry CRUD and detail endpoint `/api/assets/:assetId`.
- `GET/POST/PUT/DELETE /api/zones` — Zone rules and gateway mapping.
- `GET/POST/PUT/DELETE /api/gateways` + `POST /api/gateways/:id/{test,connect,disconnect}` — Gateway lifecycle.
- `GET/POST/PUT /api/beacons` — Beacon registry & telemetry history.
- `GET /api/anomalies` + `POST /api/anomalies/:uid/action` — Anomaly detection & operator audit actions.
- `GET /api/eta`, `GET /api/congestion`, `GET /api/workflows` — Predictive & workflow endpoints.
- `GET /api/events`, `GET /api/explorer`, `GET /api/reports/:reportType` — Audit stream, raw explorer, and reports.
- `POST /api/simulator/{start,pause,resume,stop,reset,replay,inject}` — Demo simulator controls.

## 7. Default RBAC Accounts

- `admin` / `admin123` (Administrator)
- `manager` / `manager123` (Warehouse Manager)
- `operator` / `operator123` (Operator)
- `analyst` / `analyst123` (Analyst)
- `viewer` / `viewer123` (Viewer)
