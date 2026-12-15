import { db, resetDemoData } from './db.ts';
import { DEMO_CRITICAL_BATTERY_PERCENT } from '../lib/telemetryThresholds.ts';
import { processObservation, createAlertWithCooldown, getBatteryThresholds } from './analytics.ts';
import { realtimeHub } from './realtime.ts';
import type { DemoScenarioId, SimulatorStatus } from '../types/index.ts';

interface SimAssetPlan {
  assetId: string;
  beaconId: string;
  route: string[]; // zone names
  stepIdx: number;
  ticksInStep: number;
  ticksPerStep: number;
  lowBatteryInjected?: boolean;
  irregularImu?: boolean;
}

class DemoSimulator {
  private timer: NodeJS.Timeout | null = null;
  private status: 'running' | 'paused' | 'stopped' = 'stopped';
  private speed: 0.5 | 1 | 2 | 5 = 1;
  private scenario: DemoScenarioId = 'normal_workflow';
  private autoAnomalies = false;
  private activeAssetsCount = 5;
  private activeGatewaysCount = 3;
  private tickCount = 0;
  private lastTickUtc: string | null = null;
  private assetPlans: Map<string, SimAssetPlan> = new Map();

  getState(): SimulatorStatus {
    return {
      status: this.status,
      speed: this.speed,
      scenario: this.scenario,
      autoAnomalies: this.autoAnomalies,
      activeAssetsCount: this.activeAssetsCount,
      activeGatewaysCount: this.activeGatewaysCount,
      tickCount: this.tickCount,
      lastTickUtc: this.lastTickUtc,
    };
  }

  private broadcastState() {
    realtimeHub.broadcast('simulator:status', this.getState(), 'DEMO');
  }

  private ensurePlansInitialized() {
    if (this.assetPlans.size > 0) return;
    const assets = db
      .prepare("SELECT asset_id, beacon_id FROM assets WHERE data_mode = 'DEMO' ORDER BY asset_id ASC")
      .all() as Array<{ asset_id: string; beacon_id: string | null }>;

    assets.forEach((a, i) => {
      if (!a.beacon_id) return;
      this.assetPlans.set(a.asset_id, {
        assetId: a.asset_id,
        beaconId: a.beacon_id,
        route: ['Receiving', 'Storage', 'Dispatch'],
        stepIdx: i % 3,
        ticksInStep: 0,
        ticksPerStep: 6,
      });
    });
  }

  private scheduleNextTick() {
    if (this.timer) clearTimeout(this.timer);
    if (this.status !== 'running') return;
    const intervalMs = Math.max(350, Math.round(2000 / this.speed));
    this.timer = setTimeout(() => {
      this.runTick().catch((err) => console.error('Demo simulator tick error:', err));
    }, intervalMs);
  }

  start(options?: Partial<SimulatorStatus>) {
    if (options?.speed) this.speed = options.speed;
    if (options?.scenario) this.scenario = options.scenario;
    if (options?.autoAnomalies !== undefined) this.autoAnomalies = options.autoAnomalies;
    if (options?.activeAssetsCount) this.activeAssetsCount = Math.min(5, Math.max(1, options.activeAssetsCount));
    if (options?.activeGatewaysCount) this.activeGatewaysCount = Math.min(3, Math.max(1, options.activeGatewaysCount));

    this.ensurePlansInitialized();
    this.applyGatewayCount();
    this.status = 'running';
    this.broadcastState();
    this.scheduleNextTick();
    return this.getState();
  }

  pause() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.status = 'paused';
    this.broadcastState();
    return this.getState();
  }

  resume() {
    if (this.status === 'paused') {
      this.status = 'running';
      this.broadcastState();
      this.scheduleNextTick();
    }
    return this.getState();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.status = 'stopped';
    this.broadcastState();
    return this.getState();
  }

  reset() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.status = 'stopped';
    this.tickCount = 0;
    this.lastTickUtc = null;
    this.assetPlans.clear();
    resetDemoData();
    this.ensurePlansInitialized();
    this.broadcastState();
    realtimeHub.broadcast('demo:reset', { ts: new Date().toISOString() }, 'DEMO');
    return this.getState();
  }

  replay() {
    const savedScenario = this.scenario;
    const savedSpeed = this.speed;
    this.reset();
    this.scenario = savedScenario;
    this.speed = savedSpeed;
    this.injectScenario(savedScenario);
    return this.start();
  }

  updateConfig(cfg: Partial<SimulatorStatus>) {
    if (cfg.speed && [0.5, 1, 2, 5].includes(cfg.speed)) {
      this.speed = cfg.speed;
    }
    if (cfg.scenario) {
      this.scenario = cfg.scenario;
    }
    if (cfg.autoAnomalies !== undefined) {
      this.autoAnomalies = cfg.autoAnomalies;
    }
    if (cfg.activeAssetsCount !== undefined) {
      this.activeAssetsCount = Math.min(5, Math.max(1, cfg.activeAssetsCount));
    }
    if (cfg.activeGatewaysCount !== undefined) {
      this.activeGatewaysCount = Math.min(3, Math.max(1, cfg.activeGatewaysCount));
      this.applyGatewayCount();
    }
    this.broadcastState();
    if (this.status === 'running') {
      this.scheduleNextTick();
    }
    return this.getState();
  }

  private applyGatewayCount() {
    const gws = db
      .prepare("SELECT gateway_id FROM gateways WHERE data_mode = 'DEMO' ORDER BY id ASC")
      .all() as Array<{ gateway_id: string }>;

    gws.forEach((gw, idx) => {
      if (idx < this.activeGatewaysCount) {
        db.prepare("UPDATE gateways SET status = 'Online', connection_error = NULL WHERE gateway_id = ? AND data_mode = 'DEMO'").run(gw.gateway_id);
      } else {
        db.prepare("UPDATE gateways SET status = 'Offline', connection_error = 'Simulated gateway offline (active count limit)' WHERE gateway_id = ? AND data_mode = 'DEMO'").run(gw.gateway_id);
      }
    });
  }

  async injectScenario(scenarioId: DemoScenarioId) {
    this.scenario = scenarioId;
    this.ensurePlansInitialized();
    const now = new Date().toISOString();

    // Ensure staging zone exists if detour is triggered
    if (scenarioId === 'unexpected_detour') {
      const staging = db
        .prepare("SELECT id FROM zones WHERE name = 'Quarantine Staging' AND data_mode = 'DEMO'")
        .get() as { id: number } | undefined;
      if (!staging) {
        db.prepare(
          `INSERT INTO zones (zone_code, name, description, zone_type, expected_dwell_sec, max_dwell_sec, status, layout_x, layout_y, layout_w, layout_h, data_mode, created_at)
           VALUES ('ZONE-04', 'Quarantine Staging', 'Exception hold area for route detour testing', 'Quarantine', 120, 240, 'Active', 36, 72, 28, 22, 'DEMO', ?)`
        ).run(now);
      }
    }

    switch (scenarioId) {
      case 'normal_workflow': {
        this.activeGatewaysCount = 3;
        this.applyGatewayCount();
        const plan = this.assetPlans.get('CART-001');
        if (plan) {
          plan.route = ['Receiving', 'Storage', 'Dispatch'];
          plan.stepIdx = 0;
          plan.ticksInStep = 4;
          plan.ticksPerStep = 5;
          plan.irregularImu = false;
          plan.lowBatteryInjected = false;
        }
        break;
      }

      case 'unexpected_return': {
        const plan = this.assetPlans.get('CART-002');
        if (plan) {
          // Force immediate transition Storage -> Receiving -> Storage -> Dispatch
          plan.route = ['Receiving', 'Storage', 'Receiving', 'Storage', 'Dispatch'];
          plan.stepIdx = 1; // currently in Storage
          plan.ticksInStep = plan.ticksPerStep; // advance next tick to Receiving!
        }
        // Emit immediate observation showing return to Receiving
        await processObservation(
          {
            beacon_id: 'BLE-002',
            gateway_id: 'GW-RECEIVING',
            ts_utc: now,
            rssi_dbm: -56,
            accel_x: 0.42,
            accel_y: 0.31,
            accel_z: 9.85,
            battery: 87,
            source: 'DEMO_SIMULATOR',
          },
          'DEMO'
        );
        break;
      }

      case 'extended_dwell': {
        const storageZone = db
          .prepare("SELECT id, max_dwell_sec FROM zones WHERE name = 'Storage' AND data_mode = 'DEMO'")
          .get() as { id: number; max_dwell_sec: number } | undefined;
        if (storageZone) {
          const overdueEnteredAt = new Date(Date.now() - (storageZone.max_dwell_sec + 185) * 1000).toISOString();
          db.prepare(
            "UPDATE assets SET current_zone_id = ?, zone_entered_at_utc = ? WHERE asset_id = 'CART-002' AND data_mode = 'DEMO'"
          ).run(storageZone.id, overdueEnteredAt);
          await processObservation(
            {
              beacon_id: 'BLE-002',
              gateway_id: 'GW-STORAGE',
              ts_utc: now,
              rssi_dbm: -58,
              accel_x: 0.01,
              accel_y: 0.02,
              accel_z: 9.81,
              battery: 86,
              source: 'DEMO_SIMULATOR',
            },
            'DEMO'
          );
        }
        break;
      }

      case 'unexpected_detour': {
        // Skip Storage directly from Receiving -> Dispatch OR enter Quarantine
        const plan = this.assetPlans.get('CART-001');
        if (plan) {
          plan.route = ['Receiving', 'Dispatch', 'Storage', 'Dispatch'];
          plan.stepIdx = 0;
          plan.ticksInStep = 0;
        }
        await processObservation(
          {
            beacon_id: 'BLE-001',
            gateway_id: 'GW-DISPATCH',
            ts_utc: now,
            rssi_dbm: -55,
            accel_x: 0.55,
            accel_y: 0.28,
            accel_z: 9.9,
            battery: 91,
            source: 'DEMO_SIMULATOR',
          },
          'DEMO'
        );
        break;
      }

      case 'gateway_disconnection': {
        this.activeGatewaysCount = 2;
        db.prepare(
          "UPDATE gateways SET status = 'Offline', connection_error = 'Simulated Ethernet link loss on GW-STORAGE' WHERE gateway_id = 'GW-STORAGE' AND data_mode = 'DEMO'"
        ).run();
        createAlertWithCooldown({
          alertType: 'Gateway Offline',
          severity: 'Critical',
          title: 'Gateway Offline: GW-STORAGE',
          message: 'Simulated gateway GW-STORAGE disconnected. Zone confidence in Storage is degraded; missing packets will not trigger movement.',
          gatewayId: 'GW-STORAGE',
          cooldownKey: 'gw_offline:GW-STORAGE',
          dataMode: 'DEMO',
        });
        // Update CART-002 uncertainty directly without fabricating movement
        db.prepare(
          "UPDATE assets SET zone_confidence = 0.42, uncertainty_reason = 'GW-STORAGE offline — missing gateway telemetry; movement unconfirmed' WHERE asset_id = 'CART-002' AND data_mode = 'DEMO'"
        ).run();
        break;
      }

      case 'multi_asset_congestion': {
        const storageGw = 'GW-STORAGE';
        for (const [idx, bid] of ['BLE-001', 'BLE-002', 'BLE-004', 'BLE-005'].entries()) {
          await processObservation(
            {
              beacon_id: bid,
              gateway_id: storageGw,
              ts_utc: new Date(Date.now() + idx * 50).toISOString(),
              rssi_dbm: -57 - idx,
              accel_x: 0.04,
              accel_y: 0.03,
              accel_z: 9.81,
              battery: 88 - idx * 2,
              source: 'DEMO_SIMULATOR',
            },
            'DEMO'
          );
        }
        break;
      }

      case 'low_beacon_battery': {
        const plan = this.assetPlans.get('CART-002');
        if (plan) plan.lowBatteryInjected = true;
        await processObservation(
          {
            beacon_id: 'BLE-002',
            gateway_id: 'GW-STORAGE',
            ts_utc: now,
            rssi_dbm: -64,
            accel_x: 0.02,
            accel_y: 0.01,
            accel_z: 9.81,
            battery: Math.min(DEMO_CRITICAL_BATTERY_PERCENT, getBatteryThresholds().critical - 1),
            source: 'DEMO_SIMULATOR',
          },
          'DEMO'
        );
        break;
      }

      case 'irregular_movement': {
        const plan = this.assetPlans.get('TOTE-001');
        if (plan) plan.irregularImu = true;
        await processObservation(
          {
            beacon_id: 'BLE-004',
            gateway_id: 'GW-RECEIVING',
            ts_utc: now,
            rssi_dbm: -74,
            accel_x: 4.85,
            accel_y: -3.92,
            accel_z: 14.4,
            battery: 93,
            source: 'DEMO_SIMULATOR',
          },
          'DEMO'
        );
        break;
      }
    }

    this.broadcastState();
    realtimeHub.broadcast('scenario:injected', { scenario: scenarioId }, 'DEMO');
    return this.getState();
  }

  private async runTick() {
    if (this.status !== 'running') return;
    this.tickCount += 1;
    this.lastTickUtc = new Date().toISOString();
    this.ensurePlansInitialized();

    const onlineGateways = db
      .prepare(
        `SELECT g.gateway_id, z.name as zone_name FROM gateways g
         LEFT JOIN zones z ON z.id = g.assigned_zone_id
         WHERE g.data_mode = 'DEMO' AND g.status = 'Online'`
      )
      .all() as Array<{ gateway_id: string; zone_name: string | null }>;

    const gwByZone = new Map<string, string>();
    for (const g of onlineGateways) {
      if (g.zone_name) gwByZone.set(g.zone_name, g.gateway_id);
    }

    const activePlans = Array.from(this.assetPlans.values()).slice(0, this.activeAssetsCount);

    for (const plan of activePlans) {
      plan.ticksInStep += 1;
      if (plan.ticksInStep >= plan.ticksPerStep) {
        plan.ticksInStep = 0;
        if (this.scenario === 'extended_dwell' && plan.assetId === 'CART-002' && plan.route[plan.stepIdx] === 'Storage') {
          // Hold in storage for extended dwell demo
        } else {
          plan.stepIdx = (plan.stepIdx + 1) % plan.route.length;
        }
      }

      // Optional auto-anomaly injection every 15 ticks
      if (this.autoAnomalies && this.tickCount % 15 === 0 && plan.assetId === 'CART-001') {
        plan.route = ['Receiving', 'Storage', 'Receiving', 'Storage', 'Dispatch'];
      }

      const targetZoneName = plan.route[plan.stepIdx] || 'Receiving';
      const targetGw = gwByZone.get(targetZoneName);
      if (!targetGw) {
        // Gateway for this zone is offline; do NOT emit fake observation from that gateway!
        continue;
      }

      const jitter = Math.round((Math.random() - 0.5) * 6);
      const primaryRssi = -59 + jitter;
      const isMoving = plan.ticksInStep === 0 || plan.ticksInStep === 1;
      const accelX = plan.irregularImu ? Number((Math.random() * 6 - 3).toFixed(2)) : isMoving ? Number((0.35 + Math.random() * 0.4).toFixed(2)) : 0.02;
      const accelY = plan.irregularImu ? Number((Math.random() * 6 - 3).toFixed(2)) : isMoving ? Number((0.25 + Math.random() * 0.3).toFixed(2)) : 0.03;
      const accelZ = plan.irregularImu ? Number((13.5 + Math.random() * 2.5).toFixed(2)) : 9.81;

      const beaconRow = db
        .prepare("SELECT battery_level FROM beacons WHERE beacon_id = ? AND data_mode = 'DEMO'")
        .get(plan.beaconId) as { battery_level: number | null } | undefined;
      const battery = plan.lowBatteryInjected
        ? Math.min(DEMO_CRITICAL_BATTERY_PERCENT, getBatteryThresholds().critical - 1)
        : Math.max(15, (beaconRow?.battery_level ?? 90) - (this.tickCount % 25 === 0 ? 1 : 0));

      await processObservation(
        {
          beacon_id: plan.beaconId,
          gateway_id: targetGw,
          ts_utc: new Date().toISOString(),
          rssi_dbm: primaryRssi,
          accel_x: accelX,
          accel_y: accelY,
          accel_z: accelZ,
          temp_c: Number((21.2 + Math.random() * 1.1).toFixed(1)),
          battery,
          source: 'DEMO_SIMULATOR',
        },
        'DEMO'
      );
    }

    this.broadcastState();
    this.scheduleNextTick();
  }
}

export const demoSimulator = new DemoSimulator();
