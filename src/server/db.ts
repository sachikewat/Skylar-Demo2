import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { PostgresDatabase } from './postgres.ts';
import { hashPassword, isProductionRuntime, verifyPassword } from './crypto.ts';
import { BATTERY_CRITICAL_PERCENT, BATTERY_LOW_PERCENT, GATEWAY_OFFLINE_DEFAULT_SEC, GATEWAY_STALE_DEFAULT_SEC, WORKFLOW_ANOMALY_DEFAULT_SCORE } from '../lib/telemetryThresholds.ts';
import type { DataMode } from '../types/index.ts';

function resolveDataDir(): { dataDir: string; dbPath: string; existedBeforeBoot: boolean } {
  const configured = process.env.DATA_DIR?.trim();
  const targetDir = configured ? path.resolve(configured) : path.resolve(process.cwd(), 'data');
  const targetDbPath = path.join(targetDir, 'ble_analytics.db');
  const existedBeforeBoot = fs.existsSync(targetDbPath);

  if (process.env.DATABASE_URL?.trim()) {
    return { dataDir: targetDir, dbPath: targetDbPath, existedBeforeBoot };
  }

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
  fs.accessSync(targetDir, fs.constants.R_OK | fs.constants.W_OK);

  if (existedBeforeBoot) {
    const stat = fs.statSync(targetDbPath);
    console.log(`[DB] Preserving existing SQLite database at ${targetDbPath} (${stat.size} bytes)`);
  } else {
    console.log(`[DB] Initializing SQLite database at ${targetDbPath}`);
  }

  return { dataDir: targetDir, dbPath: targetDbPath, existedBeforeBoot };
}

const resolvedStorage = resolveDataDir();
export const DATA_DIR = resolvedStorage.dataDir;
export const DB_PATH = resolvedStorage.dbPath;

function repairCorruptDatabase(dbPath: string): Database.Database {
  const repairedPath = `${dbPath}.repaired`;
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${repairedPath}${suffix}`;
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  const corrupt = new Database(dbPath, { readonly: true });
  const fresh = new Database(repairedPath);
  fresh.pragma('journal_mode = DELETE');
  fresh.pragma('foreign_keys = OFF');

  try {
    const tables = corrupt
      .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL")
      .all() as Array<{ name: string; sql: string }>;

    for (const tbl of tables) {
      fresh.exec(tbl.sql);
    }

    for (const tbl of tables) {
      const cols = (
        fresh.prepare(`PRAGMA table_info("${tbl.name}")`).all() as Array<{ name: string }>
      ).map((c) => `"${c.name}"`);
      if (cols.length === 0) continue;
      const colList = cols.join(', ');
      const placeholders = cols.map(() => '?').join(', ');
      const insertStmt = fresh.prepare(`INSERT OR IGNORE INTO "${tbl.name}" (${colList}) VALUES (${placeholders})`);

      try {
        const rows = corrupt.prepare(`SELECT ${colList} FROM "${tbl.name}"`).raw(true).all() as unknown[][];
        const tx = fresh.transaction((batch: unknown[][]) => {
          for (const row of batch) insertStmt.run(...row);
        });
        tx(rows);
      } catch {
        // Table has corrupt pages (e.g. raw_ble_observations); salvage readable rows by id
        try {
          const maxIdRow = corrupt.prepare(`SELECT MAX(id) as max_id FROM "${tbl.name}"`).get() as { max_id: number | null } | undefined;
          const maxId = maxIdRow?.max_id ?? 0;
          const selectById = corrupt.prepare(`SELECT ${colList} FROM "${tbl.name}" WHERE id = ?`).raw(true);
          const salvaged: unknown[][] = [];
          for (let id = 1; id <= maxId; id += 1) {
            try {
              const row = selectById.get(id) as unknown[] | undefined;
              if (row) salvaged.push(row);
            } catch {
              // Skip unreadable corrupt page row
            }
          }
          if (salvaged.length > 0) {
            const tx = fresh.transaction((batch: unknown[][]) => {
              for (const row of batch) insertStmt.run(...row);
            });
            tx(salvaged);
          }
        } catch {
          // Table unrecoverable; leave empty for clean re-sync
        }
      }
    }

    const indexes = corrupt
      .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL")
      .all() as Array<{ sql: string }>;
    for (const idx of indexes) {
      try {
        fresh.exec(idx.sql);
      } catch {
        // Will be recreated by runMigrations
      }
    }
  } finally {
    try {
      corrupt.close();
    } catch {
      // ignore
    }
    fresh.close();
  }

  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${dbPath}${suffix}`;
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  fs.renameSync(repairedPath, dbPath);
  return new Database(dbPath);
}

function openHealthyDatabase(dbPath: string): Database.Database {
  let conn = new Database(dbPath);
  let healthy = true;
  try {
    const fileSize = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
    const runDeepCheck = process.env.DB_STARTUP_CHECK === 'true' || fileSize < 64 * 1024 * 1024;
    if (runDeepCheck) {
      const check = conn.prepare('PRAGMA quick_check(1)').get() as Record<string, string> | undefined;
      const status = check ? Object.values(check)[0] : 'unknown';
      if (status !== 'ok') healthy = false;
    }
    if (healthy) {
      const hasRaw = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='raw_ble_observations'")
        .get();
      if (hasRaw) {
        conn.prepare('SELECT id FROM raw_ble_observations ORDER BY id DESC LIMIT 1').get();
        conn.prepare('SELECT id FROM raw_ble_observations ORDER BY id ASC LIMIT 1').get();
      }
    }
  } catch {
    healthy = false;
  }

  if (!healthy) {
    console.warn('[DB] Detected malformed SQLite database; running automatic table recovery...');
    try {
      conn.close();
    } catch {
      // ignore
    }
    conn = repairCorruptDatabase(dbPath);
    console.log('[DB] SQLite recovery completed cleanly.');
  }

  return conn;
}

const databaseUrl = process.env.DATABASE_URL?.trim();
export const databaseBackend = databaseUrl ? 'postgres' : 'sqlite';

let dbMutationEpoch = 0;
export function getDbMutationEpoch(): number {
  return dbMutationEpoch;
}
export function bumpDbMutationEpoch(): void {
  dbMutationEpoch += 1;
}
if (databaseUrl) console.log('[DB] Opening PostgreSQL storage');
// The query methods used here share the synchronous SQLite statement interface.
export const db = databaseUrl
  ? new PostgresDatabase(databaseUrl) as unknown as Database.Database
  : openHealthyDatabase(DB_PATH);

db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');
db.pragma('cache_size = -32000');
db.pragma('temp_store = MEMORY');
db.pragma('mmap_size = 268435456');

export function runMigrations() {
  db.exec(`
    -- 1. roles
    CREATE TABLE IF NOT EXISTS roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL,
      permissions_json TEXT NOT NULL
    );

    -- 2. users
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role_id INTEGER NOT NULL REFERENCES roles(id),
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );

    -- 3. zones
    CREATE TABLE IF NOT EXISTS zones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_code TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      zone_type TEXT NOT NULL DEFAULT 'Other',
      expected_dwell_sec INTEGER NOT NULL DEFAULT 180,
      max_dwell_sec INTEGER NOT NULL DEFAULT 360,
      status TEXT NOT NULL DEFAULT 'Active',
      layout_x REAL NOT NULL DEFAULT 10,
      layout_y REAL NOT NULL DEFAULT 10,
      layout_w REAL NOT NULL DEFAULT 28,
      layout_h REAL NOT NULL DEFAULT 80,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      created_at TEXT NOT NULL,
      UNIQUE(zone_code, data_mode)
    );

    -- 4. gateways
    CREATE TABLE IF NOT EXISTS gateways (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gateway_id TEXT NOT NULL,
      name TEXT NOT NULL,
      ip_address TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'MQTT',
      port INTEGER NOT NULL DEFAULT 1883,
      auth_type TEXT NOT NULL DEFAULT 'none',
      auth_credentials_enc TEXT NOT NULL DEFAULT '',
      mqtt_broker TEXT,
      mqtt_topic TEXT,
      http_endpoint TEXT,
      timeout_ms INTEGER NOT NULL DEFAULT 5000,
      refresh_interval_ms INTEGER NOT NULL DEFAULT 2000,
      heartbeat_interval_ms INTEGER NOT NULL DEFAULT 15000,
      assigned_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'Offline',
      last_heartbeat_utc TEXT,
      last_data_utc TEXT,
      obs_per_min REAL NOT NULL DEFAULT 0,
      firmware_version TEXT,
      layout_x REAL NOT NULL DEFAULT 20,
      layout_y REAL NOT NULL DEFAULT 20,
      connection_error TEXT,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      created_at TEXT NOT NULL,
      UNIQUE(gateway_id, data_mode)
    );

    -- 4b. gateway_zones (many-to-many gateway-to-zone mapping)
    CREATE TABLE IF NOT EXISTS gateway_zones (
      gateway_id TEXT NOT NULL,
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (gateway_id, zone_id, data_mode)
    );

    -- 5. beacons
    CREATE TABLE IF NOT EXISTS beacons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      beacon_id TEXT NOT NULL,
      device_model TEXT NOT NULL DEFAULT 'BLE-IMU-Tag v2',
      battery_level INTEGER,
      advertising_interval_ms INTEGER NOT NULL DEFAULT 500,
      imu_available INTEGER NOT NULL DEFAULT 1,
      firmware_supports_adv_config INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'Active',
      last_seen_utc TEXT,
      signal_status TEXT NOT NULL DEFAULT 'No Signal',
      last_rssi REAL,
      last_accel_x REAL,
      last_accel_y REAL,
      last_accel_z REAL,
      last_temp_c REAL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      created_at TEXT NOT NULL,
      UNIQUE(beacon_id, data_mode)
    );

    -- 6. workflows
    CREATE TABLE IF NOT EXISTS workflows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      asset_type TEXT NOT NULL DEFAULT 'All',
      start_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      destination_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      expected_sequence_json TEXT NOT NULL,
      expected_dwell_json TEXT NOT NULL,
      max_duration_sec INTEGER NOT NULL DEFAULT 900,
      sla_threshold_sec INTEGER NOT NULL DEFAULT 720,
      is_active INTEGER NOT NULL DEFAULT 1,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      created_at TEXT NOT NULL
    );

    -- 7. workflow_steps
    CREATE TABLE IF NOT EXISTS workflow_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workflow_id INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
      step_order INTEGER NOT NULL,
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
      expected_dwell_sec INTEGER NOT NULL DEFAULT 180,
      max_dwell_sec INTEGER NOT NULL DEFAULT 360
    );

    -- 8. assets
    CREATE TABLE IF NOT EXISTS assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL,
      name TEXT NOT NULL,
      asset_type TEXT NOT NULL,
      beacon_id TEXT,
      current_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      previous_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      workflow_id INTEGER REFERENCES workflows(id) ON DELETE SET NULL,
      workflow_status TEXT NOT NULL DEFAULT 'Idle',
      battery_level INTEGER,
      zone_confidence REAL NOT NULL DEFAULT 0,
      uncertainty_reason TEXT,
      zone_entered_at_utc TEXT,
      last_seen_utc TEXT,
      last_rssi REAL,
      movement_status TEXT NOT NULL DEFAULT 'Unknown',
      anomaly_status TEXT NOT NULL DEFAULT 'Normal',
      anomaly_score REAL NOT NULL DEFAULT 0,
      is_shared_beacon_allowed INTEGER NOT NULL DEFAULT 0,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      created_at TEXT NOT NULL,
      UNIQUE(asset_id, data_mode)
    );

    -- 9. raw_ble_observations
    CREATE TABLE IF NOT EXISTS raw_ble_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      beacon_id TEXT NOT NULL,
      gateway_id TEXT NOT NULL,
      ts_utc TEXT NOT NULL,
      received_at_utc TEXT NOT NULL,
      rssi_dbm REAL NOT NULL,
      accel_x REAL,
      accel_y REAL,
      accel_z REAL,
      temp_c REAL,
      battery INTEGER,
      payload_json TEXT NOT NULL,
      is_duplicate INTEGER NOT NULL DEFAULT 0,
      is_out_of_order INTEGER NOT NULL DEFAULT 0,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE'))
    );

    -- 10. normalized_events
    CREATE TABLE IF NOT EXISTS normalized_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_uid TEXT NOT NULL,
      asset_id TEXT,
      beacon_id TEXT NOT NULL,
      gateway_id TEXT NOT NULL,
      estimated_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      zone_probabilities_json TEXT NOT NULL,
      zone_confidence REAL NOT NULL,
      previous_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      transition_label TEXT NOT NULL,
      dwell_duration_sec REAL NOT NULL DEFAULT 0,
      ts_utc TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE'))
    );

    -- 11. asset_zone_states
    CREATE TABLE IF NOT EXISTS asset_zone_states (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL,
      current_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      previous_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      entered_at_utc TEXT,
      dwell_sec REAL NOT NULL DEFAULT 0,
      zone_probabilities_json TEXT NOT NULL DEFAULT '{}',
      confidence REAL NOT NULL DEFAULT 0,
      uncertainty_reason TEXT,
      updated_at_utc TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      UNIQUE(asset_id, data_mode)
    );

    -- 12. movement_history
    CREATE TABLE IF NOT EXISTS movement_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL,
      from_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      to_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      transition_ts_utc TEXT NOT NULL,
      dwell_in_prev_sec REAL NOT NULL DEFAULT 0,
      confidence REAL NOT NULL DEFAULT 0,
      is_expected INTEGER NOT NULL DEFAULT 1,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE'))
    );

    -- 13. anomalies
    CREATE TABLE IF NOT EXISTS anomalies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anomaly_uid TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      anomaly_type TEXT NOT NULL,
      category TEXT NOT NULL,
      detection_ts_utc TEXT NOT NULL,
      current_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      expected_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      expected_route_json TEXT NOT NULL,
      actual_route_json TEXT NOT NULL,
      anomaly_score REAL NOT NULL,
      markov_score REAL NOT NULL,
      rules_score REAL NOT NULL,
      severity TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Open',
      model_version TEXT NOT NULL,
      explanation TEXT NOT NULL,
      supporting_obs_json TEXT NOT NULL,
      uncertainty_note TEXT,
      recommended_action TEXT NOT NULL,
      assigned_to_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      resolution_note TEXT,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE'))
    );

    -- 14. eta_predictions
    CREATE TABLE IF NOT EXISTS eta_predictions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL,
      current_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      predicted_dispatch_sec INTEGER NOT NULL,
      interval_low_sec INTEGER NOT NULL,
      interval_high_sec INTEGER NOT NULL,
      estimated_arrival_utc TEXT NOT NULL,
      delay_risk TEXT NOT NULL,
      sla_status TEXT NOT NULL,
      reason TEXT NOT NULL,
      model_version TEXT NOT NULL,
      is_baseline_estimate INTEGER NOT NULL DEFAULT 1,
      feature_snapshot_json TEXT NOT NULL,
      updated_at_utc TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      UNIQUE(asset_id, data_mode)
    );

    -- 15. congestion_predictions
    CREATE TABLE IF NOT EXISTS congestion_predictions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
      occupancy_count INTEGER NOT NULL DEFAULT 0,
      avg_dwell_sec REAL NOT NULL DEFAULT 0,
      arrival_rate_per_hr REAL NOT NULL DEFAULT 0,
      departure_rate_per_hr REAL NOT NULL DEFAULT 0,
      congestion_risk TEXT NOT NULL DEFAULT 'Low',
      forecast_5m_count INTEGER NOT NULL DEFAULT 0,
      forecast_10m_count INTEGER NOT NULL DEFAULT 0,
      contributing_assets_json TEXT NOT NULL DEFAULT '[]',
      is_simulated_forecast INTEGER NOT NULL DEFAULT 1,
      model_version TEXT NOT NULL,
      ts_utc TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE'))
    );

    -- 16. alerts
    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alert_uid TEXT NOT NULL,
      alert_type TEXT NOT NULL,
      severity TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      asset_id TEXT,
      gateway_id TEXT,
      beacon_id TEXT,
      zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'Active',
      assigned_to_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      acknowledged_by TEXT,
      acknowledged_at_utc TEXT,
      cooldown_key TEXT,
      created_at_utc TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE'))
    );

    -- 17. operator_actions
    CREATE TABLE IF NOT EXISTS operator_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      actor_username TEXT NOT NULL,
      comment TEXT,
      metadata_json TEXT,
      created_at_utc TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE'))
    );

    -- 18. integration_configs
    CREATE TABLE IF NOT EXISTS integration_configs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      adapter_type TEXT NOT NULL,
      endpoint_url TEXT NOT NULL,
      auth_method TEXT NOT NULL DEFAULT 'api_key',
      credentials_masked TEXT,
      credentials_secret TEXT,
      status TEXT NOT NULL DEFAULT 'Not Configured',
      data_mapping_json TEXT NOT NULL DEFAULT '{}',
      retry_count INTEGER NOT NULL DEFAULT 3,
      timeout_ms INTEGER NOT NULL DEFAULT 5000,
      last_sync_utc TEXT,
      is_sandbox INTEGER NOT NULL DEFAULT 1,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE'))
    );

    -- 19. model_versions
    CREATE TABLE IF NOT EXISTS model_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      model_name TEXT NOT NULL,
      version TEXT NOT NULL,
      model_type TEXT NOT NULL,
      description TEXT NOT NULL,
      calibration_notes TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Active',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at_utc TEXT NOT NULL,
      UNIQUE(model_name, version)
    );

    -- 20. system_settings
    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      category TEXT NOT NULL,
      updated_at_utc TEXT NOT NULL
    );

    -- 21. audit_logs
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      username TEXT NOT NULL,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT,
      details_json TEXT,
      ip_address TEXT,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      created_at_utc TEXT NOT NULL
    );

    -- 22. gateway_connection_logs
    CREATE TABLE IF NOT EXISTS gateway_connection_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gateway_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      status TEXT NOT NULL,
      message TEXT NOT NULL,
      details_json TEXT,
      latency_ms INTEGER,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      created_at_utc TEXT NOT NULL
    );

    -- 23. gateway_api_config (External Live Gateway REST API integration)
    CREATE TABLE IF NOT EXISTS gateway_api_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      base_url TEXT NOT NULL DEFAULT 'https://gateway.apertureventurestudio.com/api/v1/gateway',
      timeout_ms INTEGER NOT NULL DEFAULT 10000,
      poll_interval_ms INTEGER NOT NULL DEFAULT 5000,
      auto_poll_enabled INTEGER NOT NULL DEFAULT 1,
      auth_type TEXT NOT NULL DEFAULT 'none',
      auth_header_name TEXT NOT NULL DEFAULT 'Authorization',
      auth_credentials_enc TEXT NOT NULL DEFAULT '',
      query_params_json TEXT NOT NULL DEFAULT '{}',
      updated_at_utc TEXT NOT NULL
    );

    -- 24. gateway_api_endpoints (Per-endpoint monitoring status & preserved raw response)
    CREATE TABLE IF NOT EXISTS gateway_api_endpoints (
      endpoint_key TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      path TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'NOT TESTED',
      http_status INTEGER,
      response_time_ms INTEGER,
      records_received INTEGER NOT NULL DEFAULT 0,
      last_success_utc TEXT,
      last_attempt_utc TEXT,
      last_error TEXT,
      raw_response_json TEXT,
      normalized_preview_json TEXT
    );

    -- 25. uhf_rfid_observations (Real UHF RFID telemetry from Gateway API)
    CREATE TABLE IF NOT EXISTS uhf_rfid_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      epc TEXT NOT NULL,
      serialno TEXT NOT NULL,
      antenna INTEGER,
      read_count INTEGER,
      rssi REAL,
      customcode TEXT,
      reader_timestamp TEXT,
      received_at_utc TEXT NOT NULL,
      raw_payload_json TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE'))
    );

    -- 26. markov_transitions (Data-driven transition counts per state pair & provenance)
    CREATE TABLE IF NOT EXISTS markov_transitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_state TEXT NOT NULL CHECK(from_state IN ('Receiving', 'Storage', 'Dispatch', 'Other')),
      to_state TEXT NOT NULL CHECK(to_state IN ('Receiving', 'Storage', 'Dispatch', 'Other')),
      transition_count INTEGER NOT NULL DEFAULT 0,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      dataset_source TEXT NOT NULL CHECK(dataset_source IN ('REAL', 'SIMULATED')),
      updated_at_utc TEXT NOT NULL,
      UNIQUE(from_state, to_state, data_mode, dataset_source)
    );

    -- 27. markov_model_state (Persisted model metadata, learning status & baseline drift snapshot)
    CREATE TABLE IF NOT EXISTS markov_model_state (
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      dataset_source TEXT NOT NULL CHECK(dataset_source IN ('REAL', 'SIMULATED')),
      model_name TEXT NOT NULL DEFAULT 'Data-Driven Markov Route Scorer',
      model_version TEXT NOT NULL DEFAULT 'markov-dd-v2.0',
      learning_status TEXT NOT NULL DEFAULT 'UNINITIALIZED',
      total_transitions INTEGER NOT NULL DEFAULT 0,
      min_required_transitions INTEGER NOT NULL DEFAULT 10,
      alpha REAL NOT NULL DEFAULT 1.0,
      last_trained_utc TEXT,
      last_observation_utc TEXT,
      baseline_matrix_json TEXT,
      drift_score REAL NOT NULL DEFAULT 0,
      drift_status TEXT NOT NULL DEFAULT 'Insufficient Data',
      created_at_utc TEXT NOT NULL,
      updated_at_utc TEXT NOT NULL,
      PRIMARY KEY (data_mode, dataset_source)
    );

    -- 28. ground_truth_sessions (Labelled validation campaigns tagged REAL vs SIMULATED)
    CREATE TABLE IF NOT EXISTS ground_truth_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_name TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      dataset_source TEXT NOT NULL CHECK(dataset_source IN ('REAL', 'SIMULATED')),
      site_name TEXT NOT NULL DEFAULT 'Main Warehouse',
      operator_name TEXT NOT NULL DEFAULT 'system',
      started_at_utc TEXT NOT NULL,
      ended_at_utc TEXT,
      notes TEXT,
      created_at_utc TEXT NOT NULL
    );

    -- 29. ground_truth_observations (Timestamped ground-truth zone & anomaly labels)
    CREATE TABLE IF NOT EXISTS ground_truth_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES ground_truth_sessions(id) ON DELETE CASCADE,
      asset_id TEXT NOT NULL,
      true_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      true_zone_name TEXT NOT NULL,
      previous_zone_name TEXT,
      observed_at_utc TEXT NOT NULL,
      site_name TEXT NOT NULL DEFAULT 'Main Warehouse',
      day_key TEXT NOT NULL,
      is_anomaly INTEGER NOT NULL DEFAULT 0,
      true_anomaly_type TEXT,
      severity TEXT DEFAULT 'Medium',
      notes TEXT
    );

    -- 30. ground_truth_labels (Model vs true outcome records per evaluation)
    CREATE TABLE IF NOT EXISTS ground_truth_labels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES ground_truth_sessions(id) ON DELETE CASCADE,
      evaluation_run_id INTEGER,
      asset_id TEXT NOT NULL,
      predicted_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      true_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      is_correct_zone INTEGER,
      predicted_anomaly INTEGER NOT NULL DEFAULT 0,
      true_anomaly INTEGER NOT NULL DEFAULT 0,
      confidence_score REAL NOT NULL DEFAULT 0,
      confidence_category TEXT NOT NULL DEFAULT 'Needs Check',
      abstained INTEGER NOT NULL DEFAULT 0,
      abstention_reason TEXT,
      model_version TEXT NOT NULL,
      evaluated_at_utc TEXT NOT NULL
    );

    -- 31. model_evaluation_runs (Persisted evaluation runs with REAL/SIMULATED provenance)
    CREATE TABLE IF NOT EXISTS model_evaluation_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      model_name TEXT NOT NULL,
      model_version TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      dataset_source TEXT NOT NULL CHECK(dataset_source IN ('REAL', 'SIMULATED')),
      split_strategy TEXT NOT NULL DEFAULT 'day',
      train_size INTEGER NOT NULL DEFAULT 0,
      eval_size INTEGER NOT NULL DEFAULT 0,
      accuracy REAL,
      precision_score REAL,
      recall_score REAL,
      f1_score REAL,
      false_alerts_per_shift REAL,
      missed_anomaly_rate REAL,
      ece REAL,
      baseline_accuracy REAL,
      baseline_precision REAL,
      baseline_recall REAL,
      baseline_f1 REAL,
      ci_json TEXT NOT NULL DEFAULT '{}',
      reliability_bins_json TEXT NOT NULL DEFAULT '[]',
      risk_coverage_json TEXT NOT NULL DEFAULT '[]',
      metrics_sufficient INTEGER NOT NULL DEFAULT 0,
      status_note TEXT NOT NULL DEFAULT '',
      started_at_utc TEXT NOT NULL,
      completed_at_utc TEXT NOT NULL
    );

    -- 32. model_metrics (Detailed metric breakdown rows)
    CREATE TABLE IF NOT EXISTS model_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      evaluation_run_id INTEGER NOT NULL REFERENCES model_evaluation_runs(id) ON DELETE CASCADE,
      metric_name TEXT NOT NULL,
      metric_value REAL,
      ci_low REAL,
      ci_high REAL,
      notes TEXT,
      created_at_utc TEXT NOT NULL
    );

    -- 33. eta_prediction_history
    CREATE TABLE IF NOT EXISTS eta_prediction_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      predicted_dispatch_sec INTEGER NOT NULL,
      predicted_at_utc TEXT NOT NULL,
      actual_dispatch_sec INTEGER,
      actual_arrived_utc TEXT,
      abs_error_sec REAL,
      model_version TEXT NOT NULL
    );

    -- 34. actual_dispatch_records
    CREATE TABLE IF NOT EXISTS actual_dispatch_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      dispatched_at_utc TEXT NOT NULL,
      total_cycle_sec INTEGER NOT NULL,
      notes TEXT
    );

    -- 35. packet_quality_metrics
    CREATE TABLE IF NOT EXISTS packet_quality_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gateway_id TEXT NOT NULL,
      beacon_id TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      rssi_dbm REAL NOT NULL,
      snr_estimate REAL,
      interval_jitter_ms REAL,
      is_valid INTEGER NOT NULL DEFAULT 1,
      recorded_at_utc TEXT NOT NULL
    );

    -- 36. route_edges & route_travel_time_history
    CREATE TABLE IF NOT EXISTS route_edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
      to_zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      distance_m REAL NOT NULL DEFAULT 25,
      expected_travel_sec INTEGER NOT NULL DEFAULT 60,
      UNIQUE(from_zone_id, to_zone_id, data_mode)
    );

    CREATE TABLE IF NOT EXISTS route_travel_time_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL,
      from_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      to_zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      travel_sec INTEGER NOT NULL,
      recorded_at_utc TEXT NOT NULL
    );

    -- 37. utilization_recommendations
    CREATE TABLE IF NOT EXISTS utilization_recommendations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      status TEXT NOT NULL,
      recommendation TEXT NOT NULL,
      updated_at_utc TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS demo2_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL,
      target_zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      started_at TEXT NOT NULL,
      completed_at TEXT,
      operator TEXT NOT NULL,
      FOREIGN KEY(asset_id, data_mode) REFERENCES assets(asset_id, data_mode) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_demo2_active_task
      ON demo2_tasks(asset_id, data_mode) WHERE completed_at IS NULL;
    CREATE TABLE IF NOT EXISTS demo2_task_zones (
      task_id INTEGER NOT NULL REFERENCES demo2_tasks(id) ON DELETE CASCADE,
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
      PRIMARY KEY(task_id, zone_id)
    );

    CREATE TABLE IF NOT EXISTS live_zone_count_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE CASCADE,
      observed_at_utc TEXT NOT NULL,
      observed_count INTEGER NOT NULL,
      sensor_count INTEGER NOT NULL,
      sensor_snapshot_at_utc TEXT NOT NULL,
      operator TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS live_route_trials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id TEXT NOT NULL,
      origin_name TEXT NOT NULL,
      destination_name TEXT NOT NULL,
      baseline_path_json TEXT NOT NULL,
      recommended_path_json TEXT NOT NULL,
      baseline_seconds INTEGER NOT NULL,
      recommended_seconds INTEGER NOT NULL,
      observed_at_utc TEXT NOT NULL,
      operator TEXT NOT NULL
    );

    -- 38. wms_asn_imports (WMS / Advance Shipping Notice asset imports for onboarding Step 3)
    CREATE TABLE IF NOT EXISTS wms_asn_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asn_number TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      asset_name TEXT NOT NULL,
      asset_type TEXT NOT NULL,
      beacon_id TEXT,
      expected_zone TEXT,
      workflow_name TEXT,
      status TEXT NOT NULL DEFAULT 'Imported',
      source_format TEXT NOT NULL DEFAULT 'JSON',
      imported_by TEXT NOT NULL DEFAULT 'system',
      data_mode TEXT NOT NULL CHECK(data_mode IN ('DEMO', 'LIVE')),
      imported_at_utc TEXT NOT NULL
    );

    -- Performance indexes
    CREATE INDEX IF NOT EXISTS idx_raw_ble_mode_ts ON raw_ble_observations(data_mode, ts_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_raw_ble_beacon ON raw_ble_observations(beacon_id, data_mode, ts_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_raw_ble_dedup ON raw_ble_observations(beacon_id, gateway_id, ts_utc, rssi_dbm, data_mode);
    CREATE INDEX IF NOT EXISTS idx_raw_ble_gw_rec ON raw_ble_observations(gateway_id, data_mode, received_at_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_uhf_mode_ts ON uhf_rfid_observations(data_mode, received_at_utc DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_uhf_dedup ON uhf_rfid_observations(epc, serialno, reader_timestamp, received_at_utc, data_mode);
    CREATE INDEX IF NOT EXISTS idx_norm_events_mode_ts ON normalized_events(data_mode, ts_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_movement_mode_ts ON movement_history(data_mode, transition_ts_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_movement_mode_asset_ts ON movement_history(data_mode, asset_id, transition_ts_utc DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_anomalies_mode_status ON anomalies(data_mode, status, detection_ts_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_alerts_mode_status ON alerts(data_mode, status, created_at_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_mode_ts ON audit_logs(data_mode, created_at_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_gw_logs_mode_gw ON gateway_connection_logs(data_mode, gateway_id, created_at_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_eval_runs_mode_src ON model_evaluation_runs(data_mode, dataset_source, completed_at_utc DESC);
    CREATE INDEX IF NOT EXISTS idx_gt_obs_session ON ground_truth_observations(session_id, observed_at_utc ASC);
    CREATE INDEX IF NOT EXISTS idx_wms_asn_mode ON wms_asn_imports(data_mode, imported_at_utc DESC);
  `);

  const ensureColumn = (table: string, column: string, definition: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  };

  ensureColumn('gateways', 'location', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('gateways', 'received_packets', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('gateways', 'rejected_packets', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('gateways', 'last_success_utc', 'TEXT');
  ensureColumn('gateways', 'last_error_utc', 'TEXT');
  ensureColumn('gateways', 'last_rssi', 'REAL');
  ensureColumn('gateways', 'auto_reconnect', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('raw_ble_observations', 'is_test_packet', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('raw_ble_observations', 'raw_timestamp', 'TEXT');
  ensureColumn('raw_ble_observations', 'tag_type', 'INTEGER');
  ensureColumn('raw_ble_observations', 'source_endpoint', 'TEXT');
  ensureColumn('eta_predictions', 'is_data_insufficient', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('anomalies', 'confidence_score', 'REAL DEFAULT 0');
  ensureColumn('anomalies', 'confidence_category', "TEXT DEFAULT 'Needs Check'");
  ensureColumn('anomalies', 'trigger_condition', 'TEXT');
  ensureColumn('anomalies', 'abstention_reason', 'TEXT');
  ensureColumn('alerts', 'trigger_condition', 'TEXT');
  ensureColumn('alerts', 'confidence_category', 'TEXT');
  ensureColumn('assets', 'confidence_category', "TEXT DEFAULT 'Needs Check'");
  ensureColumn('assets', 'location_uncertainty', 'TEXT');
  ensureColumn('asset_zone_states', 'confidence_category', "TEXT DEFAULT 'Needs Check'");
  ensureColumn('asset_zone_states', 'location_uncertainty', 'TEXT');

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_gw_zones_zone ON gateway_zones(zone_id, data_mode);
    CREATE INDEX IF NOT EXISTS idx_gw_zones_gw ON gateway_zones(gateway_id, data_mode);
    CREATE INDEX IF NOT EXISTS idx_raw_ble_gw_latest ON raw_ble_observations(gateway_id, data_mode, ts_utc DESC, id DESC)
      WHERE is_duplicate = 0 AND is_test_packet = 0 AND is_out_of_order = 0;
    CREATE INDEX IF NOT EXISTS idx_raw_ble_mode_beacon_id ON raw_ble_observations(data_mode, beacon_id, id DESC)
      WHERE is_duplicate = 0;
    CREATE INDEX IF NOT EXISTS idx_raw_ble_valid_ts ON raw_ble_observations(data_mode, ts_utc, received_at_utc)
      WHERE is_duplicate = 0 AND is_test_packet = 0 AND is_out_of_order = 0;
    CREATE INDEX IF NOT EXISTS idx_raw_ble_mode_nondup ON raw_ble_observations(data_mode, is_test_packet)
      WHERE is_duplicate = 0;
  `);

  // Keep legacy diagnostic packets in storage without including them in Live telemetry.
  const createTelemetryView = databaseBackend === 'postgres' ? 'CREATE OR REPLACE VIEW' : 'CREATE VIEW IF NOT EXISTS';
  db.exec(`
    ${createTelemetryView} telemetry_ble_observations AS
    SELECT * FROM raw_ble_observations WHERE data_mode <> 'LIVE' OR is_test_packet = 0;
  `);

  // Backfill legacy single-zone gateways.assigned_zone_id into gateway_zones
  db.prepare(`
    INSERT OR IGNORE INTO gateway_zones (gateway_id, zone_id, data_mode, created_at)
    SELECT gateway_id, assigned_zone_id, data_mode, COALESCE(created_at, ?)
    FROM gateways
    WHERE assigned_zone_id IS NOT NULL
  `).run(new Date().toISOString());
}

export interface GatewayZoneMapping {
  zone_id: number;
  zone_name: string;
  zone_code: string;
}

export function getGatewayZonesMap(mode: 'DEMO' | 'LIVE'): Map<string, GatewayZoneMapping[]> {
  const rows = db
    .prepare(
      `SELECT gz.gateway_id, z.id as zone_id, z.name as zone_name, z.zone_code
       FROM gateway_zones gz
       JOIN zones z ON z.id = gz.zone_id AND z.data_mode = gz.data_mode
       WHERE gz.data_mode = ?
       ORDER BY z.zone_code ASC, z.id ASC`
    )
    .all(mode) as Array<{ gateway_id: string; zone_id: number; zone_name: string; zone_code: string }>;

  const map = new Map<string, GatewayZoneMapping[]>();
  for (const r of rows) {
    const list = map.get(r.gateway_id) || [];
    list.push({ zone_id: r.zone_id, zone_name: r.zone_name, zone_code: r.zone_code });
    map.set(r.gateway_id, list);
  }

  // Fallback for any row with assigned_zone_id not yet synced
  const legacyRows = db
    .prepare(
      `SELECT g.gateway_id, z.id as zone_id, z.name as zone_name, z.zone_code
       FROM gateways g
       JOIN zones z ON z.id = g.assigned_zone_id AND z.data_mode = g.data_mode
       WHERE g.data_mode = ? AND g.assigned_zone_id IS NOT NULL`
    )
    .all(mode) as Array<{ gateway_id: string; zone_id: number; zone_name: string; zone_code: string }>;

  for (const r of legacyRows) {
    const list = map.get(r.gateway_id) || [];
    if (!list.some((item) => item.zone_id === r.zone_id)) {
      list.push({ zone_id: r.zone_id, zone_name: r.zone_name, zone_code: r.zone_code });
      map.set(r.gateway_id, list);
    }
  }

  return map;
}

export function syncGatewayZones(gatewayId: string, zoneIds: number[], mode: 'DEMO' | 'LIVE'): number[] {
  const uniqueIds = Array.from(
    new Set(
      zoneIds
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0)
    )
  );

  const validZoneRows =
    uniqueIds.length > 0
      ? (db
          .prepare(
            `SELECT id FROM zones WHERE data_mode = ? AND id IN (${uniqueIds.map(() => '?').join(',')}) ORDER BY zone_code ASC, id ASC`
          )
          .all(mode, ...uniqueIds) as Array<{ id: number }>)
      : [];
  const validIds = validZoneRows.map((r) => r.id);

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM gateway_zones WHERE gateway_id = ? AND data_mode = ?').run(gatewayId, mode);
    const ins = db.prepare(
      'INSERT OR IGNORE INTO gateway_zones (gateway_id, zone_id, data_mode, created_at) VALUES (?, ?, ?, ?)'
    );
    const now = new Date().toISOString();
    for (const zId of validIds) {
      ins.run(gatewayId, zId, mode, now);
    }
    db.prepare('UPDATE gateways SET assigned_zone_id = ? WHERE gateway_id = ? AND data_mode = ?').run(
      validIds[0] ?? null,
      gatewayId,
      mode
    );
  });
  tx();

  return validIds;
}

function normalizeGwKey(gatewayId: string): string {
  return String(gatewayId || '').replace(/[:-]/g, '').trim().toUpperCase();
}

export function getIgnoredGatewayIds(): string[] {
  try {
    const row = db
      .prepare("SELECT value_json FROM system_settings WHERE key = 'gateways.ignoredIds'")
      .get() as { value_json: string } | undefined;
    if (!row) return [];
    const parsed = JSON.parse(row.value_json);
    return Array.isArray(parsed) ? parsed.map((v) => normalizeGwKey(String(v))).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function isGatewayIgnored(gatewayId: string, ignoredGatewayIds?: ReadonlySet<string>): boolean {
  const key = normalizeGwKey(gatewayId);
  if (!key) return false;
  return ignoredGatewayIds ? ignoredGatewayIds.has(key) : getIgnoredGatewayIds().includes(key);
}

export function addIgnoredGatewayId(gatewayId: string): void {
  const key = normalizeGwKey(gatewayId);
  if (!key) return;
  const next = Array.from(new Set([...getIgnoredGatewayIds(), key]));
  db.prepare(
    `INSERT INTO system_settings (key, value_json, category, updated_at_utc)
     VALUES ('gateways.ignoredIds', ?, 'Gateways', ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_utc = excluded.updated_at_utc`
  ).run(JSON.stringify(next), new Date().toISOString());
}

export function removeIgnoredGatewayId(gatewayId: string): void {
  const key = normalizeGwKey(gatewayId);
  if (!key) return;
  const next = getIgnoredGatewayIds().filter((id) => id !== key);
  db.prepare(
    `INSERT INTO system_settings (key, value_json, category, updated_at_utc)
     VALUES ('gateways.ignoredIds', ?, 'Gateways', ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_utc = excluded.updated_at_utc`
  ).run(JSON.stringify(next), new Date().toISOString());
}

export interface LatestLiveGatewaySnapshot {
  received_at_utc: string;
  updated_at_utc: string;
  raw_dmac_count?: number;
  tag_ids: string[];
}

const LATEST_LIVE_TAGS_KEY = 'live.latestTagsByGateway';

export function getLatestLiveTagSnapshots(): Record<string, LatestLiveGatewaySnapshot> {
  const row = db
    .prepare('SELECT value_json FROM system_settings WHERE key = ?')
    .get(LATEST_LIVE_TAGS_KEY) as { value_json: string } | undefined;
  if (!row) return {};
  try {
    const parsed = JSON.parse(row.value_json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, LatestLiveGatewaySnapshot> = {};
    for (const [gwId, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (isGatewayIgnored(gwId) || !val || typeof val !== 'object') continue;
      const snap = val as Record<string, unknown>;
      const tagIds = Array.isArray(snap.tag_ids)
        ? Array.from(new Set(snap.tag_ids.map((t) => String(t).trim()).filter(Boolean)))
        : [];
      const rawCount =
        typeof snap.raw_dmac_count === 'number' && Number.isFinite(snap.raw_dmac_count)
          ? snap.raw_dmac_count
          : tagIds.length;
      out[gwId] = {
        received_at_utc: typeof snap.received_at_utc === 'string' ? snap.received_at_utc : '',
        updated_at_utc: typeof snap.updated_at_utc === 'string' ? snap.updated_at_utc : '',
        raw_dmac_count: rawCount,
        tag_ids: tagIds,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveLatestLiveTagSnapshots(
  updates: Record<string, LatestLiveGatewaySnapshot>,
  replaceAll = false
): Record<string, LatestLiveGatewaySnapshot> {
  const nextMap: Record<string, LatestLiveGatewaySnapshot> = replaceAll ? {} : getLatestLiveTagSnapshots();
  for (const [gwId, snap] of Object.entries(updates)) {
    if (isGatewayIgnored(gwId)) continue;
    const uniqueTags = Array.from(new Set(snap.tag_ids.map((t) => String(t).trim()).filter(Boolean)));
    nextMap[gwId] = {
      received_at_utc: snap.received_at_utc,
      updated_at_utc: snap.updated_at_utc,
      raw_dmac_count:
        typeof snap.raw_dmac_count === 'number' && Number.isFinite(snap.raw_dmac_count)
          ? snap.raw_dmac_count
          : uniqueTags.length,
      tag_ids: uniqueTags,
    };
  }
  db.prepare(
    `INSERT INTO system_settings (key, value_json, category, updated_at_utc)
     VALUES (?, ?, 'Gateways', ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_utc = excluded.updated_at_utc`
  ).run(LATEST_LIVE_TAGS_KEY, JSON.stringify(nextMap), new Date().toISOString());
  return nextMap;
}

export function getLatestLiveTelemetrySummary(mode: DataMode): {
  gatewayId: string | null;
  receivedAtUtc: string | null;
  rawDmacCount: number;
  uniqueDmacCount: number;
  tagIds: Set<string>;
} {
  const empty = {
    gatewayId: null,
    receivedAtUtc: null,
    rawDmacCount: 0,
    uniqueDmacCount: 0,
    tagIds: new Set<string>(),
  };
  if (mode !== 'LIVE') return empty;

  const snapshots = getLatestLiveTagSnapshots();
  const entries = Object.entries(snapshots).sort((a, b) => {
    const tA = a[1].updated_at_utc || a[1].received_at_utc || '';
    const tB = b[1].updated_at_utc || b[1].received_at_utc || '';
    return tB.localeCompare(tA);
  });

  if (entries.length > 0) {
    const [gwId, snap] = entries[0];
    const tagIds = new Set(snap.tag_ids);
    return {
      gatewayId: gwId,
      receivedAtUtc: snap.received_at_utc || snap.updated_at_utc || null,
      rawDmacCount: snap.raw_dmac_count ?? tagIds.size,
      uniqueDmacCount: tagIds.size,
      tagIds,
    };
  }

  // Fallback before first poll after upgrade: newest received_at_utc batch
  const latestBatchRow = db
    .prepare(
      `SELECT gateway_id, received_at_utc
       FROM telemetry_ble_observations
       WHERE data_mode = 'LIVE' AND is_duplicate = 0
       ORDER BY received_at_utc DESC, id DESC
       LIMIT 20`
    )
    .all() as Array<{ gateway_id: string; received_at_utc: string }>;

  const target = latestBatchRow.find((r) => !isGatewayIgnored(r.gateway_id));
  if (!target) return empty;

  const rows = db
    .prepare(
      `SELECT DISTINCT beacon_id
       FROM telemetry_ble_observations
       WHERE data_mode = 'LIVE' AND is_duplicate = 0 AND gateway_id = ? AND received_at_utc = ?`
    )
    .all(target.gateway_id, target.received_at_utc) as Array<{ beacon_id: string }>;

  const tagIds = new Set(rows.map((r) => r.beacon_id));
  return {
    gatewayId: target.gateway_id,
    receivedAtUtc: target.received_at_utc,
    rawDmacCount: tagIds.size,
    uniqueDmacCount: tagIds.size,
    tagIds,
  };
}

export function getLatestLiveTagIds(mode: DataMode): Set<string> {
  return getLatestLiveTelemetrySummary(mode).tagIds;
}

export function pruneStaleUnassignedLiveBeacons(latestTagIds: Set<string>): number {
  if (latestTagIds.size === 0) return 0;
  const tx = db.transaction(() => {
    const candidates = db
      .prepare(
        `SELECT b.beacon_id
         FROM beacons b
         WHERE b.data_mode = 'LIVE'
           AND b.status NOT IN ('Maintenance', 'Retired')
           AND NOT EXISTS (
             SELECT 1 FROM assets a WHERE a.data_mode = 'LIVE' AND a.beacon_id = b.beacon_id
           )`
      )
      .all() as Array<{ beacon_id: string }>;

    const delBeacon = db.prepare("DELETE FROM beacons WHERE beacon_id = ? AND data_mode = 'LIVE'");
    let deleted = 0;
    for (const c of candidates) {
      if (!latestTagIds.has(c.beacon_id)) {
        delBeacon.run(c.beacon_id);
        deleted += 1;
      }
    }

    if (deleted > 0) {
      db.prepare(
        `DELETE FROM alerts
         WHERE data_mode = 'LIVE'
           AND alert_type = 'Stale Observations'
           AND beacon_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM beacons b WHERE b.data_mode = 'LIVE' AND b.beacon_id = alerts.beacon_id
           )`
      ).run();
    }
    return deleted;
  });
  return tx();
}

export function purgeLiveGatewayData(gatewayId: string): void {
  const key = normalizeGwKey(gatewayId);
  if (!key) return;
  const tx = db.transaction(() => {
    db.prepare(
      "DELETE FROM gateway_zones WHERE data_mode = 'LIVE' AND REPLACE(REPLACE(UPPER(gateway_id), ':', ''), '-', '') = ?"
    ).run(key);
    db.prepare(
      "DELETE FROM gateways WHERE data_mode = 'LIVE' AND REPLACE(REPLACE(UPPER(gateway_id), ':', ''), '-', '') = ?"
    ).run(key);
    db.prepare(
      "DELETE FROM gateway_connection_logs WHERE data_mode = 'LIVE' AND REPLACE(REPLACE(UPPER(gateway_id), ':', ''), '-', '') = ?"
    ).run(key);
    db.prepare(
      "DELETE FROM normalized_events WHERE data_mode = 'LIVE' AND REPLACE(REPLACE(UPPER(gateway_id), ':', ''), '-', '') = ?"
    ).run(key);
    db.prepare(
      "DELETE FROM raw_ble_observations WHERE data_mode = 'LIVE' AND REPLACE(REPLACE(UPPER(gateway_id), ':', ''), '-', '') = ?"
    ).run(key);
    db.prepare(
      `DELETE FROM beacons
       WHERE data_mode = 'LIVE'
         AND NOT EXISTS (SELECT 1 FROM raw_ble_observations r WHERE r.data_mode = 'LIVE' AND r.beacon_id = beacons.beacon_id)
         AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.data_mode = 'LIVE' AND a.beacon_id = beacons.beacon_id)`
    ).run();

    // Remove purged gateway from latest live tag snapshot map
    const existingRow = db
      .prepare('SELECT value_json FROM system_settings WHERE key = ?')
      .get(LATEST_LIVE_TAGS_KEY) as { value_json: string } | undefined;
    if (existingRow) {
      try {
        const parsed = JSON.parse(existingRow.value_json) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          let changed = false;
          for (const gwKey of Object.keys(parsed)) {
            if (normalizeGwKey(gwKey) === key) {
              delete parsed[gwKey];
              changed = true;
            }
          }
          if (changed) {
            db.prepare('UPDATE system_settings SET value_json = ?, updated_at_utc = ? WHERE key = ?').run(
              JSON.stringify(parsed),
              new Date().toISOString(),
              LATEST_LIVE_TAGS_KEY
            );
          }
        }
      } catch {
        // ignore malformed json
      }
    }
  });
  tx();
  bumpDbMutationEpoch();
}

const KNOWN_DEFAULT_PASSWORDS = [
  'admin123',
  'manager123',
  'operator123',
  'analyst123',
  'viewer123',
];

export function isKnownDefaultPassword(password: string): boolean {
  return KNOWN_DEFAULT_PASSWORDS.includes(password.trim().toLowerCase());
}

export function disableKnownDefaultPasswordAccounts(): number {
  const activeUsers = db
    .prepare('SELECT id, username, password_hash FROM users WHERE is_active = 1')
    .all() as Array<{ id: number; username: string; password_hash: string }>;
  const disableStmt = db.prepare('UPDATE users SET is_active = 0 WHERE id = ?');
  let disabledCount = 0;

  for (const user of activeUsers) {
    const usesKnownDefault = KNOWN_DEFAULT_PASSWORDS.some((candidate) => {
      try {
        return verifyPassword(candidate, user.password_hash);
      } catch {
        return false;
      }
    });
    if (usesKnownDefault) {
      disableStmt.run(user.id);
      disabledCount += 1;
      console.warn(`[AUTH] Disabled legacy account "${user.username}" because it still used a known default password.`);
    }
  }
  return disabledCount;
}

export function provisionBootstrapAdmin(): { created: boolean; reason: string } {
  const activeAdmin = db
    .prepare(
      `SELECT u.id, u.username
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE r.name = 'Administrator' AND u.is_active = 1
       LIMIT 1`
    )
    .get() as { id: number; username: string } | undefined;

  if (activeAdmin) {
    return { created: false, reason: 'active_admin_exists' };
  }

  const username = process.env.BOOTSTRAP_ADMIN_USERNAME?.trim() || '';
  const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim() || '';
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD || '';
  const fullName = process.env.BOOTSTRAP_ADMIN_FULL_NAME?.trim() || 'System Administrator';

  if (!username || !email || !password) {
    console.warn(
      '[AUTH] No active Administrator account exists. Set BOOTSTRAP_ADMIN_USERNAME, BOOTSTRAP_ADMIN_EMAIL, and BOOTSTRAP_ADMIN_PASSWORD to provision an administrator.'
    );
    return { created: false, reason: 'bootstrap_env_missing' };
  }

  if (KNOWN_DEFAULT_PASSWORDS.includes(password.trim().toLowerCase())) {
    console.error('[AUTH] Refusing BOOTSTRAP_ADMIN_PASSWORD because it matches a known insecure default password.');
    return { created: false, reason: 'bootstrap_password_default_rejected' };
  }

  if (password.length < 8) {
    console.error('[AUTH] Refusing BOOTSTRAP_ADMIN_PASSWORD because it must be at least 8 characters.');
    return { created: false, reason: 'bootstrap_password_too_short' };
  }

  const existingAccount = db
    .prepare('SELECT id, username FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?) LIMIT 1')
    .get(username, email) as { id: number; username: string } | undefined;

  if (existingAccount) {
    console.warn(
      `[AUTH] Bootstrap skipped: account "${existingAccount.username}" already exists (existing accounts are never overwritten).`
    );
    return { created: false, reason: 'existing_account_preserved' };
  }

  const adminRole = db.prepare("SELECT id FROM roles WHERE name = 'Administrator' LIMIT 1").get() as
    | { id: number }
    | undefined;
  if (!adminRole) {
    return { created: false, reason: 'admin_role_missing' };
  }

  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO users (username, email, full_name, password_hash, role_id, is_active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
  ).run(username, email, fullName, hashPassword(password), adminRole.id, now);

  console.log(`[AUTH] Provisioned bootstrap Administrator account "${username}".`);
  return { created: true, reason: 'created' };
}

export function provisionDevDefaultAdmin(): { created: boolean; reason: string } {
  if (isProductionRuntime()) {
    return { created: false, reason: 'production_runtime' };
  }

  const activeAdmin = db
    .prepare(
      `SELECT u.id, u.username
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE r.name = 'Administrator' AND u.is_active = 1
       LIMIT 1`
    )
    .get() as { id: number; username: string } | undefined;

  if (activeAdmin) {
    return { created: false, reason: 'active_admin_exists' };
  }

  const username = process.env.DEV_DEFAULT_ADMIN_USERNAME?.trim() || '';
  const email = process.env.DEV_DEFAULT_ADMIN_EMAIL?.trim() || '';
  const password = process.env.DEV_DEFAULT_ADMIN_PASSWORD || '';
  const fullName = process.env.DEV_DEFAULT_ADMIN_FULL_NAME?.trim() || 'System Administrator';

  if (!username || !email || isKnownDefaultPassword(password) || password.length < 8) {
    return { created: false, reason: 'dev_default_password_invalid' };
  }

  const existingAccount = db
    .prepare('SELECT id, username FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?) LIMIT 1')
    .get(username, email) as { id: number; username: string } | undefined;

  if (existingAccount) {
    return { created: false, reason: 'existing_account_preserved' };
  }

  const adminRole = db.prepare("SELECT id FROM roles WHERE name = 'Administrator' LIMIT 1").get() as
    | { id: number }
    | undefined;
  if (!adminRole) {
    return { created: false, reason: 'admin_role_missing' };
  }

  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO users (username, email, full_name, password_hash, role_id, is_active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
  ).run(username, email, fullName, hashPassword(password), adminRole.id, now);

  console.log(`[AUTH] Provisioned development default Administrator account "${username}".`);
  return { created: true, reason: 'created' };
}

function seedRolesAndUsers() {
  const roleCount = (db.prepare('SELECT COUNT(*) as c FROM roles').get() as { c: number }).c;
  if (roleCount === 0) {
    const insertRole = db.prepare(
      'INSERT INTO roles (name, description, permissions_json) VALUES (?, ?, ?)'
    );
    const roles: Array<[string, string, string[]]> = [
      [
        'Administrator',
        'Full access to system configuration, user roles, hardware integrations, and operations.',
        ['read:all', 'write:assets', 'write:zones', 'write:gateways', 'write:beacons', 'write:anomalies', 'write:settings', 'write:users', 'control:simulator', 'export:reports'],
      ],
      [
        'Warehouse Manager',
        'Manage workflows, zones, assets, anomaly resolution, and operational reporting.',
        ['read:all', 'write:assets', 'write:zones', 'write:anomalies', 'control:simulator', 'export:reports'],
      ],
      [
        'Operator',
        'Monitor live tracking, acknowledge alerts, investigate anomalies, and control demo scenarios.',
        ['read:all', 'write:anomalies', 'control:simulator', 'export:reports'],
      ],
      [
        'Analyst',
        'Analyze anomalies, ETA models, congestion trends, data explorer, and export reports.',
        ['read:all', 'export:reports'],
      ],
      [
        'Viewer',
        'Read-only visibility into operational dashboards, live tracking, and reports.',
        ['read:all'],
      ],
    ];
    for (const [name, desc, perms] of roles) {
      insertRole.run(name, desc, JSON.stringify(perms));
    }
  }

  disableKnownDefaultPasswordAccounts();
  provisionBootstrapAdmin();
  provisionDevDefaultAdmin();
}

function seedModelsAndSettings() {
  const modelCount = (db.prepare('SELECT COUNT(*) as c FROM model_versions').get() as { c: number }).c;
  if (modelCount === 0) {
    const now = new Date().toISOString();
    const insertModel = db.prepare(
      'INSERT INTO model_versions (model_name, version, model_type, description, calibration_notes, status, is_active, created_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    insertModel.run(
      'Data-Driven Markov Route Scorer',
      'markov-dd-v2.0',
      'Laplace-Smoothed Empirical Markov Chain + Deterministic Rules',
      'Learns zone transition counts (Receiving -> Storage -> Dispatch -> Other) directly from SQLite movement observations using Laplace smoothing.',
      'Outputs an uncalibrated route surprise index unless paired with ground-truth calibration and ECE evaluation.',
      'Active',
      1,
      now
    );
    insertModel.run(
      'Deterministic Workflow Rules',
      'rules-v1.0',
      'Rule Engine',
      'Checks expected workflow sequence, return transitions, dwell thresholds, missing gateway telemetry, and IMU variance.',
      'Deterministic threshold checks; zero stochastic parameters.',
      'Active',
      1,
      now
    );
    insertModel.run(
      'Baseline Dwell & Dispatch ETA Estimator',
      'eta-baseline-v1.1',
      'Empirical Zone Dwell Regression Baseline',
      'Estimates remaining time to Dispatch from current zone dwell, remaining stages, queue size, and historical zone medians.',
      'Labeled as Baseline Estimate when fewer than 20 completed session observations are available.',
      'Baseline',
      1,
      now
    );
    insertModel.run(
      'Zone Congestion Forecaster',
      'congestion-queue-v0.9',
      'Arrival/Departure Rate Queue Model (P1 Experimental)',
      'Projects 5-minute and 10-minute zone occupancy from trailing arrival/departure rates and current dwell distributions.',
      'Marked as Experimental/Simulated Forecast until validated on historical warehouse shift telemetry.',
      'Experimental',
      1,
      now
    );
  }

  const now = new Date().toISOString();
  const insertSetting = db.prepare(
    'INSERT OR IGNORE INTO system_settings (key, value_json, category, updated_at_utc) VALUES (?, ?, ?, ?)'
  );
  const defaults: Array<[string, unknown, string]> = [
    ['general.appName', 'BLE Mobile Asset and Workflow Anomaly Analytics', 'General'],
    ['general.companyName', 'Northstar Fulfillment Logistics', 'General'],
    ['general.timeZone', 'UTC', 'General'],
    ['general.dateFormat', 'YYYY-MM-DD HH:mm:ss', 'General'],
    ['general.units', 'metric', 'General'],
    ['warehouse.name', 'Building 4 — Regional Distribution Hub', 'Warehouse'],
    ['warehouse.location', 'Dock Sector B, Bay 12', 'Warehouse'],
    ['data.retentionDays', 90, 'Data'],
    ['data.dedupWindowMs', 500, 'Data'],
    ['data.staleThresholdSec', GATEWAY_STALE_DEFAULT_SEC, 'Data'],
    ['data.gatewayOfflineSec', GATEWAY_OFFLINE_DEFAULT_SEC, 'Data'],
    ['ai.anomalyDetectionEnabled', true, 'AI'],
    ['ai.anomalyThreshold', WORKFLOW_ANOMALY_DEFAULT_SCORE, 'AI'],
    ['ai.dwellThresholdMultiplier', 1.25, 'AI'],
    ['ai.etaPredictionEnabled', true, 'AI'],
    ['ai.etaMinCompletedCycles', 20, 'AI'],
    ['ai.etaQueueLoadThreshold', 2, 'AI'],
    ['ai.etaQueuePenaltyPerAsset', 0.14, 'AI'],
    ['ai.etaUncertaintyFactor', 0.25, 'AI'],
    ['ai.etaSlaWarningRatio', 0.85, 'AI'],
    ['ai.congestionForecastEnabled', true, 'AI'],
    ['ai.congestionLookbackMinutes', 15, 'AI'],
    ['ai.congestionModerateOccupancy', 2, 'AI'],
    ['ai.congestionHighOccupancy', 3, 'AI'],
    ['ai.congestionCriticalOccupancy', 4, 'AI'],
    ['ai.congestionCriticalForecast10m', 5, 'AI'],
    ['ai.rulesBaselineEnabled', true, 'AI'],
    ['alerts.cooldownSec', 60, 'Alerts'],
    ['alerts.groupingEnabled', true, 'Alerts'],
    ['alerts.criticalBatteryPercent', BATTERY_CRITICAL_PERCENT, 'Alerts'],
    ['alerts.lowBatteryPercent', BATTERY_LOW_PERCENT, 'Alerts'],
  ];
  for (const [k, v, cat] of defaults) {
    insertSetting.run(k, JSON.stringify(v), cat, now);
  }
}

export function seedLiveStructureIfEmpty() {
  const liveZoneCount = (
    db.prepare("SELECT COUNT(*) as c FROM zones WHERE data_mode = 'LIVE'").get() as { c: number }
  ).c;
  if (liveZoneCount === 0) {
    const now = new Date().toISOString();
    const insertZone = db.prepare(`
      INSERT INTO zones (zone_code, name, description, zone_type, expected_dwell_sec, max_dwell_sec, status, layout_x, layout_y, layout_w, layout_h, data_mode, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'Active', ?, ?, ?, ?, 'LIVE', ?)
    `);
    insertZone.run('ZONE-01', 'Receiving', 'Inbound unloading dock and staging lane', 'Receiving', 180, 360, 4, 10, 28, 80, now);
    insertZone.run('ZONE-02', 'Storage', 'High-bay racking and tote buffer aisle', 'Storage', 300, 540, 36, 10, 28, 80, now);
    insertZone.run('ZONE-03', 'Dispatch', 'Outbound loading dock and manifest staging', 'Dispatch', 120, 240, 68, 10, 28, 80, now);

    const z1 = (db.prepare("SELECT id FROM zones WHERE zone_code='ZONE-01' AND data_mode='LIVE'").get() as { id: number }).id;
    const z2 = (db.prepare("SELECT id FROM zones WHERE zone_code='ZONE-02' AND data_mode='LIVE'").get() as { id: number }).id;
    const z3 = (db.prepare("SELECT id FROM zones WHERE zone_code='ZONE-03' AND data_mode='LIVE'").get() as { id: number }).id;

    const wfRes = db
      .prepare(`
        INSERT INTO workflows (name, asset_type, start_zone_id, destination_zone_id, expected_sequence_json, expected_dwell_json, max_duration_sec, sla_threshold_sec, is_active, data_mode, created_at)
        VALUES ('Standard Fulfillment Flow', 'All', ?, ?, ?, ?, 900, 720, 1, 'LIVE', ?)
      `)
      .run(
        z1,
        z3,
        JSON.stringify(['Receiving', 'Storage', 'Dispatch']),
        JSON.stringify({ Receiving: 180, Storage: 300, Dispatch: 120 }),
        now
      );
    const wfId = Number(wfRes.lastInsertRowid);
    const insertStep = db.prepare(
      'INSERT INTO workflow_steps (workflow_id, step_order, zone_id, expected_dwell_sec, max_dwell_sec) VALUES (?, ?, ?, ?, ?)'
    );
    insertStep.run(wfId, 1, z1, 180, 360);
    insertStep.run(wfId, 2, z2, 300, 540);
    insertStep.run(wfId, 3, z3, 120, 240);
  }

  const liveIntegCount = (
    db.prepare("SELECT COUNT(*) as c FROM integration_configs WHERE data_mode = 'LIVE'").get() as { c: number }
  ).c;
  if (liveIntegCount === 0) {
    db.prepare(`
      INSERT INTO integration_configs (name, category, adapter_type, endpoint_url, auth_method, credentials_masked, status, data_mapping_json, retry_count, timeout_ms, is_sandbox, data_mode)
      VALUES
      ('MQTT BLE Edge Broker', 'BLE Gateway', 'MQTT', 'mqtt://localhost:1883', 'username_password', '', 'Not Configured', '{"topic":"ble/gateways/+/observations"}', 3, 5000, 0, 'LIVE'),
      ('HTTP Ingestion Endpoint', 'BLE Gateway', 'HTTP_REST', '/api/live/ingest', 'api_key', '', 'Sandbox Ready', '{"payload":"standard_ble_v1"}', 3, 5000, 0, 'LIVE'),
      ('Sandbox WMS Adapter', 'WMS', 'HTTP_REST', 'https://sandbox.wms.internal/v1/events', 'bearer', '••••••••9f2a', 'Sandbox Ready', '{"mode":"read_only_sandbox"}', 3, 5000, 1, 'LIVE')
    `).run();
  }

  const now = new Date().toISOString();
  db.prepare(`
    INSERT OR IGNORE INTO gateway_api_config (id, base_url, timeout_ms, poll_interval_ms, auto_poll_enabled, auth_type, auth_header_name, auth_credentials_enc, query_params_json, updated_at_utc)
    VALUES (1, 'https://gateway.apertureventurestudio.com/api/v1/gateway/ble/telemetry/latest', 10000, 5000, 1, 'none', 'Authorization', '', '{}', ?)
  `).run(now);
  db.prepare(`
    UPDATE gateway_api_config
    SET base_url = 'https://gateway.apertureventurestudio.com/api/v1/gateway/ble/telemetry/latest',
        updated_at_utc = ?
    WHERE id = 1 AND base_url = 'https://gateway.apertureventurestudio.com/api/v1/gateway'
  `).run(now);

  const upsertEndpoint = db.prepare(`
    INSERT OR IGNORE INTO gateway_api_endpoints (endpoint_key, label, path, status)
    VALUES (?, ?, ?, 'NOT TESTED')
  `);
  upsertEndpoint.run('ble_latest', 'BLE Latest Telemetry', '/ble/telemetry/latest');

  upsertEndpoint.run('ble_history', 'BLE Telemetry History', '/ble/telemetry/history');

  const cleanupDone = db
    .prepare("SELECT 1 FROM system_settings WHERE key = 'migrations.liveLegacyCleanupV1'")
    .get();

  if (!cleanupDone) {
    // Remove only deprecated external poll endpoints while preserving live hardware ingestion records
    db.prepare(`
      DELETE FROM raw_ble_observations
      WHERE data_mode = 'LIVE' AND source_endpoint IN ('uhf_latest', 'uhf_history')
    `).run();
    db.prepare(`DELETE FROM gateway_api_endpoints WHERE endpoint_key NOT IN ('ble_latest', 'ble_history')`).run();

    // Ensure gateways.ignoredIds exists (empty by default) and allow 4CA38FACA720 to connect
    db.prepare(
      `INSERT OR IGNORE INTO system_settings (key, value_json, category, updated_at_utc)
       VALUES ('gateways.ignoredIds', '[]', 'Gateways', ?)`
    ).run(now);
    removeIgnoredGatewayId('4CA38FACA720');
    for (const ignoredGw of getIgnoredGatewayIds()) {
      purgeLiveGatewayData(ignoredGw);
    }

    // Migrate previously colon-formatted LIVE beacon_id / gateway_id values back to original API strings (no ':')
    const migrateIdsTx = db.transaction(() => {
      db.prepare(`
        DELETE FROM beacons
        WHERE data_mode = 'LIVE' AND beacon_id LIKE '%:%'
          AND EXISTS (
            SELECT 1 FROM beacons b2
            WHERE b2.data_mode = 'LIVE' AND b2.beacon_id = REPLACE(beacons.beacon_id, ':', '')
          )
      `).run();
      db.prepare(`
        UPDATE beacons
        SET beacon_id = REPLACE(beacon_id, ':', '')
        WHERE data_mode = 'LIVE' AND beacon_id LIKE '%:%'
      `).run();

      db.prepare(`
        DELETE FROM gateways
        WHERE data_mode = 'LIVE' AND gateway_id LIKE '%:%'
          AND EXISTS (
            SELECT 1 FROM gateways g2
            WHERE g2.data_mode = 'LIVE' AND g2.gateway_id = REPLACE(gateways.gateway_id, ':', '')
          )
      `).run();
      db.prepare(`
        UPDATE gateways
        SET name = REPLACE(name, gateway_id, REPLACE(gateway_id, ':', '')),
            gateway_id = REPLACE(gateway_id, ':', '')
        WHERE data_mode = 'LIVE' AND gateway_id LIKE '%:%'
      `).run();

      db.prepare(`
        DELETE FROM gateways
        WHERE data_mode = 'LIVE'
          AND assigned_zone_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM gateway_zones gz
            WHERE gz.data_mode = 'LIVE' AND gz.gateway_id = gateways.gateway_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM raw_ble_observations r
            WHERE r.data_mode = 'LIVE' AND (r.gateway_id = gateways.gateway_id OR REPLACE(r.gateway_id, ':', '') = REPLACE(gateways.gateway_id, ':', ''))
          )
      `).run();

      db.prepare(`
        INSERT OR IGNORE INTO gateway_zones (gateway_id, zone_id, data_mode, created_at)
        SELECT REPLACE(gateway_id, ':', ''), zone_id, data_mode, created_at
        FROM gateway_zones
        WHERE data_mode = 'LIVE' AND gateway_id LIKE '%:%'
      `).run();
      db.prepare(`
        DELETE FROM gateway_zones
        WHERE data_mode = 'LIVE' AND gateway_id LIKE '%:%'
      `).run();

      db.prepare(`
        UPDATE raw_ble_observations
        SET beacon_id = REPLACE(beacon_id, ':', ''),
            gateway_id = REPLACE(gateway_id, ':', '')
        WHERE data_mode = 'LIVE' AND (beacon_id LIKE '%:%' OR gateway_id LIKE '%:%')
      `).run();

      db.prepare(`
        UPDATE assets
        SET beacon_id = REPLACE(beacon_id, ':', '')
        WHERE data_mode = 'LIVE' AND beacon_id LIKE '%:%'
      `).run();
    });
    migrateIdsTx();

    db.prepare(
      `INSERT OR IGNORE INTO system_settings (key, value_json, category, updated_at_utc)
       VALUES ('migrations.liveLegacyCleanupV1', 'true', 'System', ?)`
    ).run(now);
  }

  const latestTagIds = getLatestLiveTagIds('LIVE');
  if (latestTagIds.size > 0) {
    pruneStaleUnassignedLiveBeacons(latestTagIds);
  }
}

export function resetDemoData() {
  const tx = db.transaction(() => {
    // Strictly delete ONLY DEMO records — LIVE data is untouched
    db.prepare(
      "DELETE FROM model_metrics WHERE evaluation_run_id IN (SELECT id FROM model_evaluation_runs WHERE data_mode = 'DEMO')"
    ).run();
    db.prepare(
      "DELETE FROM ground_truth_labels WHERE session_id IN (SELECT id FROM ground_truth_sessions WHERE data_mode = 'DEMO')"
    ).run();
    db.prepare(
      "DELETE FROM ground_truth_observations WHERE session_id IN (SELECT id FROM ground_truth_sessions WHERE data_mode = 'DEMO')"
    ).run();

    const demoTables = [
      'wms_asn_imports',
      'utilization_recommendations',
      'route_travel_time_history',
      'route_edges',
      'packet_quality_metrics',
      'actual_dispatch_records',
      'eta_prediction_history',
      'model_evaluation_runs',
      'ground_truth_sessions',
      'markov_model_state',
      'markov_transitions',
      'operator_actions',
      'alerts',
      'congestion_predictions',
      'eta_predictions',
      'anomalies',
      'movement_history',
      'asset_zone_states',
      'normalized_events',
      'raw_ble_observations',
      'assets',
      'workflow_steps',
      'workflows',
      'beacons',
      'gateway_zones',
      'gateways',
      'zones',
      'integration_configs',
    ];
    for (const table of demoTables) {
      if (table === 'workflow_steps') {
        db.prepare(
          "DELETE FROM workflow_steps WHERE workflow_id IN (SELECT id FROM workflows WHERE data_mode = 'DEMO')"
        ).run();
      } else {
        db.prepare(`DELETE FROM ${table} WHERE data_mode = 'DEMO'`).run();
      }
    }

    const nowMs = Date.now();
    const isoAgo = (sec: number) => new Date(nowMs - sec * 1000).toISOString();
    const now = new Date(nowMs).toISOString();

    // 1. Zones
    const insertZone = db.prepare(`
      INSERT INTO zones (zone_code, name, description, zone_type, expected_dwell_sec, max_dwell_sec, status, layout_x, layout_y, layout_w, layout_h, data_mode, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'Active', ?, ?, ?, ?, 'DEMO', ?)
    `);
    insertZone.run('ZONE-01', 'Receiving', 'Inbound unloading dock and staging lane', 'Receiving', 180, 360, 4, 10, 28, 80, now);
    insertZone.run('ZONE-02', 'Storage', 'High-bay racking and tote buffer aisle', 'Storage', 300, 540, 36, 10, 28, 80, now);
    insertZone.run('ZONE-03', 'Dispatch', 'Outbound loading dock and manifest staging', 'Dispatch', 120, 240, 68, 10, 28, 80, now);

    const z1 = (db.prepare("SELECT id FROM zones WHERE zone_code='ZONE-01' AND data_mode='DEMO'").get() as { id: number }).id;
    const z2 = (db.prepare("SELECT id FROM zones WHERE zone_code='ZONE-02' AND data_mode='DEMO'").get() as { id: number }).id;
    const z3 = (db.prepare("SELECT id FROM zones WHERE zone_code='ZONE-03' AND data_mode='DEMO'").get() as { id: number }).id;

    // 2. Gateways
    const insertGw = db.prepare(`
      INSERT INTO gateways (gateway_id, name, ip_address, protocol, port, auth_type, mqtt_broker, mqtt_topic, assigned_zone_id, status, last_heartbeat_utc, last_data_utc, obs_per_min, firmware_version, layout_x, layout_y, data_mode, created_at)
      VALUES (?, ?, ?, 'MQTT', 1883, 'none', 'sim://demo-broker', ?, ?, 'Online', ?, ?, 24.0, 'sim-gw-2.4.1', ?, ?, 'DEMO', ?)
    `);
    insertGw.run('GW-RECEIVING', 'Receiving Dock Gateway', '10.40.12.101', 'ble/demo/gw-receiving', z1, isoAgo(3), isoAgo(2), 18, 22, now);
    insertGw.run('GW-STORAGE', 'Storage Aisle Gateway', '10.40.12.102', 'ble/demo/gw-storage', z2, isoAgo(4), isoAgo(2), 50, 22, now);
    insertGw.run('GW-DISPATCH', 'Dispatch Bay Gateway', '10.40.12.103', 'ble/demo/gw-dispatch', z3, isoAgo(2), isoAgo(1), 82, 22, now);

    const insertGwZone = db.prepare(
      "INSERT OR IGNORE INTO gateway_zones (gateway_id, zone_id, data_mode, created_at) VALUES (?, ?, 'DEMO', ?)"
    );
    insertGwZone.run('GW-RECEIVING', z1, now);
    insertGwZone.run('GW-STORAGE', z2, now);
    insertGwZone.run('GW-DISPATCH', z3, now);

    // 3. Beacons
    const insertBeacon = db.prepare(`
      INSERT INTO beacons (beacon_id, device_model, battery_level, advertising_interval_ms, imu_available, firmware_supports_adv_config, status, last_seen_utc, signal_status, last_rssi, last_accel_x, last_accel_y, last_accel_z, last_temp_c, data_mode, created_at)
      VALUES (?, 'Demo BLE-IMU Tag v2', ?, 500, 1, 1, 'Active', ?, 'Strong', ?, ?, ?, 9.81, ?, 'DEMO', ?)
    `);
    insertBeacon.run('BLE-001', 92, isoAgo(3), -61, 0.08, 0.14, 21.4, now);
    insertBeacon.run('BLE-002', 88, isoAgo(2), -64, 0.02, 0.04, 21.8, now);
    insertBeacon.run('BLE-003', 84, isoAgo(4), -59, 0.11, 0.09, 22.1, now);
    insertBeacon.run('BLE-004', 95, isoAgo(2), -66, 0.01, 0.03, 21.2, now);
    insertBeacon.run('BLE-005', 79, isoAgo(3), -63, 0.05, 0.07, 22.0, now);

    // 4. Default Workflow
    const wfRes = db
      .prepare(`
        INSERT INTO workflows (name, asset_type, start_zone_id, destination_zone_id, expected_sequence_json, expected_dwell_json, max_duration_sec, sla_threshold_sec, is_active, data_mode, created_at)
        VALUES ('Standard Fulfillment Flow', 'All', ?, ?, ?, ?, 900, 720, 1, 'DEMO', ?)
      `)
      .run(
        z1,
        z3,
        JSON.stringify(['Receiving', 'Storage', 'Dispatch']),
        JSON.stringify({ Receiving: 180, Storage: 300, Dispatch: 120 }),
        now
      );
    const wfId = Number(wfRes.lastInsertRowid);
    const insertStep = db.prepare(
      'INSERT INTO workflow_steps (workflow_id, step_order, zone_id, expected_dwell_sec, max_dwell_sec) VALUES (?, ?, ?, ?, ?)'
    );
    insertStep.run(wfId, 1, z1, 180, 360);
    insertStep.run(wfId, 2, z2, 300, 540);
    insertStep.run(wfId, 3, z3, 120, 240);

    // 5. Assets
    const insertAsset = db.prepare(`
      INSERT INTO assets (asset_id, name, asset_type, beacon_id, current_zone_id, previous_zone_id, workflow_id, workflow_status, battery_level, zone_confidence, zone_entered_at_utc, last_seen_utc, last_rssi, movement_status, anomaly_status, anomaly_score, data_mode, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Normal', 6, 'DEMO', ?)
    `);
    insertAsset.run('CART-001', 'Material Cart A', 'Material Cart', 'BLE-001', z1, null, wfId, 'In Receiving', 92, 0.91, isoAgo(65), isoAgo(3), -61, 'Moving', now);
    insertAsset.run('CART-002', 'Material Cart B', 'Material Cart', 'BLE-002', z2, z1, wfId, 'In Storage', 88, 0.89, isoAgo(140), isoAgo(2), -64, 'Stationary', now);
    insertAsset.run('CART-003', 'Material Cart C', 'Material Cart', 'BLE-003', z3, z2, wfId, 'In Dispatch', 84, 0.93, isoAgo(45), isoAgo(4), -59, 'Stationary', now);
    insertAsset.run('TOTE-001', 'Storage Tote A', 'Storage Tote', 'BLE-004', z1, null, wfId, 'In Receiving', 95, 0.87, isoAgo(30), isoAgo(2), -66, 'Moving', now);
    insertAsset.run('TOTE-002', 'Storage Tote B', 'Storage Tote', 'BLE-005', z2, z1, wfId, 'In Storage', 79, 0.90, isoAgo(110), isoAgo(3), -63, 'Stationary', now);

    // 6. Asset Zone States & Initial Movement History & ETA Predictions
    const insertState = db.prepare(`
      INSERT INTO asset_zone_states (asset_id, current_zone_id, previous_zone_id, entered_at_utc, dwell_sec, zone_probabilities_json, confidence, updated_at_utc, data_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'DEMO')
    `);
    insertState.run('CART-001', z1, null, isoAgo(65), 65, JSON.stringify({ Receiving: 0.91, Storage: 0.07, Dispatch: 0.02 }), 0.91, now);
    insertState.run('CART-002', z2, z1, isoAgo(140), 140, JSON.stringify({ Receiving: 0.06, Storage: 0.89, Dispatch: 0.05 }), 0.89, now);
    insertState.run('CART-003', z3, z2, isoAgo(45), 45, JSON.stringify({ Receiving: 0.02, Storage: 0.05, Dispatch: 0.93 }), 0.93, now);
    insertState.run('TOTE-001', z1, null, isoAgo(30), 30, JSON.stringify({ Receiving: 0.87, Storage: 0.10, Dispatch: 0.03 }), 0.87, now);
    insertState.run('TOTE-002', z2, z1, isoAgo(110), 110, JSON.stringify({ Receiving: 0.05, Storage: 0.90, Dispatch: 0.05 }), 0.90, now);

    const insertMove = db.prepare(`
      INSERT INTO movement_history (asset_id, from_zone_id, to_zone_id, transition_ts_utc, dwell_in_prev_sec, confidence, is_expected, data_mode)
      VALUES (?, ?, ?, ?, ?, ?, 1, 'DEMO')
    `);
    insertMove.run('CART-001', null, z1, isoAgo(65), 0, 0.91);
    insertMove.run('CART-002', null, z1, isoAgo(320), 0, 0.90);
    insertMove.run('CART-002', z1, z2, isoAgo(140), 180, 0.89);
    insertMove.run('CART-003', null, z1, isoAgo(590), 0, 0.92);
    insertMove.run('CART-003', z1, z2, isoAgo(410), 180, 0.91);
    insertMove.run('CART-003', z2, z3, isoAgo(45), 365, 0.93);
    insertMove.run('TOTE-001', null, z1, isoAgo(30), 0, 0.87);
    insertMove.run('TOTE-002', null, z1, isoAgo(275), 0, 0.88);
    insertMove.run('TOTE-002', z1, z2, isoAgo(110), 165, 0.90);

    // Seed initial raw observations & normalized events so Data Explorer and charts start populated
    const insertRaw = db.prepare(`
      INSERT INTO raw_ble_observations (beacon_id, gateway_id, ts_utc, received_at_utc, rssi_dbm, accel_x, accel_y, accel_z, temp_c, battery, payload_json, is_duplicate, is_out_of_order, data_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, 9.81, 21.5, ?, ?, 0, 0, 'DEMO')
    `);
    const insertNorm = db.prepare(`
      INSERT INTO normalized_events (event_uid, asset_id, beacon_id, gateway_id, estimated_zone_id, zone_probabilities_json, zone_confidence, previous_zone_id, transition_label, dwell_duration_sec, ts_utc, data_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DEMO')
    `);

    const seedSamples: Array<[string, string, string, number, number | null, number, number, string, number]> = [
      ['BLE-001', 'GW-RECEIVING', 'CART-001', z1, null, -61, 92, 'Entered Receiving', 65],
      ['BLE-002', 'GW-STORAGE', 'CART-002', z2, z1, -64, 88, 'Receiving -> Storage', 140],
      ['BLE-003', 'GW-DISPATCH', 'CART-003', z3, z2, -59, 84, 'Storage -> Dispatch', 45],
      ['BLE-004', 'GW-RECEIVING', 'TOTE-001', z1, null, -66, 95, 'Entered Receiving', 30],
      ['BLE-005', 'GW-STORAGE', 'TOTE-002', z2, z1, -63, 79, 'Receiving -> Storage', 110],
    ];

    seedSamples.forEach(([bid, gwid, aid, zid, pzid, rssi, bat, label, dwell], idx) => {
      const ts = isoAgo(5 - idx);
      const payload = JSON.stringify({
        beacon_id: bid,
        gateway_id: gwid,
        ts_utc: ts,
        rssi_dbm: rssi,
        accel_x: 0.05,
        accel_y: 0.08,
        accel_z: 9.81,
        battery: bat,
        source: 'DEMO_SIMULATOR',
      });
      insertRaw.run(bid, gwid, ts, ts, rssi, 0.05, 0.08, bat, payload);
      const zName = zid === z1 ? 'Receiving' : zid === z2 ? 'Storage' : 'Dispatch';
      insertNorm.run(
        `EVT-SEED-${idx + 1}`,
        aid,
        bid,
        gwid,
        zid,
        JSON.stringify({ [zName]: 0.9 }),
        0.9,
        pzid,
        label,
        dwell,
        ts
      );
    });

    // Seed initial ETA predictions
    const insertEta = db.prepare(`
      INSERT INTO eta_predictions (asset_id, current_zone_id, predicted_dispatch_sec, interval_low_sec, interval_high_sec, estimated_arrival_utc, delay_risk, sla_status, reason, model_version, is_baseline_estimate, feature_snapshot_json, updated_at_utc, data_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'eta-baseline-v1.1', 1, ?, ?, 'DEMO')
    `);
    insertEta.run('CART-001', z1, 415, 330, 520, new Date(nowMs + 415000).toISOString(), 'Low', 'On Track', 'Nominal progression through Receiving; expected Storage dwell 300s.', JSON.stringify({ dwell: 65, zone: 'Receiving' }), now);
    insertEta.run('CART-002', z2, 160, 120, 230, new Date(nowMs + 160000).toISOString(), 'Low', 'On Track', '140s elapsed in Storage (expected 300s).', JSON.stringify({ dwell: 140, zone: 'Storage' }), now);
    insertEta.run('CART-003', z3, 0, 0, 0, now, 'Low', 'On Track', 'Arrived at Dispatch destination zone.', JSON.stringify({ dwell: 45, zone: 'Dispatch' }), now);
    insertEta.run('TOTE-001', z1, 450, 360, 560, new Date(nowMs + 450000).toISOString(), 'Low', 'On Track', 'Recently arrived in Receiving; baseline transition estimate.', JSON.stringify({ dwell: 30, zone: 'Receiving' }), now);
    insertEta.run('TOTE-002', z2, 190, 145, 265, new Date(nowMs + 190000).toISOString(), 'Low', 'On Track', '110s elapsed in Storage (expected 300s).', JSON.stringify({ dwell: 110, zone: 'Storage' }), now);

    // Seed Sandbox integrations for DEMO
    db.prepare(`
      INSERT INTO integration_configs (name, category, adapter_type, endpoint_url, auth_method, credentials_masked, status, data_mapping_json, retry_count, timeout_ms, last_sync_utc, is_sandbox, data_mode)
      VALUES
      ('Demo Simulator Stream', 'BLE Gateway', 'WEBSOCKET', 'sim://internal/demo-engine', 'none', '', 'Connected', '{"mode":"simulated"}', 3, 2000, ?, 1, 'DEMO'),
      ('Sandbox Warehouse WMS', 'WMS', 'HTTP_REST', 'https://sandbox.wms.local/api/v1/assets', 'api_key', '••••••••demo', 'Sandbox Ready', '{"sync_direction":"read_only"}', 3, 5000, ?, 1, 'DEMO'),
      ('Sandbox ERP Dispatch Hook', 'ERP', 'HTTP_REST', 'https://sandbox.erp.local/hooks/dispatch', 'bearer', '••••••••erp1', 'Sandbox Ready', '{"events":["workflow_completed","sla_breach"]}', 2, 4000, ?, 1, 'DEMO')
    `).run(now, now, now);
  });

  tx();
  bumpDbMutationEpoch();
}

function initializeSchemaAndSeed() {
  runMigrations();
  seedRolesAndUsers();
  seedModelsAndSettings();
  seedLiveStructureIfEmpty();
  const demoZoneCount = (
    db.prepare("SELECT COUNT(*) as c FROM zones WHERE data_mode = 'DEMO'").get() as { c: number }
  ).c;
  if (demoZoneCount === 0) {
    resetDemoData();
  }
}

export function initDatabase() {
  if (databaseBackend === 'sqlite') {
    initializeSchemaAndSeed();
    return;
  }
  db.transaction(() => {
    db.exec("SET LOCAL lock_timeout = '2500ms'");
    db.exec('SELECT pg_advisory_xact_lock(735031182)');
    initializeSchemaAndSeed();
  })();
}
