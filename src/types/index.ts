export type DataMode = 'DEMO' | 'LIVE';

export type RoleName = 'Administrator' | 'Warehouse Manager' | 'Operator' | 'Analyst' | 'Viewer';

export interface Role {
  id: number;
  name: RoleName;
  description: string;
  permissions: string[];
}

export interface User {
  id: number;
  username: string;
  email: string;
  full_name: string;
  role_id: number;
  role_name: RoleName;
  permissions: string[];
  is_active: boolean;
  created_at: string;
  last_login_at: string | null;
}

export interface Zone {
  id: number;
  zone_code: string;
  name: string;
  description: string;
  zone_type: 'Receiving' | 'Storage' | 'Dispatch' | 'Staging' | 'Quarantine' | 'Other';
  expected_dwell_sec: number;
  max_dwell_sec: number;
  status: 'Active' | 'Inactive' | 'Maintenance';
  layout_x: number;
  layout_y: number;
  layout_w: number;
  layout_h: number;
  data_mode: DataMode;
  created_at: string;
  gateway_count?: number;
  asset_count?: number;
  gateways?: string[];
}

export type GatewayProtocol = 'MQTT' | 'HTTP_REST' | 'WEBSOCKET' | 'VENDOR_SDK';
export type GatewayStatus =
  | 'ONLINE'
  | 'CONNECTING'
  | 'OFFLINE'
  | 'ERROR'
  | 'UNKNOWN'
  | 'Online'
  | 'Offline'
  | 'Connecting'
  | 'Warning'
  | 'Stale Data';

export interface Gateway {
  id: number;
  gateway_id: string;
  name: string;
  location?: string;
  ip_address: string;
  protocol: GatewayProtocol;
  port: number;
  auth_type: 'none' | 'basic' | 'bearer' | 'api_key';
  has_credentials?: boolean;
  mqtt_broker: string | null;
  mqtt_topic: string | null;
  http_endpoint: string | null;
  timeout_ms: number;
  refresh_interval_ms: number;
  heartbeat_interval_ms: number;
  assigned_zone_id: number | null;
  assigned_zone_ids?: number[];
  assigned_zone_name?: string | null;
  assigned_zone_names?: string[];
  assigned_zone_code?: string | null;
  assigned_zone_codes?: string[];
  status: GatewayStatus;
  last_heartbeat_utc: string | null;
  last_data_utc: string | null;
  last_success_utc?: string | null;
  last_error_utc?: string | null;
  last_rssi?: number | null;
  received_packets?: number;
  rejected_packets?: number;
  auto_reconnect?: number;
  obs_per_min: number;
  firmware_version: string | null;
  layout_x: number;
  layout_y: number;
  connection_error: string | null;
  data_mode: DataMode;
  created_at: string;
}

export interface GatewayConnectionLog {
  id: number;
  gateway_id: string;
  event_type: string;
  status: string;
  message: string;
  details_json: string | null;
  latency_ms: number | null;
  data_mode: DataMode;
  created_at_utc: string;
}

export interface Beacon {
  id: number;
  beacon_id: string;
  device_model: string;
  battery_level: number | null;
  advertising_interval_ms: number;
  imu_available: boolean;
  firmware_supports_adv_config: boolean;
  status: 'Active' | 'Maintenance' | 'Retired' | 'Stale' | 'Low Battery';
  last_seen_utc: string | null;
  signal_status: 'Strong' | 'Moderate' | 'Weak' | 'Stale' | 'No Signal';
  last_rssi: number | null;
  last_accel_x: number | null;
  last_accel_y: number | null;
  last_accel_z: number | null;
  last_temp_c: number | null;
  assigned_asset_id?: string | null;
  assigned_asset_name?: string | null;
  data_mode: DataMode;
  created_at: string;
}

export interface Asset {
  id: number;
  asset_id: string;
  name: string;
  asset_type: 'Material Cart' | 'Storage Tote' | 'Pallet Jack' | 'Reusable Container';
  beacon_id: string | null;
  current_zone_id: number | null;
  current_zone_name?: string | null;
  current_zone_code?: string | null;
  previous_zone_id: number | null;
  previous_zone_name?: string | null;
  workflow_id: number | null;
  workflow_name?: string | null;
  workflow_status: 'Idle' | 'In Receiving' | 'In Storage' | 'In Dispatch' | 'Completed' | 'Delayed' | 'Anomaly';
  battery_level: number | null;
  zone_confidence: number;
  confidence_category?: ConfidenceCategory;
  uncertainty_reason?: string | null;
  zone_entered_at_utc: string | null;
  dwell_sec?: number;
  last_seen_utc: string | null;
  last_rssi: number | null;
  movement_status: 'Stationary' | 'Moving' | 'Irregular' | 'Unknown';
  anomaly_status: 'Normal' | 'Warning' | 'Anomaly' | 'Critical';
  anomaly_score: number;
  location_uncertainty?: string | null;
  track_anomaly_score?: number;
  route_likelihood?: number;
  is_shared_beacon_allowed: boolean;
  zone_probabilities?: Record<string, number>;
  expected_next_zone?: string | null;
  data_mode: DataMode;
  created_at: string;
}

export interface Workflow {
  id: number;
  name: string;
  asset_type: string;
  start_zone_id: number;
  destination_zone_id: number;
  expected_sequence: string[];
  expected_dwell: Record<string, number>;
  max_duration_sec: number;
  sla_threshold_sec: number;
  is_active: boolean;
  data_mode: DataMode;
  created_at: string;
}

export interface RawObservation {
  id: number;
  beacon_id: string;
  gateway_id: string;
  ts_utc: string;
  raw_timestamp?: string | null;
  received_at_utc: string;
  rssi_dbm: number;
  accel_x: number | null;
  accel_y: number | null;
  accel_z: number | null;
  temp_c: number | null;
  battery: number | null;
  tag_type?: number | null;
  source_endpoint?: string | null;
  payload_json: string;
  is_duplicate: boolean;
  is_out_of_order: boolean;
  is_test_packet?: boolean | number;
  data_mode: DataMode;
}

export interface NormalizedEvent {
  id: number;
  event_uid: string;
  asset_id: string | null;
  beacon_id: string;
  gateway_id: string;
  estimated_zone_id: number | null;
  estimated_zone_name?: string | null;
  zone_probabilities_json: string;
  zone_confidence: number;
  previous_zone_id: number | null;
  previous_zone_name?: string | null;
  transition_label: string;
  dwell_duration_sec: number;
  ts_utc: string;
  data_mode: DataMode;
}

export interface MovementHistoryItem {
  id: number;
  asset_id: string;
  from_zone_id: number | null;
  from_zone_name?: string | null;
  to_zone_id: number | null;
  to_zone_name?: string | null;
  transition_ts_utc: string;
  dwell_in_prev_sec: number;
  confidence: number;
  is_expected: boolean;
  data_mode: DataMode;
}

export type AnomalySeverity = 'Low' | 'Medium' | 'High' | 'Critical';
export type AnomalyStatus = 'Open' | 'Acknowledged' | 'Under Investigation' | 'Resolved' | 'Dismissed';

export interface Anomaly {
  id: number;
  anomaly_uid: string;
  asset_id: string;
  anomaly_type: string;
  category: string;
  detection_ts_utc: string;
  current_zone_id: number | null;
  current_zone_name?: string | null;
  expected_zone_id: number | null;
  expected_zone_name?: string | null;
  expected_route: string[];
  actual_route: string[];
  anomaly_score: number;
  markov_score: number;
  rules_score: number;
  severity: AnomalySeverity;
  status: AnomalyStatus;
  model_version: string;
  explanation: string;
  trigger_condition?: string | null;
  confidence_score?: number;
  confidence_category?: ConfidenceCategory;
  abstention_reason?: string | null;
  supporting_obs: unknown[];
  uncertainty_note: string | null;
  recommended_action: string;
  assigned_to_user_id: number | null;
  assigned_to_username?: string | null;
  resolution_note: string | null;
  data_mode: DataMode;
}

export interface EtaPrediction {
  training_sample_count?: number;
  stage_sample_count?: number;
  conditional_on_zone?: boolean;
  receiving_stage_forecast?: {
    remaining_seconds: number;
    comparable_samples: number;
    model_version: string;
    heldout_mae_seconds: number;
    heldout_trip_count: number;
  } | null;
  id: number;
  asset_id: string;
  asset_name?: string;
  asset_type?: string;
  current_zone_id: number | null;
  current_zone_name?: string | null;
  predicted_dispatch_sec: number;
  interval_low_sec: number;
  interval_high_sec: number;
  estimated_arrival_utc: string;
  delay_risk: 'Low' | 'Medium' | 'High' | 'Data Insufficient';
  sla_status: 'On Track' | 'At Risk' | 'Breached' | 'Data Insufficient';
  reason: string;
  model_version: string;
  is_baseline_estimate: boolean;
  is_data_insufficient?: boolean;
  quantile_method?: string;
  feature_snapshot: Record<string, unknown>;
  updated_at_utc: string;
  data_mode: DataMode;
}

export interface CongestionPrediction {
  historical_days?: number;
  historical_windows?: number;
  id: number;
  zone_id: number;
  zone_name?: string;
  zone_code?: string;
  occupancy_count: number;
  avg_dwell_sec: number;
  dwell_p50_sec?: number;
  dwell_p90_sec?: number;
  occupancy_trend?: string;
  uncertainty_label?: string;
  source_type?: string;
  arrival_rate_per_hr: number;
  departure_rate_per_hr: number;
  congestion_risk: 'Low' | 'Moderate' | 'High' | 'Critical';
  forecast_5m_count: number;
  forecast_10m_count: number;
  contributing_assets: string[];
  is_simulated_forecast: boolean;
  model_version: string;
  ts_utc: string;
  data_mode: DataMode;
}

export interface AlertItem {
  id: number;
  alert_uid: string;
  alert_type: string;
  severity: AnomalySeverity;
  title: string;
  message: string;
  trigger_condition?: string | null;
  confidence_category?: ConfidenceCategory | null;
  asset_id: string | null;
  gateway_id: string | null;
  beacon_id: string | null;
  zone_id: number | null;
  status: 'Active' | 'Acknowledged' | 'Resolved';
  assigned_to_user_id: number | null;
  acknowledged_by: string | null;
  acknowledged_at_utc: string | null;
  created_at_utc: string;
  data_mode: DataMode;
}

export interface OperatorAction {
  id: number;
  entity_type: string;
  entity_id: string;
  action_type: string;
  actor_user_id: number | null;
  actor_username: string;
  comment: string | null;
  metadata_json: string | null;
  created_at_utc: string;
  data_mode: DataMode;
}

export interface ModelVersion {
  id: number;
  model_name: string;
  version: string;
  model_type: string;
  description: string;
  calibration_notes: string;
  status: 'Active' | 'Baseline' | 'Experimental' | 'Archived';
  is_active: boolean;
  created_at_utc: string;
}

export interface AuditLog {
  id: number;
  user_id: number | null;
  username: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  details_json: string | null;
  ip_address: string | null;
  data_mode: DataMode;
  created_at_utc: string;
}

export type DemoScenarioId =
  | 'normal_workflow'
  | 'unexpected_return'
  | 'extended_dwell'
  | 'unexpected_detour'
  | 'out_of_sequence_dispatch'
  | 'gateway_disconnection'
  | 'multi_asset_congestion'
  | 'low_beacon_battery'
  | 'irregular_movement';

export type ResilienceScenarioId =
  | 'normal_operation'
  | 'one_gateway_offline'
  | 'multiple_gateways_offline'
  | 'delayed_observations'
  | 'out_of_order_packets'
  | 'duplicate_packets'
  | 'missing_beacon_observations'
  | 'clock_drift'
  | 'variable_rssi'
  | 'adjacent_zone_interference';

export interface SimulatorStatus {
  status: 'running' | 'paused' | 'stopped';
  speed: 0.5 | 1 | 2 | 5;
  scenario: DemoScenarioId;
  resilienceMode?: ResilienceScenarioId;
  autoAnomalies: boolean;
  activeAssetsCount: number;
  activeGatewaysCount: number;
  tickCount: number;
  lastTickUtc: string | null;
}

export interface GroundTruthSession {
  id: number;
  session_id: string;
  title: string;
  scenario: string;
  observer_identity: string;
  source_type: 'manual' | 'ir_break_beam' | 'csv_import' | 'camera_adapter' | 'mixed';
  assets: string[];
  gateway_config: unknown[];
  gateways_status: Record<string, string>;
  notes: string;
  failure_conditions: string;
  camera_consent_verified: boolean;
  camera_privacy_policy: string;
  started_at_utc: string;
  ended_at_utc: string | null;
  observation_count?: number;
  label_count?: number;
  data_mode: DataMode;
  created_at: string;
}

export interface GroundTruthObservation {
  id: number;
  session_id: string;
  asset_id: string;
  actual_zone_id: number | null;
  actual_zone_name: string;
  entry_ts_utc: string;
  exit_ts_utc: string | null;
  observed_sequence: string[];
  observer_identity: string;
  source_method: 'manual' | 'ir_break_beam' | 'csv_import' | 'camera_adapter';
  confidence_note: string;
  data_mode: DataMode;
  created_at: string;
}

export interface GroundTruthLabel {
  id: number;
  session_id: string;
  asset_id: string;
  label_category: string;
  expected_zone_name: string | null;
  actual_zone_name: string;
  anomaly_category: string;
  is_anomaly: boolean;
  start_ts_utc: string;
  end_ts_utc: string | null;
  notes: string;
  data_mode: DataMode;
  created_at: string;
}

export interface ZoneAccuracyReport {
  status: 'Evaluated' | 'Not evaluated';
  sample_count: number;
  overall_accuracy: number | null;
  correct_count: number;
  incorrect_count: number;
  unknown_count: number;
  gateway_availability_pct: number | null;
  zones: string[];
  confusion_matrix: number[][];
  per_zone_metrics: Array<{
    zone: string;
    support: number;
    precision: number | null;
    recall: number | null;
    f1: number | null;
  }>;
  note?: string;
}

export interface ModelEvaluationRun {
  id: number;
  eval_uid: string;
  evaluation_domain: 'zone_inference' | 'route_anomaly' | 'eta_prediction' | 'congestion_forecast' | 'route_optimization';
  model_version: string;
  dataset_version: string;
  session_filter: string;
  scenario: string;
  data_source: string;
  train_count: number;
  val_count: number;
  test_count: number;
  sample_count: number;
  status: 'Evaluated' | 'Not evaluated' | 'Insufficient data';
  report: Record<string, unknown>;
  data_mode: DataMode;
  trained_at_utc: string | null;
  evaluated_at_utc: string;
}

export interface TrackAnomalyEvaluation {
  asset_id: string;
  expected_route: string[];
  actual_route: string[];
  transition_probabilities: Array<{ from: string; to: string; probability: number; log_risk: number; is_expected: boolean }>;
  route_likelihood: number;
  track_anomaly_score: number;
  max_transition_risk: number;
  unexpected_transitions_count: number;
  dwell_deviation_sec: number;
  detected_categories: string[];
  rules_score: number;
  markov_score: number;
  score_note: string;
}

export interface GatewayResilienceMetric {
  gateway_id: string;
  name: string;
  status: GatewayStatus;
  assigned_zone_name: string | null;
  uptime_sec: number;
  downtime_sec: number;
  last_comm_utc: string | null;
  data_freshness_sec: number | null;
  is_degraded: boolean;
  total_packets: number;
  duplicate_packets: number;
  out_of_order_packets: number;
  missing_packet_events: number;
  packet_loss_pct: number;
  avg_observation_delay_ms: number;
  max_observation_delay_ms: number;
  rssi_jitter_db: number;
  adjacent_interference_events: number;
}

export interface RouteEdge {
  id: number;
  from_zone_id: number;
  from_zone_name?: string;
  to_zone_id: number;
  to_zone_name?: string;
  distance_meters: number;
  base_travel_sec: number;
  is_available: boolean;
  is_maintenance: boolean;
  congestion_penalty_sec: number;
  notes: string;
  data_mode: DataMode;
}

export interface UtilizationRecommendation {
  id: number;
  request_uid: string;
  requested_by: string;
  asset_type: string;
  quantity_requested: number;
  target_zone_name: string;
  target_time_utc: string;
  max_dwell_constraint_sec: number;
  ranked_candidates: Array<{
    asset_id: string;
    name: string;
    asset_type: string;
    current_zone: string;
    availability_status: string;
    idle_duration_sec: number;
    utilization_pct: number;
    score: number;
    rationale: string;
  }>;
  selected_asset_ids: string[];
  model_version: string;
  status: 'Pending Approval' | 'Approved' | 'Rejected';
  approved_by: string | null;
  approved_at_utc: string | null;
  notes: string;
  created_at: string;
}

export interface UnifiedAssetAnalyticsResponse {
  asset_id: string;
  data_mode: DataMode;
  current_zone: string | null;
  zone_probabilities: Record<string, number> | null;
  location_uncertainty: 'Low' | 'Medium' | 'High' | 'Critical' | null;
  dwell_sec: number | null;
  expected_route: string[] | null;
  actual_route: string[] | null;
  anomaly_score: number | null;
  anomaly_score_type: 'uncalibrated_risk_index';
  anomaly_type: string | null;
  anomaly_reasons: string[];
  eta_dispatch_sec: number | null;
  eta_interval_low_sec: number | null;
  eta_interval_high_sec: number | null;
  delay_risk: 'Low' | 'Medium' | 'High' | null;
  zone_congestion_level: string | null;
  recommended_route: string[] | null;
  gateway_health_summary: {
    online_count: number;
    total_count: number;
    degraded: boolean;
    stale_reason: string | null;
  };
  model_versions: Record<string, string>;
  data_freshness: {
    last_seen_utc: string | null;
    age_sec: number | null;
    is_stale: boolean;
  };
  timestamp_utc: string;
}

export type GatewayApiEndpointKey = 'ble_latest' | 'ble_history' | 'uhf_latest' | 'uhf_history';
export type GatewayApiEndpointStatusCode = 'CONNECTED' | 'ERROR' | 'UNAUTHORIZED' | 'NO DATA' | 'NOT TESTED';

export interface GatewayApiConfig {
  base_url: string;
  timeout_ms: number;
  poll_interval_ms: number;
  auto_poll_enabled: boolean;
  auth_type: 'none' | 'bearer' | 'api_key' | 'basic';
  auth_header_name: string;
  has_credentials: boolean;
  query_params: Record<string, string>;
  updated_at_utc: string;
}

export interface GatewayApiEndpointStatus {
  endpoint_key: GatewayApiEndpointKey;
  label: string;
  path: string;
  full_url: string;
  status: GatewayApiEndpointStatusCode;
  http_status: number | null;
  response_time_ms: number | null;
  records_received: number;
  last_success_utc: string | null;
  last_attempt_utc: string | null;
  last_error: string | null;
  raw_response_preview: string | null;
  raw_response_bytes: number;
  raw_is_truncated: boolean;
  normalized_preview: Array<Record<string, unknown>>;
}

export interface LiveObservedTag {
  tag_id: string;
  gateway_id: string;
  gateway_name: string;
  gateway_status: string;
  rssi_dbm: number;
  timestamp: string;
  raw_timestamp: string;
  received_at_utc: string;
  data_freshness_sec: number | null;
  estimated_zone: string | null;
  zone_estimation_status: 'Mapped Zone' | 'Gateway Offline' | 'Unmapped Gateway';
  bound_asset_id: string | null;
  bound_asset_name: string | null;
  battery_pct: number | null;
  temp_c: number | null;
  tag_type: number | null;
  uuid: string | null;
  major_id: number | null;
  minor_id: number | null;
  source_endpoint: string | null;
  raw_payload: Record<string, unknown>;
}

export interface UhfRfidObservation {
  id: number;
  epc: string;
  serialno: string;
  antenna: number | null;
  read_count: number | null;
  rssi: number | null;
  customcode: string | null;
  reader_timestamp: string;
  received_at_utc: string;
  raw_payload_json: string;
  data_mode: DataMode;
}

export interface DataSufficiencyReport {
  data_mode: DataMode;
  total_observations: number;
  total_gateways: number;
  mapped_gateways: number;
  unmapped_gateways: number;
  bound_assets: number;
  assets_in_mapped_zones: number;
  total_transitions: number;
  sufficient_for_eta: boolean;
  sufficient_for_anomaly: boolean;
  status: 'Sufficient' | 'Data Insufficient';
  reasons: string[];
}

export type UnifiedSystemStatus = 'LIVE' | 'DEGRADED' | 'OFFLINE' | 'SIMULATED';
export type ConfidenceCategory = 'High' | 'Medium' | 'Needs Check';
export type MarkovLearningStatus = 'UNINITIALIZED' | 'INSUFFICIENT_DATA' | 'ACTIVE';
export type DatasetSource = 'REAL' | 'SIMULATED';

export interface SystemStatusSummary {
  system_status: UnifiedSystemStatus;
  data_mode: DataMode;
  is_simulated: boolean;
  reason: string;
  last_data_utc: string | null;
  last_heartbeat_utc: string | null;
  data_freshness_sec: number | null;
  stale_threshold_sec: number;
  gateway_offline_sec: number;
  total_gateways: number;
  online_gateways: number;
  degraded_gateways?: number;
  offline_gateways: number;
  fresh_data_gateways: number;
  observation_count: number;
  gateways: Array<{
    gateway_id: string;
    name: string;
    status: 'Online' | 'Degraded' | 'Offline';
    raw_status: string;
    last_heartbeat_utc: string | null;
    last_data_utc: string | null;
    age_sec: number | null;
    offline_threshold_sec: number;
    connection_error: string | null;
  }>;
}

export interface OnboardingStepStatus {
  step: number;
  key: string;
  title: string;
  description: string;
  completed: boolean;
  detail: string;
  target_page: string;
}

export interface OnboardingStatusReport {
  data_mode: DataMode;
  completed_count: number;
  total_steps: number;
  all_completed: boolean;
  steps: OnboardingStepStatus[];
}

export interface MarkovModelSummary {
  model_name: string;
  model_version: string;
  data_mode: DataMode;
  dataset_source: DatasetSource;
  learning_status: MarkovLearningStatus;
  total_transitions: number;
  min_required_transitions: number;
  alpha: number;
  last_trained_utc: string | null;
  last_observation_utc: string | null;
  drift_score: number;
  drift_status: string;
  states: string[];
  countsMatrix: Record<string, Record<string, number>>;
  probabilityMatrix: Record<string, Record<string, number>>;
  smoothing_method: string;
}

export interface ReliabilityBin {
  bin_label: string;
  bin_min: number;
  bin_max: number;
  count: number;
  avg_confidence: number | null;
  empirical_accuracy: number | null;
  gap: number | null;
}

export interface RiskCoveragePoint {
  threshold: number;
  accepted_count: number;
  abstained_count: number;
  coverage: number;
  selective_risk: number | null;
  selective_accuracy: number | null;
}

export interface McNemarComparison {
  total_paired: number;
  both_correct: number;
  model_only_correct: number;
  baseline_only_correct: number;
  both_wrong: number;
  discordant_pairs: number;
  exact_two_sided_p_value: number | null;
  min_discordant_pairs: number;
  dataset_source: DatasetSource;
  direction: 'model_higher' | 'baseline_higher' | 'tied' | 'no_discordant' | 'no_data';
  status: 'insufficient_data' | 'no_discordant_pairs' | 'underpowered' | 'simulated_only' | 'evaluated';
  statistically_significant: boolean;
  note: string;
}

export interface PersistedEvaluationRun {
  id: number;
  model_name: string;
  model_version: string;
  dataset_source: DatasetSource;
  split_strategy: string;
  train_size: number;
  eval_size: number;
  metrics_sufficient: boolean;
  status_note: string;
  accuracy: number | null;
  precision_score: number | null;
  recall_score: number | null;
  f1_score: number | null;
  false_alerts_per_shift: number | null;
  missed_anomaly_rate: number | null;
  ece: number | null;
  baseline_accuracy: number | null;
  baseline_precision: number | null;
  baseline_recall: number | null;
  baseline_f1: number | null;
  ci: {
    accuracy?: { low: number; high: number } | null;
    precision?: { low: number; high: number } | null;
    recall?: { low: number; high: number } | null;
    shifts?: number;
    group_count?: number;
    mcnemar?: McNemarComparison | null;
  };
  mcnemar?: McNemarComparison | null;
  reliability_bins: ReliabilityBin[];
  risk_coverage: RiskCoveragePoint[];
  evaluated_at_utc: string;
}

export interface AnalyticsProvenanceMeta {
  source: DatasetSource;
  sampleSize: number;
  windowStartUtc: string | null;
  windowEndUtc: string | null;
  calculatedAtUtc: string;
  available: boolean;
  unavailableReason?: string | null;
  basis?: string;
}

export interface ValidationChecklistItem {
  key: string;
  label: string;
  status: 'Verified' | 'Simulated Only' | 'Pending' | 'Not Verified';
  detail: string;
}

export interface ForecastModuleReadiness {
  key: string;
  display_name: string;
  status_label: string;
  enabled: boolean;
  sample_size: number;
  required_samples: number;
  last_updated_utc: string | null;
  summary: string;
}

export interface ModelPerformanceDashboardResponse {
  model_name: string;
  display_name?: string;
  baseline_display_name?: string;
  model_version: string;
  data_mode: DataMode;
  dataset_source: DatasetSource;
  learning_status: MarkovLearningStatus;
  training_sample_size: number;
  min_required_training_samples: number;
  training_date_utc: string | null;
  evaluation_sample_size: number;
  min_required_eval_samples: number;
  min_calibration_samples: number;
  evaluation_date_utc: string | null;
  data_freshness: {
    last_data_utc: string | null;
    age_sec: number | null;
    system_status: UnifiedSystemStatus;
  };
  drift: {
    score: number;
    status: string;
  };
  markov: MarkovModelSummary;
  latest_evaluation: PersistedEvaluationRun | null;
  latest_attempt: PersistedEvaluationRun | null;
  evaluation_history: PersistedEvaluationRun[];
  ground_truth_sessions: Array<{
    ended_at_utc?: string | null;
    id: number;
    session_name: string;
    dataset_source: DatasetSource;
    site_name: string;
    operator_name: string;
    observation_count: number;
    created_at_utc: string;
  }>;
  total_ground_truth_observations: number;
  module_readiness?: ForecastModuleReadiness[];
  model_card?: {
    intended_use: string;
    inputs: string;
    outputs: string;
    limitations: string[];
    provenance_policy: string;
  };
  validation_checklist?: ValidationChecklistItem[];
}


